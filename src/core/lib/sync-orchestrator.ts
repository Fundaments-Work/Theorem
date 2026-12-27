import { getPairedDevices, irohStart, irohStop } from "./device-sync";
import { useLibraryStore, useRssStore, useSettingsStore, useVocabularyStore } from "../store";
import type { DeviceSyncStatus } from "../types";
import { isTauri } from "./env";
import { nativeLoadsSettled } from "./native-hydration";
import { errorKind } from "./error-kind";
import { flushAllPersistence } from "./persist-storage";
import { sqliteRegisterMaterializedBook } from "./sqlite-storage";
import { formatSyncDomainLabel } from "./sync-domain-labels";
import type { CloudSyncProgress } from "./cloud-sync";
import { clearLiveBatches, flushLiveBatchesOnRoundEnd, initDocsLiveListener } from "./sync-live-events";
import { mergeIncomingData } from "./sync-merge-engine";
import { hydrateFromIrohDocs, markProvisioningNeeded, provisionToIrohDocs } from "./sync-provision";
import {
    CLOUD_PEER_ID,
    debug,
    docsSyncNow,
    noteSyncProtocols,
    notifySync,
    setStatus,
    syncRuntime,
    type SyncResult,
} from "./sync-runtime-state";
export { CLOUD_PEER_ID };

export {
    annotationsByBook,
    __resetHydrateScheduleForTests,
    hydrateFromIrohDocs,
    markProvisioningNeeded,
    provisionBatches,
    provisionToIrohDocs,
    subscribeZustandToIrohDocs,
} from "./sync-provision";
export { initDocsLiveListener } from "./sync-live-events";
export { tombstonesForDocDeletions, withLocalTombstones } from "./sync-merge-engine";
export {
    docsAckEntries,
    docsCreateSyncDoc,
    docsGetAllEntries,
    docsGetChangedEntries,
    docsImportSyncDoc,
    docsSetEntry,
    docsSyncNow,
    RSS_ARTICLE_KEY_PREFIX,
    RSS_FEED_KEY_PREFIX,
    TOMBSTONE_KEY_PREFIX,
    VOCAB_KEY_PREFIX,
    type DocDeletion,
    type SyncResult,
} from "./sync-runtime-state";

// Re-exported from sync-runtime-state above.

export async function ensureResponderSyncReady(options?: { forceIroh?: boolean }): Promise<void> {
    if (!isTauri()) {
        return;
    }

    if (syncRuntime.responderReadyPromise) {
        await syncRuntime.responderReadyPromise;
        if (!options?.forceIroh) return;
    }

    syncRuntime.responderReadyPromise = (async () => {
        for (let i = 0; i < 50; i++) {
            const settingsReady = useSettingsStore.persist?.hasHydrated?.() ?? false;
            const libraryReady = useLibraryStore.persist?.hasHydrated?.() ?? false;
            const vocabReady = useVocabularyStore.persist?.hasHydrated?.() ?? true;
            const rssReady = useRssStore.persist?.hasHydrated?.() ?? true;
            if (settingsReady && libraryReady && vocabReady && rssReady) break;
            await new Promise(r => setTimeout(r, 100));
        }
        // The stores say they are ready before their rows are read from SQLite.
        const libraryLoaded = await nativeLoadsSettled();

        const rawDevices = await getPairedDevices().catch(() => null);
        if (!options?.forceIroh && Array.isArray(rawDevices) && rawDevices.length === 0) {
            debug("[sync] No paired devices — skipping Iroh startup");
            return;
        }

        await irohStart();

        const { wasAlreadyProvisioned, markProvisioned } = await import("./sync-runtime-state");
        if (!syncRuntime.initialProvisionDone) {
            const alreadyDone = await wasAlreadyProvisioned();
            if (!alreadyDone) {
                syncRuntime.bridgePaused = true;
                try {
                    // Not remembered after a failed load: what is missing now
                    // must be sent on a later start.
                    if ((await provisionToIrohDocs()) && libraryLoaded) await markProvisioned();
                } finally {
                    syncRuntime.bridgePaused = false;
                }
            } else {
                debug("[sync] Already provisioned — skipping re-provision");
            }
            syncRuntime.initialProvisionDone = true;
            syncRuntime.bridgePaused = false;
        }

        if (!syncRuntime.docsLiveUnlisten) {
            syncRuntime.docsLiveUnlisten = await initDocsLiveListener();
        }
    })();

    try {
        await syncRuntime.responderReadyPromise;
    } finally {
        syncRuntime.responderReadyPromise = null;
        syncRuntime.bridgePaused = false;
    }
}

/**
 * How long a round waits for the peer's own `docs-sync-finished` before
 * calling it unreachable, counted from the last entry that arrived from that
 * peer (`docs-sync-activity`): a first exchange of a large library takes
 * minutes, and is not an offline peer.
 */
const PEER_SYNC_WAIT_MS = 30_000;
/** However busy the exchange, a round waits at most this long. */
const PEER_SYNC_MAX_WAIT_MS = 20 * 60_000;
/**
 * How long a peer may answer probes without the exchange showing any sign of
 * life. The sending side of a large first exchange is that quiet for minutes
 * (340 s measured), but so is an exchange that hangs: iroh-docs never starts a
 * second one with a peer, nor reports anything, while it thinks one is running.
 */
const PEER_SYNC_MAX_SILENCE_MS = 10 * 60_000;
/** Once the peer's sync finished, how long to wait for its content downloads to settle. */
const CONTENT_SETTLE_GRACE_MS = 5_000;

export const SYNC_CANCELLED = "Sync cancelled";
const cancelledResult = (): SyncResult => ({ success: false, domainsUpdated: [], error: SYNC_CANCELLED });

/** What the rounds running now do when the user cancels. */
const _cancelHandlers = new Set<() => void>();

function onSyncCancelled(handler: () => void): () => void {
    _cancelHandlers.add(handler);
    return () => { _cancelHandlers.delete(handler); };
}

/** The last provisioning; one a cancelled round left behind finishes before the next starts. */
let _provisioning: Promise<unknown> = Promise.resolve();
function provisionAfterPrevious(): Promise<unknown> {
    _provisioning = _provisioning.then(provisionToIrohDocs, provisionToIrohDocs);
    return _provisioning;
}

function describeDuration(ms: number): string {
    const minutes = Math.floor(ms / 60_000);
    return minutes > 0 ? `${minutes} min` : `${Math.round(ms / 1000)} s`;
}

interface RunningRound {
    peerDeviceId: string;
    promise: Promise<SyncResult>;
}
let _currentRound: RunningRound | null = null;

/** The paired device's iroh node id, which `docs-sync-finished` events carry as `peer`. */
async function peerNodeIdFor(peerDeviceId: string): Promise<string | undefined> {
    const devices = await getPairedDevices().catch(() => []);
    for (const d of devices) {
        if (d.deviceId === peerDeviceId) return d.irohNodeId || undefined;
    }
    return undefined;
}

/**
 * Runs one sync round with a peer. Rounds never overlap: a caller arriving
 * while one runs waits for it (and, for the same peer, simply shares its
 * result) instead of failing with "already in progress".
 */
export async function runDeviceSync(
    peerDeviceId: string,
    onProgress?: (msg: string) => void,
    notifyOnComplete = false,
): Promise<SyncResult> {
    const cancelToken = syncRuntime.cancelGeneration;
    while (_currentRound) {
        const running = _currentRound;
        if (running.peerDeviceId === peerDeviceId) return running.promise;
        await running.promise.catch(() => undefined);
        // A cancel also drops the rounds still waiting for their turn.
        if (cancelToken !== syncRuntime.cancelGeneration) return cancelledResult();
    }
    if (peerDeviceId === CLOUD_PEER_ID) {
        const promise: Promise<SyncResult> = runCloudSyncRound(notifyOnComplete)
            .finally(() => {
                if (_currentRound?.promise === promise) _currentRound = null;
            });
        _currentRound = { peerDeviceId, promise };
        return promise;
    }
    const promise: Promise<SyncResult> = runDeviceSyncRound(peerDeviceId, onProgress, notifyOnComplete)
        .finally(() => {
            if (_currentRound?.promise === promise) _currentRound = null;
        });
    _currentRound = { peerDeviceId, promise };
    return promise;
}

/** Whether Cloud Sync may run on its own (last known). */
let _cloudSyncReadyCached = false;
let _cloudRateLimitedUntil = 0;
/** Asks the server what the plan includes, once per start; the answer is kept natively. */
let _cloudPlanRequest: Promise<unknown> | null = null;
let _cloudPlanAnswered = false;
/** The newest server position a finished round has pulled and merged. */
let _mergedCloudSeq = 0;

/** Whether a Cloud Sync round can run, and whether the plan lets it run without being asked. */
async function cloudSyncReadiness(): Promise<{ ready: boolean; automatic: boolean }> {
    if (!isTauri()) return { ready: false, automatic: false };
    try {
        const { cloudAuthStatus } = await import("./cloud-sync");
        let status = await cloudAuthStatus();
        if (status.signedIn && !_cloudPlanAnswered) {
            _cloudPlanRequest ??= cloudAuthStatus(true).catch(() => undefined);
            await _cloudPlanRequest;
            _cloudPlanAnswered = true;
            status = await cloudAuthStatus();
        }
        const ready = Boolean(status.signedIn && status.keyUnlocked);
        // Unknown (an older server, or not asked yet) counts as allowed.
        const automatic = ready && status.autoSync !== false;
        _cloudSyncReadyCached = automatic;
        return { ready, automatic };
    } catch {
        return { ready: false, automatic: false };
    }
}

const isCloudAutoSyncReady = async (): Promise<boolean> => (await cloudSyncReadiness()).automatic;

/** The server has something new: sync, after the running Cloud Sync round if there is one (it may have pulled already). */
let _cloudRoundQueued = false;
/** The newest position announced; 0 means that the key was reset, which always needs a round. */
let _announcedCloudSeq: number | null = null;
async function syncWithCloudAfterRunningRound(seq: number): Promise<void> {
    _announcedCloudSeq = seq === 0 || _announcedCloudSeq === 0 ? 0 : Math.max(seq, _announcedCloudSeq ?? 0);
    if (_cloudRoundQueued || !(await isCloudAutoSyncReady())) return;
    if (_currentRound?.peerDeviceId === CLOUD_PEER_ID) {
        _cloudRoundQueued = true;
        await _currentRound.promise.catch(() => undefined);
        _cloudRoundQueued = false;
    }
    const announced = _announcedCloudSeq;
    _announcedCloudSeq = null;
    if (announced !== null && announced > 0 && announced <= _mergedCloudSeq) return;
    await runCloudSync();
}

export async function runCloudSync(notifyOnComplete = false): Promise<SyncResult> {
    return runDeviceSync(CLOUD_PEER_ID, undefined, notifyOnComplete);
}

let _cloudRoundSeq = 0;
function newCloudRoundId(): string {
    _cloudRoundSeq += 1;
    const unique = typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    return `${unique}-${_cloudRoundSeq}`;
}

async function runCloudSyncRound(notifyOnComplete: boolean): Promise<SyncResult> {
    const cancelToken = syncRuntime.cancelGeneration;
    const cancelled = () => cancelToken !== syncRuntime.cancelGeneration;
    const cloud = await import("./cloud-sync");
    if (cancelled()) return cancelledResult();
    syncRuntime.isMerging = true;
    const roundId = newCloudRoundId();
    let nativeStarted = false;
    const stopListeningForCancel = onSyncCancelled(() => {
        // Before the native round is invoked there is nothing to stop, and the
        // cancelled() checks below return without starting it.
        if (nativeStarted) void cloud.cloudSyncCancel(roundId).catch(() => undefined);
    });
    let progressUnlisten: (() => void) | undefined;
    try {
        setStatus("syncing", "Syncing with Theorem Cloud...", CLOUD_PEER_ID);
        progressUnlisten = await listenForCloudProgress((progress) => {
            if (!cancelled()) setStatus("syncing", cloud.describeCloudSyncProgress(progress), CLOUD_PEER_ID);
        });
        await flushAllPersistence().catch(() => undefined);
        if (cancelled()) return cancelledResult();
        nativeStarted = true;
        let report;
        try {
            report = await cloud.cloudSyncNow(roundId);
        } finally {
            nativeStarted = false;
        }
        const uploaded = report.uploadedBlobHashes ?? {};
        if (Object.keys(uploaded).length > 0) {
            // SQLite has the hashes already; without them here, the next save of a book would drop its own.
            useLibraryStore.setState((state) => ({
                books: state.books.map((book) => (
                    uploaded[book.id] ? { ...book, blobHash: uploaded[book.id] } : book
                )),
            }));
        }
        const pulledEntries = report.pulledEntries ?? {};
        const pulledKeys = Object.keys(pulledEntries);
        if (pulledKeys.length > 0) {
            await mergeIncomingData(pulledEntries, undefined, [], { skipNativeMerge: true });
            const tombEntities = pulledKeys
                .filter((k) => k.startsWith("tomb:"))
                .map((k) => {
                    const rest = k.slice("tomb:".length);
                    const idx = rest.indexOf(":");
                    return idx > 0
                        ? { entityType: rest.slice(0, idx), entityId: rest.slice(idx + 1) }
                        : null;
                })
                .filter((x): x is { entityType: string; entityId: string } => x !== null);
            if (tombEntities.length > 0 && syncRuntime.initialProvisionDone) {
                void import("@tauri-apps/api/core")
                    .then(({ invoke }) => invoke("docs_purge_entities", { entities: tombEntities }).catch(() => undefined))
                    .catch(() => undefined);
            }
        }
        _mergedCloudSeq = report.lastCloudSeq;
        if (cancelled() || report.cancelled) {
            setStatus("idle", SYNC_CANCELLED);
            return cancelledResult();
        }
        if (report.failure) throw new cloud.CloudSyncError(report.failure);
        _cloudRateLimitedUntil = 0;
        setStatus("synced", report.mergedEntries > 0 ? "Cloud changes applied" : "Cloud synced", CLOUD_PEER_ID);
        if (notifyOnComplete && report.mergedEntries > 0) {
            void notifySync("Cloud Sync complete", `Applied ${report.mergedEntries} updates.`);
        }
        return { success: true, domainsUpdated: report.mergedEntries > 0 ? ["cloud"] : [] };
    } catch (e) {
        if (cancelled()) {
            setStatus("idle", SYNC_CANCELLED);
            return cancelledResult();
        }
        if (errorKind(e) === "rate_limited") {
            _cloudRateLimitedUntil = Date.now() + 5 * 60_000;
        }
        const msg = cloud.cloudErrorMessage(e);
        setStatus("error", msg, CLOUD_PEER_ID);
        return { success: false, domainsUpdated: [], error: msg };
    } finally {
        progressUnlisten?.();
        stopListeningForCancel();
        syncRuntime.isMerging = false;
    }
}

/** Reports what the native Cloud Sync round is doing; without events, the round still runs. */
async function listenForCloudProgress(
    onProgress: (progress: CloudSyncProgress) => void,
): Promise<(() => void) | undefined> {
    try {
        const { listen } = await import("@tauri-apps/api/event");
        return await listen<CloudSyncProgress>("cloud-sync-progress", ({ payload }) => onProgress(payload));
    } catch (e) {
        debug("[cloud-sync] progress events unavailable:", e);
        return undefined;
    }
}

/** Syncs with every paired device (and Cloud Sync if unlocked), one after another. */
export async function syncAllPairedDevices(
    deviceIds?: string[],
    notifyOnComplete = false,
): Promise<SyncResult[]> {
    const ids = deviceIds ?? (await getPairedDevices().catch(() => [])).map((d) => d.deviceId);
    const cancelToken = syncRuntime.cancelGeneration;
    const cancelled = () => cancelToken !== syncRuntime.cancelGeneration;
    const results: SyncResult[] = [];
    for (const id of ids) {
        if (cancelled()) return results;
        results.push(await runDeviceSync(id, undefined, notifyOnComplete));
    }
    if (!cancelled() && (await cloudSyncReadiness()).ready) {
        results.push(await runCloudSync(notifyOnComplete));
    }
    return results;
}

async function runDeviceSyncRound(
    peerDeviceId: string,
    onProgress: ((msg: string) => void) | undefined,
    notifyOnComplete: boolean,
): Promise<SyncResult> {
    syncRuntime.isMerging = true;
    const changesBefore = _localChanges;
    const cancelToken = syncRuntime.cancelGeneration;
    syncRuntime.roundCancelToken = cancelToken;
    const cancelled = () => cancelToken !== syncRuntime.cancelGeneration;
    let stopListeningForCancel = () => {};
    const cancelRequested = new Promise<never>((_, reject) => {
        stopListeningForCancel = onSyncCancelled(() => reject(new Error(SYNC_CANCELLED)));
    });
    // Without this, a cancel that arrives between two waits is an unhandled rejection.
    cancelRequested.catch(() => undefined);
    /** Waits for `work`, or stops waiting as soon as the user cancels. */
    const orCancelled = <T>(work: Promise<T>): Promise<T> => Promise.race([work, cancelRequested]);
    /** The step the user sees, in the status line and next to the device. */
    const showStep = (msg: string) => {
        if (cancelled()) return;
        setStatus("syncing", msg, peerDeviceId);
        onProgress?.(msg);
    };
    let stopWaiting = () => {};

    try {
        showStep("Preparing to sync...");
        await orCancelled(ensureResponderSyncReady());
        await orCancelled(provisionAfterPrevious());

        // Only this peer's `docs-sync-finished` ends the wait: the events are
        // global, and another peer's must not end this round early.
        const peerNodeId = await orCancelled(peerNodeIdFor(peerDeviceId));

        showStep("Connecting to the other device...");

        let syncResolve: (() => void) | null = null;
        const syncPromise = new Promise<void>((res) => { syncResolve = res; });
        let settled = false;
        const settle = () => { if (!settled) { settled = true; syncResolve?.(); } };

        let contentReadyUnlisten: (() => void) | null = null;
        let syncFinishedUnlisten: (() => void) | null = null;
        let activityUnlisten: (() => void) | null = null;
        let entriesUnlisten: (() => void) | null = null;
        let entriesReceived = 0;
        let timeoutId: ReturnType<typeof setTimeout> | null = null;
        let waitStartedAt = 0;
        let lastActivityAt = 0;
        let peerWentSilent = false;
        let probeAttempts = 0;
        const PROBE_BACKOFF_MS = [PEER_SYNC_WAIT_MS, PEER_SYNC_WAIT_MS, 60_000, 120_000];
        const waitForPeer = () => {
            if (timeoutId) clearTimeout(timeoutId);
            const left = waitStartedAt + PEER_SYNC_MAX_WAIT_MS - Date.now();
            if (left <= 0) {
                settle();
                return;
            }
            const interval = PROBE_BACKOFF_MS[Math.min(probeAttempts, PROBE_BACKOFF_MS.length - 1)];
            timeoutId = setTimeout(() => void waitOver(), Math.min(interval, left));
        };
        // No sync-finished yet. The side sending a large library sees no
        // entries arrive, so ask the peer: while it answers, the exchange is
        // still going; when it does not, it is offline.
        const waitOver = async () => {
            if (settled) return;
            if (Date.now() - lastActivityAt < PEER_SYNC_WAIT_MS) {
                waitForPeer();
                return;
            }
            probeAttempts++;
            let reachable = false;
            try {
                const { invoke } = await import("@tauri-apps/api/core");
                reachable = (await invoke<boolean>("sync_probe_device", { peerDeviceId })) === true;
            } catch {
                reachable = false;
            }
            if (settled) return;
            if (!reachable) {
                settle();
                return;
            }
            const silentFor = Date.now() - Math.max(waitStartedAt, lastActivityAt);
            if (silentFor >= PEER_SYNC_MAX_SILENCE_MS) {
                peerWentSilent = true;
                settle();
                return;
            }
            showStep(`Waiting for the other device to finish (${describeDuration(silentFor)})...`);
            waitForPeer();
        };
        // Set only by this peer's sync-finished event: the peer was reached.
        let _syncActivityDetected = false;
        let contentSignalled = false;
        let graceTimer: ReturnType<typeof setTimeout> | null = null;
        // Settles at once when the peer's sync finished *and* content downloads
        // reported ready afterwards; otherwise CONTENT_SETTLE_GRACE_MS after the
        // sync finished (content-ready carries no peer, so it is only a hint).
        let settleSignals = 0;
        const signalSettle = () => {
            settleSignals++;
            if (settleSignals >= 2) settle();
        };

        try {
            const { listen: evListen } = await import("@tauri-apps/api/event");
            activityUnlisten = await evListen<{ peer?: string }>("docs-sync-activity", (event) => {
                // Entries are still arriving from this peer: keep waiting.
                if (settled || !timeoutId || !peerNodeId || event.payload?.peer !== peerNodeId) return;
                lastActivityAt = Date.now();
                probeAttempts = 0;
                if (entriesReceived === 0) showStep("Receiving changes...");
                waitForPeer();
            });
            entriesUnlisten = await evListen<{ entries?: unknown[]; deleted?: unknown[] }>("docs-entry-batch", (event) => {
                if (settled) return;
                entriesReceived += (event.payload?.entries?.length ?? 0) + (event.payload?.deleted?.length ?? 0);
                if (entriesReceived > 0) showStep(`Receiving changes (${entriesReceived.toLocaleString()} so far)...`);
            });
            contentReadyUnlisten = await evListen("docs-pending-content-ready", () => {
                debug(`[sync] Received docs-pending-content-ready`);
                if (_syncActivityDetected && !contentSignalled) {
                    contentSignalled = true;
                    signalSettle();
                }
            });
            syncFinishedUnlisten = await evListen<{ peer?: string; synced?: boolean; received?: number; sent?: number }>("docs-sync-finished", (event) => {
                const { peer, synced } = event.payload ?? {};
                if (peerNodeId && peer !== peerNodeId) {
                    debug(`[sync] Ignoring docs-sync-finished from another peer (${peer})`);
                    return;
                }
                if (_syncActivityDetected) return;
                if (synced === false) {
                    // The exchange with this peer failed: not reached this round.
                    debug("[sync] docs-sync-finished reported a failed exchange");
                    settle();
                    return;
                }
                debug("[sync] Received docs-sync-finished");
                _syncActivityDetected = true;
                showStep("Finishing sync...");
                signalSettle();
                graceTimer = setTimeout(settle, CONTENT_SETTLE_GRACE_MS);
            });
        } catch (e) {
            debug("[sync] sync events unavailable:", e);
        }

        stopWaiting = () => {
            settled = true;
            if (graceTimer) clearTimeout(graceTimer);
            if (timeoutId) clearTimeout(timeoutId);
            contentReadyUnlisten?.();
            syncFinishedUnlisten?.();
            activityUnlisten?.();
            entriesUnlisten?.();
        };

        // A cancel that arrived while listeners were being set up must not
        // start a fresh native exchange.
        if (cancelled()) throw new Error(SYNC_CANCELLED);
        const docsSyncError = await orCancelled(docsSyncNow(peerDeviceId));
        if (docsSyncError) {
            if (cancelled()) throw new Error(SYNC_CANCELLED);
            const isOffline = docsSyncError.includes("offline") || docsSyncError.includes("timeout");
            const errorMsg = isOffline
                ? `Peer is offline — try again later`
                : docsSyncError;
            setStatus("error", errorMsg);
            return { success: false, domainsUpdated: [], error: errorMsg };
        }

        // The exchange may be over already: its events can arrive before the command returns.
        if (!settled && !_syncActivityDetected) showStep("Connected. Waiting for changes...");
        waitStartedAt = Date.now();
        waitForPeer();

        await orCancelled(syncPromise);
        stopWaiting();

        const changedDomains = new Set<string>();
        const conflictsBefore = syncRuntime.conflictsFound;

        {
            const updated = await hydrateFromIrohDocs();
            for (const d of updated) changedDomains.add(d);
        }
        if (cancelled()) throw new Error(SYNC_CANCELLED);

        const liveEntries: Record<string, string> = {};
        for (const [k, v] of syncRuntime.pendingDocsEntries) {
            liveEntries[k] = v;
        }
        syncRuntime.pendingDocsEntries.clear();
        if (Object.keys(liveEntries).length > 0) {
            const { domainsUpdated } = await mergeIncomingData(liveEntries);
            for (const d of domainsUpdated) changedDomains.add(d);
        }

        await flushLiveBatchesOnRoundEnd();

        const postWaitBooks = useLibraryStore.getState().books.length;
        debug(`[sync] After wait: ${postWaitBooks} books`);

        if (cancelled()) throw new Error(SYNC_CANCELLED);

        if (!_syncActivityDetected) {
            // The peer never finished a sync with us: it was not reached. Not a
            // success, so the data stays dirty and the next round retries.
            const summary = peerWentSilent
                ? "The other device answers but its sync is stuck. Restart Theorem on both devices and try again."
                : "Peer offline";
            setStatus("error", summary);
            if (notifyOnComplete) {
                void notifySync("Sync Issue", summary);
            }
            return { success: false, domainsUpdated: [...changedDomains], error: summary };
        }

        const pendingDownloads = useLibraryStore.getState().books.filter(b => b.syncedWithoutFile === true && b.blobHash).length;

        let summary: string;
        if (changedDomains.size > 0) {
            const store = useLibraryStore.getState();
            const counts: Record<string, number> = {
                books: store.books.length,
                annotations: store.annotations.length,
                collections: store.collections.length,
                vocabulary: useVocabularyStore.getState().vocabularyTerms.length,
                rss_feeds: useRssStore.getState().feeds.length,
                rss_articles: useRssStore.getState().articles.length,
            };

            const visibleDomains = [...changedDomains].filter(d => d !== "deletion_tombstones");
            const parts = visibleDomains
                .map(d => {
                    const label = formatSyncDomainLabel(d);
                    const count = counts[d];
                    return count !== undefined ? `${count} ${label}` : label;
                })
                .join(", ");
            summary = `Synced: ${parts}`;
        } else if (pendingDownloads > 0) {
            summary = `Metadata synced, ${pendingDownloads} files available for download`;
        } else {
            summary = "Already up to date";
        }

        const roundConflicts = syncRuntime.conflictsFound - conflictsBefore;
        if (roundConflicts > 0) {
            summary += ` · ${roundConflicts} conflict${roundConflicts === 1 ? "" : "s"} to review`;
        }

        setStatus("synced", summary, peerDeviceId);
        syncRuntime.lastSyncPeerId = peerDeviceId;

        if (notifyOnComplete) {
            const { resolveNotificationIcon } = await import("./notifications");
            const successIcon = await resolveNotificationIcon("notify-success.png");
            void notifySync("Sync Complete", summary, successIcon);
        }

        void prefetchRecentBooks(peerDeviceId);
        // An edit made during the round may have missed it.
        syncRuntime.dataDirty = _localChanges !== changesBefore;

        return { success: true, domainsUpdated: [...changedDomains], conflicts: roundConflicts > 0 ? roundConflicts : undefined };
    } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error);
        if (cancelled()) {
            setStatus("idle", SYNC_CANCELLED);
            return cancelledResult();
        }
        setStatus("error", errMsg, peerDeviceId);
        if (notifyOnComplete) {
            void notifySync("Sync Error", errMsg);
        }
        return { success: false, domainsUpdated: [], error: errMsg };
    } finally {
        stopWaiting();
        stopListeningForCancel();
        syncRuntime.isMerging = false;
        syncRuntime.roundCancelToken = -1;
    }
}

/** Stops the running round and those waiting for their turn; their callers get "Sync cancelled" at once. */
export function cancelRunningSync(): void {
    syncRuntime.cancelGeneration++;
    for (const handler of [..._cancelHandlers]) handler();
    clearLiveBatches();
    import("../store").then(({ useUIStore }) => useUIStore.getState().setDownloadingBook(undefined)).catch(() => {});
    setStatus("idle", "Sync cancelled");
    debug("[sync] Cancel requested");
}

const DOWNLOAD_CONCURRENCY = 3;

export async function downloadBookOnDemand(bookId: string): Promise<boolean> {
    if (!isTauri()) {
        const { useUIStore } = await import("../store");
        setStatus("syncing", "Downloading encrypted book...");
        useUIStore.getState().setDownloadingBook(bookId);
        try {
            const { webDownloadBookOnDemand } = await import("./web-cloud-sync");
            const ok = await webDownloadBookOnDemand(bookId);
            setStatus(ok ? "synced" : "idle", ok ? "Book downloaded" : "Cloud book unavailable");
            return ok;
        } finally {
            useUIStore.getState().setDownloadingBook(undefined);
        }
    }

    const { useUIStore } = await import("../store");
    const cancelToken = syncRuntime.cancelGeneration;
    let finalStatus: [DeviceSyncStatus, string] = ["idle", "Book download failed — peer not available"];
    setStatus("syncing", "Downloading book...");
    useUIStore.getState().setDownloadingBook(bookId);

    try {
        const { downloadBookFile, getPairedDevices: getDevices } = await import("./device-sync");

        const peerIds: string[] = [];
        if (syncRuntime.lastSyncPeerId) peerIds.push(syncRuntime.lastSyncPeerId);
        const devices = await getDevices().catch(() => []);
        for (const d of devices) {
            if (!peerIds.includes(d.deviceId)) peerIds.push(d.deviceId);
        }

        for (const peerId of peerIds) {
            if (cancelToken !== syncRuntime.cancelGeneration) {
                finalStatus = ["idle", "Sync cancelled"];
                break;
            }
            try {
                debug(`[file-xfer] Attempting download of ${bookId} from peer ${peerId}...`);
                const destPath = await downloadBookFile(peerId, bookId);
                try {
                    await sqliteRegisterMaterializedBook(bookId);
                } catch (e) {
                    debug(`[file-xfer] failed to register ${bookId} in sqlite: ${e}`);
                }
                useLibraryStore.getState().updateBook(bookId, {
                    syncedWithoutFile: false,
                    filePath: destPath,
                    storagePath: destPath,
                });
                finalStatus = ["synced", "Book downloaded"];
                return true;
            } catch (e) {
                const errStr = String(e);
                console.error(`[file-xfer] download failed for ${bookId} from ${peerId}: ${errStr}`);
                if (errStr.includes("PEER_BOOK_DELETED")) {
                    console.warn(`[file-xfer] Book ${bookId} was deleted on peer; purging ghost card locally`);
                    finalStatus = ["idle", "Book was deleted on peer"];
                    useLibraryStore.getState().removeBook(bookId);
                    return false;
                }
            }
        }
        if (cancelToken === syncRuntime.cancelGeneration && ((await cloudSyncReadiness()).ready)) {
            try {
                const { cloudDownloadBook } = await import("./cloud-sync");
                const destPath = await cloudDownloadBook(bookId);
                useLibraryStore.getState().updateBook(bookId, {
                    syncedWithoutFile: false,
                    filePath: destPath,
                    storagePath: destPath,
                });
                finalStatus = ["synced", "Book downloaded from Cloud"];
                return true;
            } catch (e) {
                debug(`[cloud-sync] cloud download failed for ${bookId}: ${e}`);
            }
        }
        if (peerIds.length === 0) {
            console.warn(`[file-xfer] No paired devices or cloud blob found to download ${bookId}`);
            finalStatus = ["idle", "Book download failed — no paired devices"];
        }
        return false;
    } catch (e) {
        if (import.meta.env.DEV) console.warn(`[file-xfer] download of ${bookId} failed:`, e);
        finalStatus = ["error", "Book download failed"];
        return false;
    } finally {
        // Never leave the spinner or a "syncing" status behind. While a round
        // runs it owns the status and sets the final one itself.
        useUIStore.getState().setDownloadingBook(undefined);
        if (!syncRuntime.isMerging) setStatus(finalStatus[0], finalStatus[1]);
    }
}

async function prefetchRecentBooks(peerDeviceId: string): Promise<void> {
    const cancelToken = syncRuntime.cancelGeneration;
    const { downloadBookFile } = await import("./device-sync");

    const books = useLibraryStore.getState().books
        .filter((b) => b.syncedWithoutFile && b.lastReadAt)
        .sort((a, b) => {
            const aDate = a.lastReadAt instanceof Date ? a.lastReadAt : new Date(a.lastReadAt!);
            const bDate = b.lastReadAt instanceof Date ? b.lastReadAt : new Date(b.lastReadAt!);
            return bDate.getTime() - aDate.getTime();
        })
        .slice(0, 10);

    if (books.length === 0) return;

    let index = 0;
    await Promise.all(
        Array.from({ length: DOWNLOAD_CONCURRENCY }, async () => {
            while (index < books.length && cancelToken === syncRuntime.cancelGeneration) {
                const book = books[index++];
                try {
                    const destPath = await downloadBookFile(peerDeviceId, book.id);
                    try {
                        await sqliteRegisterMaterializedBook(book.id);
                    } catch (e) {
                        debug(`[file-xfer] failed to register ${book.id} in sqlite: ${e}`);
                    }
                    useLibraryStore.getState().updateBook(book.id, {
                        syncedWithoutFile: false,
                        filePath: destPath,
                        storagePath: destPath,
                    });
                } catch (e) {
                    // Prefetch is best effort: the book downloads on demand when opened.
                    debug(`[file-xfer] prefetch of ${book.id} failed: ${e}`);
                }
            }
        }),
    );
}

const AUTO_SYNC_INTERVAL_MS = 2 * 60 * 1000;
const STARTUP_SYNC_DELAY_MS = 5000;
const MUTATION_SYNC_DEBOUNCE_MS = 2000;
const READING_SYNC_THROTTLE_MS = 30_000;
const CLOUD_READING_MIN_INTERVAL_MS = 5 * 60_000;

let _autoSyncTimer: ReturnType<typeof setInterval> | null = null;
let _mutationSyncTimer: ReturnType<typeof setTimeout> | null = null;
let _autoSyncCleanups: Array<() => void> = [];
let _isAutoSyncing = false;
let _lastCloudSyncAt = 0;
let _lastMutationKind: "edit" | "reading" = "edit";
/** Counts local changes, to tell whether one was made while a round ran. */
let _localChanges = 0;
let _autoSyncStartedAt = 0;
/** The app came back while an old round was still marked as running. */
let _resumeAfterRound = false;

async function autoSyncRound(force = false): Promise<void> {
    if (!isTauri() || _isAutoSyncing) return;
    if (!force && !syncRuntime.dataDirty) return;

    const { settings } = useSettingsStore.getState();
    const devices = await getPairedDevices().catch(() => []);
    const cloudReady = await isCloudAutoSyncReady();
    if (!settings.deviceSync?.autoSyncEnabled && !cloudReady) return;
    if (devices.length === 0 && !cloudReady) return;

    _isAutoSyncing = true;
    _autoSyncStartedAt = Date.now();
    const changesBefore = _localChanges;
    const cancelToken = syncRuntime.cancelGeneration;
    const cancelled = () => cancelToken !== syncRuntime.cancelGeneration;
    try {
        let anySynced = false;
        if (settings.deviceSync?.autoSyncEnabled) {
            for (const device of devices) {
                if (cancelled()) break;
                const result = await runDeviceSync(device.deviceId);
                if (result.success) {
                    anySynced = true;
                }
            }
        }
        const skipCloudForReading =
            !force &&
            _lastMutationKind === "reading" &&
            Date.now() - _lastCloudSyncAt < CLOUD_READING_MIN_INTERVAL_MS;
        const skipCloudForRateLimit = !force && Date.now() < _cloudRateLimitedUntil;
        if (cloudReady && !skipCloudForReading && !skipCloudForRateLimit && !cancelled()) {
            const cloudResult = await runCloudSync();
            if (cloudResult.success) {
                _lastCloudSyncAt = Date.now();
                anySynced = true;
            }
        }
        if (devices.length > 0 || (cloudReady && !skipCloudForReading)) {
            syncRuntime.dataDirty = !anySynced || _localChanges !== changesBefore;
        }
    } catch {

    } finally {
        _isAutoSyncing = false;
        _lastAutoSyncRoundAt = Date.now();
        if (_resumeAfterRound) {
            _resumeAfterRound = false;
            if (!cancelled()) void autoSyncRound(true);
        }
    }
}

/** Returning to the app runs a round when the last one is older than this. */
export const RESUME_SYNC_STALE_MS = 30_000;
let _lastAutoSyncRoundAt = 0;
let _lastResumeSyncAt = 0;

/**
 * The app came back to the foreground (page visible again, or Tauri's
 * `resumed` on phones): run a round when auto sync is on and the last round
 * (or resume request) is older than RESUME_SYNC_STALE_MS. Both signals
 * usually arrive together; the second is dropped here. Returns whether a
 * round was started.
 */
export function syncAfterResume(now = Date.now()): boolean {
    if (!isTauri()) return false;
    if (_isAutoSyncing) {
        // A phone suspends the app in the middle of a round. That round ends
        // late or fails; what changed meanwhile needs another one.
        if (now - _autoSyncStartedAt >= RESUME_SYNC_STALE_MS) _resumeAfterRound = true;
        return false;
    }
    const { settings } = useSettingsStore.getState();
    if (!settings.deviceSync?.autoSyncEnabled && !_cloudSyncReadyCached) return false;
    if (now - Math.max(_lastAutoSyncRoundAt, _lastResumeSyncAt) < RESUME_SYNC_STALE_MS) return false;
    _lastResumeSyncAt = now;
    void autoSyncRound(true);
    return true;
}

export function __setLastAutoSyncRoundAtForTests(at: number): void {
    _lastAutoSyncRoundAt = at;
    _lastResumeSyncAt = 0;
}

/**
 * Schedule a full sync round after a local change.
 *
 * `"edit"` (default): highlights, notes, shelves, settings… 2s trailing debounce.
 * `"reading"`: progress / reading stats, which change on every page turn. A
 * full round (provision + fetch + merge of every entity, all on the main
 * thread) 2s after each page turn made reading stall whenever the reader
 * paused; the live docs bridge already propagates each change, so these are
 * throttled to at most one round per READING_SYNC_THROTTLE_MS. An edit
 * arriving while a reading round is pending pulls it forward.
 */
export function scheduleMutationSync(kind: "edit" | "reading" = "edit"): void {
    _lastMutationKind = kind;
    _localChanges++;
    // Also before Cloud Sync is known to be ready, just after the start.
    syncRuntime.dataDirty = true;
    const { settings } = useSettingsStore.getState();
    if (!settings.deviceSync?.autoSyncEnabled && !_cloudSyncReadyCached) return;

    const delay = kind === "reading" ? READING_SYNC_THROTTLE_MS : MUTATION_SYNC_DEBOUNCE_MS;
    if (_mutationSyncTimer) {
        // A pending reading-round keeps its schedule (throttle, not debounce);
        // anything else reschedules to its own, shorter, delay.
        if (kind === "reading") return;
        clearTimeout(_mutationSyncTimer);
    }
    _mutationSyncTimer = setTimeout(async () => {
        _mutationSyncTimer = null;

        if (_isAutoSyncing) {
            syncRuntime.dataDirty = true;
            scheduleMutationSync(kind);
            return;
        }
        void autoSyncRound();
    }, delay);
}

export async function startAutoSync(): Promise<() => void> {
    stopAutoSync();

    if (!isTauri()) {
        return () => {};
    }

    const cleanups: Array<() => void> = [];

    const startupTimer = setTimeout(() => {
        void autoSyncRound(true);
    }, STARTUP_SYNC_DELAY_MS);
    cleanups.push(() => clearTimeout(startupTimer));

    let tickCount = 0;
    _autoSyncTimer = setInterval(() => {
        tickCount++;
        void autoSyncRound(tickCount % 5 === 0);
    }, AUTO_SYNC_INTERVAL_MS);
    cleanups.push(() => {
        if (_autoSyncTimer) {
            clearInterval(_autoSyncTimer);
            _autoSyncTimer = null;
        }
    });

    const onVisibilityChange = () => {
        if (document.visibilityState === "visible") {
            syncAfterResume();
            void isCloudAutoSyncReady().then((ready) => {
                if (ready) {
                    syncAfterResume();
                    return import("./cloud-sync").then((m) => m.cloudStartEventStream()).catch(() => undefined);
                }
            });
        } else if (document.visibilityState === "hidden") {
            void import("./cloud-sync").then((m) => m.cloudStopEventStream()).catch(() => undefined);
            // Written first: the system may suspend the app at any moment.
            void flushAllPersistence().catch(() => undefined).then(() => {
                if (syncRuntime.dataDirty) return autoSyncRound(true);
            });
        }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    cleanups.push(() => document.removeEventListener("visibilitychange", onVisibilityChange));

    // Phones: the activity resumed (the page does not always report a pause
    // as a visibility change). `syncAfterResume` drops the duplicate.
    if (isTauri()) {
        try {
            const { listen } = await import("@tauri-apps/api/event");
            cleanups.push(await listen("tauri://resumed", () => {
                void (async () => {
                    if (syncRuntime.initialProvisionDone) {
                        await import("@tauri-apps/api/core")
                            .then(({ invoke }) => invoke("iroh_network_change").catch(() => undefined))
                            .catch(() => undefined);
                    }
                    const cloudReady = await isCloudAutoSyncReady();
                    syncAfterResume();
                    if (cloudReady) {
                        await import("./cloud-sync")
                            .then((m) => m.cloudStartEventStream())
                            .catch(() => undefined);
                    }
                })();
            }));
        } catch (e) {
            console.error("[sync] Resume listener could not be set up:", e);
        }
    }

    if (isTauri()) {
        try {
            const { listen } = await import("@tauri-apps/api/event");
            const unlisten = await listen("tray-sync-now", () => {
                void autoSyncRound(true);
            });
            cleanups.push(unlisten);
        } catch (e) {
            console.error("[sync] Tray sync listener could not be set up:", e);
        }
    }

    if (isTauri()) {
        try {
            const unlisten = await initDocsLiveListener();
            cleanups.push(unlisten);
        } catch (e) {
            console.error("[sync] Live sync listener could not be set up:", e);
        }
    }

    if (isTauri()) {
        try {
            const { listen } = await import("@tauri-apps/api/event");
            let lastPeerOnlineSync = 0;
            const PEER_ONLINE_COOLDOWN_MS = 30_000;
            const peerOnlineUnlisten = await listen<{ peer: string }>("docs-peer-online", async (event) => {
                const nodeId = event.payload.peer;
                if (!nodeId) return;
                const now = Date.now();
                if (now - lastPeerOnlineSync < PEER_ONLINE_COOLDOWN_MS) return;
                lastPeerOnlineSync = now;
                try {
                    const devices = await getPairedDevices();
                    const matched = devices.find(d => d.irohNodeId === nodeId);
                    if (matched) {
                        debug(`[sync] Peer ${matched.deviceName} (${matched.deviceId}) came online — auto-syncing`);
                        void runDeviceSync(matched.deviceId);
                    }
                } catch (e) {
                    console.error("[sync] Syncing with a peer that came online failed:", e);
                }
            });
            cleanups.push(peerOnlineUnlisten);
        } catch (e) {
            console.error("[sync] Peer-online listener could not be set up:", e);
        }
    }

    if (isTauri()) {
        try {
            const { listen } = await import("@tauri-apps/api/event");
            const docReimportedUnlisten = await listen("doc-reimported", () => {
                debug("[sync] Doc re-imported from ticket — marking provisioning needed");
                markProvisioningNeeded();
                void autoSyncRound(true);
            });
            cleanups.push(docReimportedUnlisten);

            const needsReprovisionUnlisten = await listen("sync-needs-reprovision", () => {
                debug("[sync] Iroh store recreated — marking provisioning needed");
                markProvisioningNeeded();
                void autoSyncRound(true);
            });
            cleanups.push(needsReprovisionUnlisten);
        } catch (e) {
            console.error("[sync] Doc re-import listener could not be set up:", e);
        }
    }

    if (isTauri()) {
        try {
            const { listen } = await import("@tauri-apps/api/event");
            const syncDocMissingUnlisten = await listen<{ deviceId: string; deviceName: string }>(
                "sync-doc-missing",
                (event) => {
                    console.warn(
                        `[sync] Paired device "${event.payload.deviceName}" has no sync doc. ` +
                        `Sync will connect but exchange no data. Re-pair to fix.`,
                    );
                    setStatus("error", `Re-pair required with ${event.payload.deviceName}`);
                },
            );
            cleanups.push(syncDocMissingUnlisten);

            // The other device unpaired this one (it told us, or refused us):
            // it is forgotten here too.
            cleanups.push(await listen<{ deviceId: string; deviceName: string }>("sync-peer-removed", (event) => {
                const name = event.payload.deviceName || "A paired device";
                setStatus("idle", `${name} removed this device`);
                void import("sonner").then(({ toast }) => {
                    toast(`${name} removed this device`, { description: "Pair them again to sync." });
                }).catch(() => {});
                void notifySync("Device removed", `${name} removed this device. Pair them again to sync.`);
            }));
            // Names, protocols or the device set changed: older devices may
            // have gone (or come), which decides whether whole lists are written.
            cleanups.push(await listen("paired-devices-changed", () => {
                void getPairedDevices()
                    .then((devices) => {
                        noteSyncProtocols(devices);
                        if (devices.length > 0) {
                            void ensureResponderSyncReady();
                        } else {
                            void irohStop().catch(() => undefined);
                        }
                    })
                    .catch(() => {});
            }));

            cleanups.push(await listen<{ seq?: number }>("cloud-sync-seq-advanced", (event) => {
                void syncWithCloudAfterRunningRound(event.payload?.seq ?? 0);
            }));
            if (document.visibilityState === "visible") {
                void isCloudAutoSyncReady().then((ready) => {
                    if (ready) {
                        return import("./cloud-sync").then((m) => m.cloudStartEventStream()).catch(() => undefined);
                    }
                });
            }
        } catch (e) {
            console.error("[sync] Sync listeners could not be set up:", e);
        }
    }

    _autoSyncCleanups = cleanups;
    return () => stopAutoSync();
}

export function stopAutoSync(): void {
    for (const cleanup of _autoSyncCleanups) {
        cleanup();
    }
    _autoSyncCleanups = [];
    if (_autoSyncTimer) {
        clearInterval(_autoSyncTimer);
        _autoSyncTimer = null;
    }
    if (_mutationSyncTimer) {
        clearTimeout(_mutationSyncTimer);
        _mutationSyncTimer = null;
    }
    syncRuntime.dataDirty = false;
    if (isTauri()) {
        void import("./cloud-sync").then((m) => m.cloudStopEventStream()).catch(() => undefined);
    }
}
