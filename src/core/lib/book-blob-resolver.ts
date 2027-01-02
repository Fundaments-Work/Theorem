import { isTauri } from "./env";
import { sqliteRegisterMaterializedBook } from "./sqlite-storage";
import { debug, setStatus, syncRuntime } from "./sync-runtime-state";
import type { DeviceSyncStatus } from "../types";
import { useLibraryStore, useUIStore } from "../store";

/** Resolves with the first fulfilled promise, or rejects if all reject. */
function raceFirstResolved<T>(promises: ReadonlyArray<Promise<T>>): Promise<T> {
    if (promises.length === 0) {
        return Promise.reject(new Error("No promises to race"));
    }
    return new Promise<T>((resolve, reject) => {
        let remaining = promises.length;
        let lastError: unknown;
        for (const p of promises) {
            p.then(
                (val) => resolve(val),
                (err) => {
                    lastError = err;
                    remaining -= 1;
                    if (remaining === 0) {
                        reject(lastError);
                    }
                },
            );
        }
    });
}

export type BookBlobErrorCode =
    | "no_peers"
    | "peer_offline"
    | "cloud_unavailable"
    | "blob_missing"
    | "key_locked"
    | "quota_exceeded"
    | "book_deleted"
    | "cancelled";

export class BookBlobError extends Error {
    readonly code: BookBlobErrorCode;

    constructor(code: BookBlobErrorCode, message: string) {
        super(message);
        this.name = "BookBlobError";
        this.code = code;
    }
}

export type BookBlobSource = "p2p" | "cloud";

export interface BookBlobResult {
    ok: boolean;
    source?: BookBlobSource;
    localPath?: string;
    error?: BookBlobError;
}

export interface ResolveBookBlobOptions {
    /** Delay before starting Cloud download while paired P2P peers are racing (ms). */
    p2pHeadStartMs?: number;
}

const DEFAULT_P2P_HEAD_START_MS = 1500;
const _inflightResolutions = new Map<string, Promise<BookBlobResult>>();

export function formatBookBlobErrorMessage(err: BookBlobError): string {
    switch (err.code) {
        case "key_locked":
            return "Your Cloud Sync key is locked. Unlock it in Settings → Devices to download this book.";
        case "book_deleted":
            return "This book was deleted on the source device.";
        case "quota_exceeded":
            return "Cloud Sync file storage is not enabled or quota is full for this account. Pair with the source device over peer-to-peer sync or upgrade in Settings → Devices.";
        case "blob_missing":
            return "This book was synced from another device, but its file has not been uploaded to Cloud Sync yet and no paired device supplied it.";
        case "peer_offline":
            return "Paired devices appear offline and Cloud Sync does not hold this file yet. Connect to the source device or try again later.";
        case "cloud_unavailable":
            return "Cloud Sync could not be reached right now, and no paired peer supplied this file.";
        case "cancelled":
            return "Book download was cancelled.";
        case "no_peers":
        default:
            return "This book was synced from another device, but its file could not be downloaded. Try pairing with the source device or unlocking Cloud Sync.";
    }
}

type CloudProbeState =
    | { state: "ready" }
    | { state: "locked" }
    | { state: "signed_out" }
    | { state: "unavailable" };

const PROBE_TIMEOUT_MS = 2500;

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
    let timerId: ReturnType<typeof setTimeout> | null = null;
    return Promise.race([
        promise,
        new Promise<T>((resolve) => {
            timerId = setTimeout(() => resolve(fallback), timeoutMs);
        }),
    ]).finally(() => {
        if (timerId !== null) clearTimeout(timerId);
    });
}

function classifyNativeCloudError(err: unknown): BookBlobError {
    const kind =
        typeof err === "object" && err !== null && "kind" in err
            ? String((err as { kind?: unknown }).kind)
            : "";
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();

    if (kind === "crypto" || lower.includes("key is locked") || lower.includes("passphrase")) {
        return new BookBlobError("key_locked", formatBookBlobErrorMessage(new BookBlobError("key_locked", msg)));
    }
    if (kind === "quotaExceeded" || kind === "quota_exceeded" || lower.includes("quota")) {
        return new BookBlobError("quota_exceeded", formatBookBlobErrorMessage(new BookBlobError("quota_exceeded", msg)));
    }
    if (
        kind === "notFound" ||
        kind === "not_found" ||
        lower.includes("no cloud blob hash") ||
        lower.includes("blob not found") ||
        lower.includes("404")
    ) {
        return new BookBlobError("blob_missing", formatBookBlobErrorMessage(new BookBlobError("blob_missing", msg)));
    }
    return new BookBlobError("cloud_unavailable", msg || formatBookBlobErrorMessage(new BookBlobError("cloud_unavailable", "")));
}

function classifyWebCloudError(err: unknown): BookBlobError {
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();
    if (lower.includes("unlock your cloud sync key") || lower.includes("key is locked")) {
        return new BookBlobError("key_locked", formatBookBlobErrorMessage(new BookBlobError("key_locked", msg)));
    }
    if (lower.includes("missing") || lower.includes("not found") || lower.includes("404")) {
        return new BookBlobError("blob_missing", formatBookBlobErrorMessage(new BookBlobError("blob_missing", msg)));
    }
    return new BookBlobError("cloud_unavailable", msg || formatBookBlobErrorMessage(new BookBlobError("cloud_unavailable", "")));
}

async function probeCloudState(): Promise<CloudProbeState> {
    try {
        const { cloudAuthStatus } = await import("./cloud-sync");
        const status = await cloudAuthStatus();
        if (!status?.signedIn) return { state: "signed_out" };
        if (!status.keyUnlocked) return { state: "locked" };
        return { state: "ready" };
    } catch {
        return { state: "unavailable" };
    }
}

async function resolveInBrowser(bookId: string): Promise<BookBlobResult> {
    setStatus("syncing", "Downloading encrypted book...");
    useUIStore.getState().setDownloadingBook(bookId);
    try {
        const webCloud = await import("./web-cloud-sync");
        const ok = await webCloud.webDownloadBookOnDemand(bookId);
        if (ok) {
            setStatus("synced", "Book downloaded");
            const updated = useLibraryStore.getState().getBook(bookId);
            return { ok: true, source: "cloud", localPath: updated?.storagePath };
        }
        const webBookBlobStatusFn = Object.getOwnPropertyDescriptor(webCloud, "webBookBlobStatus")?.value as
            | ((id: string) => Promise<string | null>)
            | undefined;
        const blobStatus = typeof webBookBlobStatusFn === "function"
            ? await webBookBlobStatusFn(bookId).catch(() => null)
            : null;
        if (blobStatus === "quota_blocked" || blobStatus === "skipped_too_large") {
            const msg = blobStatus === "skipped_too_large"
                ? "Book file exceeds the 60 MiB Cloud Sync upload limit. Pair via peer-to-peer sync to transfer it."
                : formatBookBlobErrorMessage(new BookBlobError("quota_exceeded", ""));
            const error = new BookBlobError("quota_exceeded", msg);
            setStatus("idle", msg);
            return { ok: false, error };
        }
        const code: BookBlobErrorCode = "blob_missing";
        const error = new BookBlobError(code, formatBookBlobErrorMessage(new BookBlobError(code, "")));
        setStatus("idle", "Cloud book unavailable");
        return { ok: false, error };
    } catch (err) {
        const error = classifyWebCloudError(err);
        setStatus("error", error.message);
        return { ok: false, error };
    } finally {
        useUIStore.getState().setDownloadingBook(undefined);
    }
}

async function downloadFromCloud(bookId: string): Promise<BookBlobResult> {
    const { cloudDownloadBook } = await import("./cloud-sync");
    const destPath = await cloudDownloadBook(bookId);
    useLibraryStore.getState().updateBook(bookId, {
        syncedWithoutFile: false,
        filePath: destPath,
        storagePath: destPath,
    });
    return { ok: true, source: "cloud", localPath: destPath };
}

async function resolveOnNative(
    bookId: string,
    options?: ResolveBookBlobOptions,
): Promise<BookBlobResult> {
    const cancelToken = syncRuntime.cancelGeneration;
    let finalStatus: [DeviceSyncStatus, string] = ["idle", "Book download failed — peer not available"];
    setStatus("syncing", "Downloading book...");
    useUIStore.getState().setDownloadingBook(bookId);

    const isCancelled = () => cancelToken !== syncRuntime.cancelGeneration;

    try {
        const [deviceSync, cloudModule, cloudProbe] = await Promise.all([
            import("./device-sync"),
            import("./cloud-sync"),
            probeCloudState(),
        ]);
        const { downloadBookFile, getPairedDevices } = deviceSync;
        const probePairedDevice = Object.getOwnPropertyDescriptor(deviceSync, "probePairedDevice")?.value as
            | ((id: string) => Promise<boolean>)
            | undefined;
        const cloudBookBlobStatusFn = Object.getOwnPropertyDescriptor(cloudModule, "cloudBookBlobStatus")?.value as
            | ((id: string) => Promise<string | null>)
            | undefined;
        const cloudBlobStatus = typeof cloudBookBlobStatusFn === "function"
            ? await cloudBookBlobStatusFn(bookId).catch(() => null)
            : null;

        const allPeerIds: string[] = [];
        if (syncRuntime.lastSyncPeerId) allPeerIds.push(syncRuntime.lastSyncPeerId);
        const devices = await getPairedDevices().catch(() => []);
        for (const d of devices) {
            if (!allPeerIds.includes(d.deviceId)) allPeerIds.push(d.deviceId);
        }

        // Probe paired peers in bounded parallel before starting full QUIC file transfers.
        let peerIds = allPeerIds;
        let probedOffline = false;
        if (allPeerIds.length > 0 && typeof probePairedDevice === "function") {
            const probeResults = await Promise.all(
                allPeerIds.map(async (id) => ({
                    id,
                    reachable: await raceWithTimeout(
                        probePairedDevice(id).catch(() => false),
                        PROBE_TIMEOUT_MS,
                        false,
                    ),
                })),
            );
            peerIds = probeResults.filter((r) => r.reachable).map((r) => r.id);
            probedOffline = peerIds.length === 0;
        }

        if (isCancelled()) {
            const error = new BookBlobError("cancelled", formatBookBlobErrorMessage(new BookBlobError("cancelled", "")));
            finalStatus = ["idle", "Sync cancelled"];
            return { ok: false, error };
        }

        let deletedError: BookBlobError | null = null;
        let peerAttempted = probedOffline;
        let peerFailed = probedOffline;
        let cloudAttempted = false;
        let cloudError: BookBlobError | null = null;

        const runPeer = async (peerId: string): Promise<BookBlobResult> => {
            peerAttempted = true;
            try {
                debug(`[file-xfer] Attempting download of ${bookId} from peer ${peerId}...`);
                const destPath = await downloadBookFile(peerId, bookId);
                try {
                    await sqliteRegisterMaterializedBook(bookId);
                } catch (e) {
                    debug(`[file-xfer] failed to register ${bookId} in sqlite: ${e}`);
                }
                if (!isCancelled()) {
                    useLibraryStore.getState().updateBook(bookId, {
                        syncedWithoutFile: false,
                        filePath: destPath,
                        storagePath: destPath,
                    });
                }
                return { ok: true, source: "p2p", localPath: destPath };
            } catch (e) {
                const errStr = String(e);
                console.error(`[file-xfer] download failed for ${bookId} from ${peerId}: ${errStr}`);
                if (errStr.includes("PEER_BOOK_DELETED")) {
                    // Record possible peer deletion; purge only if no other peer or verified Cloud copy exists.
                    deletedError = new BookBlobError(
                        "book_deleted",
                        formatBookBlobErrorMessage(new BookBlobError("book_deleted", "")),
                    );
                }
                peerFailed = true;
                throw e;
            }
        };

        const runCloud = async (): Promise<BookBlobResult> => {
            if (cloudBlobStatus === "quota_blocked" || cloudBlobStatus === "skipped_too_large") {
                const msg = cloudBlobStatus === "skipped_too_large"
                    ? "Book file exceeds the 60 MiB Cloud Sync upload limit. Pair via peer-to-peer sync to transfer it."
                    : formatBookBlobErrorMessage(new BookBlobError("quota_exceeded", ""));
                cloudAttempted = true;
                cloudError = new BookBlobError("quota_exceeded", msg);
                throw cloudError;
            }
            cloudAttempted = true;
            try {
                return await downloadFromCloud(bookId);
            } catch (e) {
                debug(`[cloud-sync] cloud download failed for ${bookId}: ${e}`);
                cloudError = classifyNativeCloudError(e);
                throw cloudError;
            }
        };

        if (peerIds.length > 0) {
            const peerPromises = peerIds.map((id) => runPeer(id));
            const peerRace = raceFirstResolved(peerPromises);

            if (cloudProbe.state !== "ready") {
                try {
                    const winner = await peerRace;
                    if (isCancelled()) {
                        finalStatus = ["idle", "Sync cancelled"];
                        return { ok: false, error: new BookBlobError("cancelled", "Sync cancelled") };
                    }
                    finalStatus = ["synced", "Book downloaded"];
                    return winner;
                } catch {
                    // All peers failed; report deleted / locked Cloud key / peer offline cleanly.
                }
            } else {
                const headStartMs = options?.p2pHeadStartMs ?? DEFAULT_P2P_HEAD_START_MS;
                let timerId: ReturnType<typeof setTimeout> | null = null;
                const peerOutcome = await Promise.race([
                    peerRace.then(
                        (res) => ({ done: true as const, winner: res }),
                        () => ({ done: true as const, winner: null as BookBlobResult | null }),
                    ),
                    new Promise<{ done: false }>((resolve) => {
                        timerId = setTimeout(() => resolve({ done: false }), headStartMs);
                    }),
                ]);
                if (timerId !== null) clearTimeout(timerId);

                if (peerOutcome.done && peerOutcome.winner) {
                    finalStatus = ["synced", "Book downloaded"];
                    return peerOutcome.winner;
                }

                // Ignore stale PEER_BOOK_DELETED when Cloud explicitly holds a ready blob.
                const hasVerifiedCloudBlob = cloudBlobStatus === "ready";
                if ((!deletedError || hasVerifiedCloudBlob) && !isCancelled()) {
                    if (hasVerifiedCloudBlob) deletedError = null;
                    const candidates: Array<Promise<BookBlobResult>> = [runCloud()];
                    if (!peerOutcome.done) {
                        candidates.push(peerRace);
                    }
                    try {
                        const winner = await raceFirstResolved(candidates);
                        if (isCancelled()) {
                            finalStatus = ["idle", "Sync cancelled"];
                            return { ok: false, error: new BookBlobError("cancelled", "Sync cancelled") };
                        }
                        finalStatus = [
                            "synced",
                            winner.source === "cloud" ? "Book downloaded from Cloud" : "Book downloaded",
                        ];
                        return winner;
                    } catch {
                        // All transports failed; fall through to typed error classification.
                    }
                }
            }
        } else if (cloudProbe.state === "ready") {
            try {
                const winner = await runCloud();
                if (isCancelled()) {
                    finalStatus = ["idle", "Sync cancelled"];
                    return { ok: false, error: new BookBlobError("cancelled", "Sync cancelled") };
                }
                finalStatus = ["synced", "Book downloaded from Cloud"];
                return winner;
            } catch {
                // Fall through to typed Cloud error.
            }
        }

        if (isCancelled()) {
            const error = new BookBlobError("cancelled", formatBookBlobErrorMessage(new BookBlobError("cancelled", "")));
            finalStatus = ["idle", "Sync cancelled"];
            return { ok: false, error };
        }
        if (deletedError && cloudBlobStatus !== "ready") {
            console.warn(`[file-xfer] Book ${bookId} was deleted on peer; purging ghost card locally`);
            try {
                useLibraryStore.getState().removeBook(bookId);
            } catch (removeErr) {
                console.error(`[file-xfer] failed to purge deleted book ${bookId}:`, removeErr);
            }
            finalStatus = ["idle", "Book was deleted on peer"];
            return { ok: false, error: deletedError };
        }
        if (cloudProbe.state === "locked") {
            const error = new BookBlobError("key_locked", formatBookBlobErrorMessage(new BookBlobError("key_locked", "")));
            finalStatus = ["idle", "Cloud Sync key is locked"];
            return { ok: false, error };
        }
        if (cloudAttempted && cloudError) {
            const err: BookBlobError = cloudError;
            finalStatus = ["error", err.message];
            return { ok: false, error: err };
        }
        if (peerAttempted && peerFailed) {
            const error = new BookBlobError("peer_offline", formatBookBlobErrorMessage(new BookBlobError("peer_offline", "")));
            finalStatus = ["idle", "Book download failed — peer unavailable"];
            return { ok: false, error };
        }

        console.warn(`[file-xfer] No paired devices or cloud blob found to download ${bookId}`);
        finalStatus = ["idle", "Book download failed — no paired devices"];
        return {
            ok: false,
            error: new BookBlobError("no_peers", formatBookBlobErrorMessage(new BookBlobError("no_peers", ""))),
        };
    } catch (e) {
        if (import.meta.env.DEV) console.warn(`[file-xfer] download of ${bookId} failed:`, e);
        finalStatus = ["error", "Book download failed"];
        return {
            ok: false,
            error: new BookBlobError("cloud_unavailable", e instanceof Error ? e.message : String(e)),
        };
    } finally {
        // Never leave the spinner or a "syncing" status behind. While a round
        // runs it owns the status and sets the final one itself.
        useUIStore.getState().setDownloadingBook(undefined);
        if (!syncRuntime.isMerging) setStatus(finalStatus[0], finalStatus[1]);
    }
}

/**
 * Resolves a missing book file over paired P2P devices (concurrently, with a brief LAN head-start)
 * and Cloud Sync, coalescing concurrent callers for the same `bookId` onto a single transfer.
 */
export async function resolveBookBlob(
    bookId: string,
    options?: ResolveBookBlobOptions,
): Promise<BookBlobResult> {
    const existing = _inflightResolutions.get(bookId);
    if (existing) {
        return existing;
    }
    const promise = (isTauri() ? resolveOnNative(bookId, options) : resolveInBrowser(bookId))
        .finally(() => {
            if (_inflightResolutions.get(bookId) === promise) {
                _inflightResolutions.delete(bookId);
            }
        });
    _inflightResolutions.set(bookId, promise);
    return promise;
}
