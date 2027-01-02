/**
 * Browser end-to-end encrypted Cloud Sync client for `read.fundaments.work`.
 *
 * Uses the shared `.fundaments.work` HttpOnly session cookie with
 * `credentials: "include"` against `https://sync.fundaments.work`, derives and
 * unwraps keys inside `theorem-core` WASM (`Argon2id` + `ChaCha20-Poly1305`),
 * and writes synced books/metadata into browser storage so every desktop and
 * mobile book opens on the web.
 */
import { decompress as decompressZstd } from "fzstd";
import { get as idbGet, set as idbSet } from "idb-keyval";
import { useLibraryStore, useRssStore, useSettingsStore, useVocabularyStore } from "../store";
import type { RssArticle } from "../types";
import { getBookData, saveBookData } from "./storage";
import { flushAllPersistence } from "./persist-storage";
import { CLOUD_SYNC_API_ORIGIN } from "./distribution";
import { initTheoremCoreWasm } from "./theorem-core";
import { buildCoverEntry, coverEntryKey, needsCoverEntry } from "./sync-covers";
import { mergeTombstones } from "./sync-import";
import { mergeIncomingData } from "./sync-merge-engine";
import { serializeBookForSync } from "./sync-provision";
import {
    annotationEntryKey,
    epochOf,
    fingerprint,
    RSS_ARTICLE_KEY_PREFIX,
    RSS_FEED_KEY_PREFIX,
    tombstoneEntryKey,
    VOCAB_KEY_PREFIX,
} from "./sync-runtime-state";
import {
    wasm_cloud_blinded_blob_hmac,
    wasm_cloud_blinded_entity_hmac,
    wasm_cloud_blinded_object_hmac,
    wasm_cloud_decrypt_blob,
    wasm_cloud_decrypt_checkpoint,
    wasm_cloud_decrypt_delta,
    wasm_cloud_decrypt_object,
    wasm_cloud_encrypt_blob_chunk,
    wasm_cloud_encrypt_delta,
    wasm_cloud_encrypt_object,
    wasm_cloud_setup_key,
    wasm_cloud_unlock_key,
    wasm_cloud_zstd_raw_frame,
} from "../wasm/theorem_core.js";
import { CloudSyncError, type CloudSyncOutcome } from "./cloud-sync";

const SYNC_PROTOCOL = 6;
const WEB_DEVICE_ID = "web";
const EXTERNAL_OBJECT_THRESHOLD_BYTES = 16 * 1024;
/** What the server accepts in one push. */
const MAX_PUSH_OBJECTS = 1_000;
const MAX_PUSH_OBJECT_BYTES = 64 * 1024 * 1024;
const MAX_PUSH_DELETIONS = 5_000;
/** Entry bytes inside one delta, as in the native client: escaping can double them. */
const MAX_DELTA_INLINE_BYTES = 12 * 1024 * 1024;
/** Room for what encryption adds to an object. */
const OBJECT_OVERHEAD_BYTES = 64;
const OBJECT_UPLOADS_AT_ONCE = 6;
const BLOB_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_BLOB_FILE_BYTES = 60 * 1024 * 1024;
const MAX_ENCRYPTED_BLOB_BYTES = 64 * 1024 * 1024;
const SESSION_DEK_PREFIX = "theorem_web_cloud_dek:";
const WEB_SYNC_STATE_PREFIX = "theorem-web-cloud-state:";
const WEB_ACTIVE_UID_KEY = "theorem-web-cloud-active-uid";

export interface WebAccountStatus {
    signedIn: boolean;
    uid: string | null;
    email: string | null;
    plan: string;
    keyEpoch: number;
    keyUnlocked: boolean;
    lastCloudSeq: number;
    lastCloudSyncAt: string | null;
    autoSync?: boolean;
    blobQuotaBytes?: number;
}

interface UnlockedDekSession {
    uid: string;
    keyEpoch: number;
    dekB64: string;
}

export type WebBlobStatus = "ready" | "quota_blocked" | "skipped_too_large";

interface PersistedWebSyncState {
    keyEpoch: number;
    lastCloudSeq: number;
    lastCloudSyncAt: string | null;
    markers: Record<string, string>;
    blobStatuses?: Record<string, WebBlobStatus>;
    /**
     * The markers of large entries can be trusted. Versions before this field
     * recorded those as sent without uploading them, so a position without it
     * offers them again.
     */
    objectsUploaded?: boolean;
}

interface DeltaEnvelopePayload {
    formatVersion: number;
    protocol: number;
    uid: string;
    deviceId: string;
    keyEpoch: number;
    sentAtMs: number;
    entries: Record<string, string>;
    externalObjects: Record<string, string>;
    deletedKeys: string[];
}

interface PullDeltaDescriptor {
    seq: number;
    deviceId: string;
    sizeBytes: number;
    downloadUrl: string;
}

interface PullResponse {
    keyEpoch: number;
    latestSeq: number;
    activeCheckpointSeq?: number;
    deltas: PullDeltaDescriptor[];
    checkpointDownloadUrl?: string | null;
    serverTimeMs: number;
}

interface PushPrepareResponse {
    reservationId: string;
    deltaTarget: {
        key: string;
        uploadUrl: string;
    };
    objectTargets: Array<{
        key: string;
        uploadUrl: string;
    }>;
}

interface PushCommitResponse {
    seq: number;
    keyEpoch: number;
    serverTimeMs: number;
}

async function parseProblem(res: Response, fallback: string): Promise<{ code?: string; title: string }> {
    try {
        const body = (await res.json()) as { code?: string; title?: string };
        return { code: body.code, title: body.title || fallback };
    } catch {
        return { title: fallback };
    }
}

async function parseApiError(res: Response, fallback: string): Promise<string> {
    return (await parseProblem(res, fallback)).title;
}

function httpError(status: number, message: string): Error {
    if (status === 429) {
        return new CloudSyncError({ kind: "rate_limited", message });
    }
    if (status === 413) {
        return new CloudSyncError({ kind: "quota_exceeded", message });
    }
    if (status === 401) {
        return new CloudSyncError({ kind: "unauthorized", message });
    }
    if (status === 403) {
        return new CloudSyncError({ kind: "forbidden", message });
    }
    return new Error(message);
}

/** Drops the outdated key, so the account shows as locked until it is unlocked again. */
function keyChanged(uid: string): CloudSyncError {
    clearUnlockedWebDek(uid);
    return new CloudSyncError({
        kind: "conflict",
        message: "Your sync key changed on another device. Unlock it again to keep syncing.",
    });
}

/** Why a push request was refused. After a `retry` one, pulling and pushing again can succeed. */
async function pushFailure(res: Response, uid: string, fallback: string): Promise<{ error: Error; retry: boolean }> {
    const { code, title } = await parseProblem(res, fallback);
    if (code === "key_epoch_mismatch") return { error: keyChanged(uid), retry: false };
    if (res.status === 429) {
        return {
            error: new CloudSyncError({
                kind: "rate_limited",
                message: title || "Daily Cloud Sync limit reached. Try again later.",
            }),
            retry: false,
        };
    }
    if (res.status === 413 || code === "quota_exceeded") {
        return {
            error: new CloudSyncError({ kind: "quota_exceeded", message: title }),
            retry: false,
        };
    }
    const message = code === "seq_conflict"
        ? "Another device was syncing at the same time. Try again in a moment."
        : title;
    return { error: new Error(message), retry: res.status === 409 };
}

/**
 * Downloads one external object. Null when it is gone for good, so one lost
 * cover cannot stop sync; any other failure can pass and ends the round,
 * because entries before the saved position are never pulled again.
 */
async function downloadObject(objHmac: string): Promise<Uint8Array | null> {
    const isGone = (res: Response) => res.status === 404 || res.status === 410;
    const metaRes = await fetch(
        `${CLOUD_SYNC_API_ORIGIN}/v1/sync/objects/${encodeURIComponent(objHmac)}`,
        { credentials: "include" },
    );
    if (isGone(metaRes)) return null;
    if (!metaRes.ok) throw httpError(metaRes.status, await parseApiError(metaRes, "Failed to read a synced item"));
    const { downloadUrl } = (await metaRes.json()) as { downloadUrl: string };
    const res = await fetch(downloadUrl);
    if (isGone(res)) return null;
    if (!res.ok) throw new Error(`Download of a synced item failed (HTTP ${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
}

function getUnlockedDek(uid: string): UnlockedDekSession | null {
    try {
        const raw = sessionStorage.getItem(`${SESSION_DEK_PREFIX}${uid}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<UnlockedDekSession>;
        if (parsed.uid !== uid || typeof parsed.dekB64 !== "string" || !parsed.dekB64) {
            return null;
        }
        return {
            uid: parsed.uid,
            keyEpoch: typeof parsed.keyEpoch === "number" ? parsed.keyEpoch : 1,
            dekB64: parsed.dekB64,
        };
    } catch {
        return null;
    }
}

function setUnlockedDek(session: UnlockedDekSession): void {
    try {
        sessionStorage.setItem(`${SESSION_DEK_PREFIX}${session.uid}`, JSON.stringify(session));
    } catch {
        // Ignore restricted sessionStorage contexts.
    }
}

export function clearUnlockedWebDek(uid?: string): void {
    try {
        if (uid) {
            sessionStorage.removeItem(`${SESSION_DEK_PREFIX}${uid}`);
            return;
        }
        const toDelete: string[] = [];
        for (let i = 0; i < sessionStorage.length; i++) {
            const k = sessionStorage.key(i);
            if (k && k.startsWith(SESSION_DEK_PREFIX)) toDelete.push(k);
        }
        for (const k of toDelete) sessionStorage.removeItem(k);
    } catch {
        // Ignore restricted sessionStorage contexts.
    }
}

async function loadSyncState(uid: string): Promise<PersistedWebSyncState> {
    try {
        const saved = await idbGet<PersistedWebSyncState>(`${WEB_SYNC_STATE_PREFIX}${uid}`);
        if (saved && typeof saved === "object") {
            return {
                keyEpoch: saved.keyEpoch || 0,
                lastCloudSeq: saved.lastCloudSeq || 0,
                lastCloudSyncAt: saved.lastCloudSyncAt ?? null,
                markers: saved.markers ?? {},
                blobStatuses: saved.blobStatuses ?? {},
                objectsUploaded: saved.objectsUploaded,
            };
        }
    } catch {
        // Fall through to clean initial state.
    }
    return { keyEpoch: 0, lastCloudSeq: 0, lastCloudSyncAt: null, markers: {}, blobStatuses: {} };
}

/**
 * The saved position, or a fresh start when it belongs to another sync key: a
 * reset empties the cloud, so numbering starts over and everything held here
 * has to be offered again.
 */
export function syncStateForKey(
    saved: PersistedWebSyncState,
    keyEpoch: number,
): PersistedWebSyncState {
    if (keyEpoch <= 0 || saved.keyEpoch === keyEpoch) return saved;
    if (saved.keyEpoch === 0) {
        // Untagged state with a position or markers was written before the
        // epoch was recorded: treat it like another key's position.
        if (saved.lastCloudSeq === 0 && Object.keys(saved.markers).length === 0) {
            return { ...saved, keyEpoch };
        }
        return { ...saved, keyEpoch, lastCloudSeq: 0, markers: {} };
    }
    return { ...saved, keyEpoch, lastCloudSeq: 0, markers: {} };
}

async function saveSyncState(uid: string, state: PersistedWebSyncState): Promise<void> {
    await idbSet(WEB_ACTIVE_UID_KEY, uid).catch(() => undefined);
    await idbSet(`${WEB_SYNC_STATE_PREFIX}${uid}`, state);
}

/** Returns the cached Web Cloud blob status for `bookId`, if recorded. */
export async function webBookBlobStatus(bookId: string): Promise<WebBlobStatus | null> {
    try {
        const uid = await idbGet<string>(WEB_ACTIVE_UID_KEY);
        if (!uid) return null;
        const state = await loadSyncState(uid);
        return state.blobStatuses?.[bookId] ?? null;
    } catch {
        return null;
    }
}

export async function webFetchAccountStatus(): Promise<WebAccountStatus> {
    const res = await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/me`, {
        credentials: "include",
    });
    if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
            return {
                signedIn: false,
                uid: null,
                email: null,
                plan: "none",
                keyEpoch: 0,
                keyUnlocked: false,
                lastCloudSeq: 0,
                lastCloudSyncAt: null,
            };
        }
        throw httpError(res.status, `Account status check failed (HTTP ${res.status})`);
    }
    const profile = (await res.json()) as {
        uid: string;
        email: string | null;
        entitlement?: { plan?: string; autoSync?: boolean; blobQuotaBytes?: number };
        keyEpoch: number | null;
    };
    await idbSet(WEB_ACTIVE_UID_KEY, profile.uid).catch(() => undefined);
    const unlocked = getUnlockedDek(profile.uid);
    const localState = await loadSyncState(profile.uid);
    const keyEpoch = profile.keyEpoch ?? localState.keyEpoch ?? 0;
    const keyMatches = Boolean(unlocked && (keyEpoch === 0 || unlocked.keyEpoch === keyEpoch));
    return {
        signedIn: true,
        uid: profile.uid,
        email: profile.email,
        plan: profile.entitlement?.plan ?? "none",
        keyEpoch,
        keyUnlocked: keyMatches,
        lastCloudSeq: localState.lastCloudSeq,
        lastCloudSyncAt: localState.lastCloudSyncAt,
        autoSync: profile.entitlement?.autoSync,
        blobQuotaBytes: profile.entitlement?.blobQuotaBytes,
    };
}

export async function webCloudLogout(uid?: string | null): Promise<void> {
    clearUnlockedWebDek(uid ?? undefined);
    await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/auth/logout`, {
        method: "POST",
        credentials: "include",
    }).catch(() => undefined);
}

export async function webCloudKeySetup(
    passphrase: string,
    resetExisting = false,
): Promise<{ keyEpoch: number; recoveryWords: string }> {
    const status = await webFetchAccountStatus();
    if (!status.signedIn || !status.uid) {
        throw new Error("Sign in first via Theorem Cloud.");
    }
    const ok = await initTheoremCoreWasm();
    if (!ok) throw new Error("Crypto WASM runtime unavailable");

    let targetEpoch = 1;
    if (resetExisting) {
        const keyRes = await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/sync/key`, {
            credentials: "include",
        });
        if (keyRes.ok) {
            const cur = (await keyRes.json()) as { keyEpoch: number };
            targetEpoch = cur.keyEpoch + 1;
        }
    }

    const setupJson = wasm_cloud_setup_key(status.uid, targetEpoch, passphrase);
    const parsed = JSON.parse(setupJson) as {
        envelope: Record<string, unknown>;
        dekB64: string;
        recoveryWords: string;
    };

    const path = resetExisting ? "/v1/sync/key/reset" : "/v1/sync/key/init";
    const res = await fetch(`${CLOUD_SYNC_API_ORIGIN}${path}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(parsed.envelope),
    });
    if (!res.ok) {
        throw new Error(await parseApiError(res, "Failed to save sync key"));
    }
    const stored = (await res.json()) as { keyEpoch: number };
    setUnlockedDek({
        uid: status.uid,
        keyEpoch: stored.keyEpoch,
        dekB64: parsed.dekB64,
    });
    const prev = await loadSyncState(status.uid);
    await saveSyncState(status.uid, {
        keyEpoch: stored.keyEpoch,
        lastCloudSeq: resetExisting ? 0 : prev.lastCloudSeq,
        lastCloudSyncAt: prev.lastCloudSyncAt,
        markers: resetExisting ? {} : prev.markers,
        objectsUploaded: prev.objectsUploaded,
    });
    return { keyEpoch: stored.keyEpoch, recoveryWords: parsed.recoveryWords };
}

export async function webCloudKeyUnlock(
    passphrase?: string,
    recoveryWords?: string,
): Promise<number> {
    const status = await webFetchAccountStatus();
    if (!status.signedIn || !status.uid) {
        throw new Error("Sign in first via Theorem Cloud.");
    }
    const ok = await initTheoremCoreWasm();
    if (!ok) throw new Error("Crypto WASM runtime unavailable");

    const envRes = await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/sync/key`, {
        credentials: "include",
    });
    if (envRes.status === 404) {
        throw new Error("Cloud Sync key is not initialized yet. Set up your passphrase first.");
    }
    if (!envRes.ok) {
        throw new Error(await parseApiError(envRes, "Failed to fetch sync key envelope"));
    }
    const envelopeJson = await envRes.text();
    const unlockedJson = wasm_cloud_unlock_key(
        envelopeJson,
        status.uid,
        passphrase || null,
        recoveryWords || null,
    );
    const unlocked = JSON.parse(unlockedJson) as { dekB64: string; keyEpoch: number };
    setUnlockedDek({
        uid: status.uid,
        keyEpoch: unlocked.keyEpoch,
        dekB64: unlocked.dekB64,
    });
    return unlocked.keyEpoch;
}

function toMarkerString(val: string | Date | undefined | null, fallback = ""): string {
    if (!val) return fallback;
    return val instanceof Date ? val.toISOString() : String(val);
}

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/** Whether an entry is stored as an object of its own instead of inside the delta. */
function isExternal(value: string): boolean {
    return byteLength(value) > EXTERNAL_OBJECT_THRESHOLD_BYTES;
}

/** One entry this browser can push. `marker` is what the sync state remembers of it. */
interface PushCandidate {
    key: string;
    value: string;
    marker: string;
    /** For a deletion record: what was deleted, and when. */
    deletion?: { entityKey: string; deletedAtMs: number };
}

/** JSON with sorted keys: equal contents give equal text, whoever wrote them. */
function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, v: unknown) => (
        v && typeof v === "object" && !Array.isArray(v)
            ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
            : v
    ));
}

/**
 * An entry's contents without the parts that differ between devices holding
 * the same thing: a change in those alone is nothing to push.
 */
function sharedContents(key: string, value: string): string {
    const contents = JSON.parse(value) as Record<string, unknown>;
    if (key === "settings") {
        for (const own of ["_settingsUpdatedAt", "deviceSync", "vault", "cli"]) delete contents[own];
    } else if (key.startsWith(RSS_FEED_KEY_PREFIX)) {
        delete contents.unreadCount; // counted again on every device
    } else if (key.startsWith(RSS_ARTICLE_KEY_PREFIX)) {
        delete contents.content; // cut short in browser storage
        delete contents.fullContent;
    }
    return canonicalJson(contents);
}

/** Whether the cloud's version of an entry, as just pulled, is the one held here. */
function heldAsPulled(candidate: PushCandidate, pulled: string | undefined): boolean {
    if (pulled === undefined) return false;
    if (pulled === candidate.value) return true;
    try {
        if (candidate.key === "settings") {
            // Merging newer settings keeps the local date: pushing them would
            // put an older date on them, and other devices would ignore them.
            const dateOf = (value: string) => epochOf((JSON.parse(value) as { _settingsUpdatedAt?: string })._settingsUpdatedAt);
            if (dateOf(pulled) > dateOf(candidate.value)) return true;
        }
        return sharedContents(candidate.key, pulled) === sharedContents(candidate.key, candidate.value);
    } catch {
        return false;
    }
}

/**
 * Browser storage keeps only the start of an article's text and drops its full
 * text (`partialize` in the RSS store). Another device replaces its own text
 * with what it receives, so such an article must not be pushed.
 */
function isCutShort(article: RssArticle): boolean {
    if (article.fullContent) return false;
    return article.contentSource === "extracted"
        || ((article.content.length === 503 || article.content.length === 1003) && article.content.endsWith("..."));
}

/**
 * The settings as other devices read them. Their schema requires `deviceSync`
 * and `vault`, which every device keeps to itself: those go out as defaults.
 * Null when nothing was ever changed in this browser.
 */
function settingsForSync(): string | null {
    const { settings, settingsLastModifiedAt } = useSettingsStore.getState();
    if (epochOf(settingsLastModifiedAt) <= 0) return null;
    const { cli: _cli, ...shared } = settings;
    const { deviceSync, vault } = useSettingsStore.getInitialState().settings;
    return JSON.stringify({ ...shared, deviceSync, vault, _settingsUpdatedAt: settingsLastModifiedAt });
}

/**
 * What the cloud does not have yet. Entries held just as they were `pulled`
 * are in the cloud, so their markers are recorded in `markers` instead. Unless
 * `objectsUploaded`, the markers of large entries are dropped: nothing proves
 * those were uploaded.
 */
async function collectChangedEntries(
    markers: Record<string, string>,
    pulled: Record<string, string>,
    objectsUploaded: boolean,
    blobStatuses: Record<string, WebBlobStatus>,
    freeBlobTier: boolean,
): Promise<PushCandidate[]> {
    const lib = useLibraryStore.getState();
    const rss = useRssStore.getState();
    const candidates: PushCandidate[] = [];

    for (const book of lib.books) {
        let val = serializeBookForSync(book);
        const status = blobStatuses[book.id];
        const mustStripBlobHash =
            status === "quota_blocked"
            || status === "skipped_too_large"
            || (freeBlobTier && !book.syncedWithoutFile && status !== "ready");
        if (mustStripBlobHash) {
            try {
                const parsed = JSON.parse(val) as Record<string, unknown>;
                if ("blobHash" in parsed) {
                    delete parsed.blobHash;
                    val = JSON.stringify(parsed);
                }
            } catch {
                // Keep serialized payload if parsing fails.
            }
        }
        const key = `book:${book.id}`;
        const marker = `${toMarkerString(book.metadataUpdatedAt)}|${toMarkerString(book.lastReadAt)}|${val.length}`;
        candidates.push({ key, value: val, marker });

        if (needsCoverEntry(book.coverPath, book.coverUpdatedAt)) {
            const coverVal = await buildCoverEntry(book.id, book);
            if (coverVal) {
                const cMarker = book.coverUpdatedAt ? `${book.coverUpdatedAt}:${book.coverPath ?? ""}` : (book.coverPath ?? "");
                candidates.push({ key: coverEntryKey(book.id), value: coverVal, marker: cMarker });
            }
        }
    }

    for (const anno of lib.annotations) {
        const key = annotationEntryKey(anno);
        const value = JSON.stringify(anno);
        candidates.push({ key, value, marker: toMarkerString(anno.updatedAt) || toMarkerString(anno.createdAt) });
    }

    for (const col of lib.collections) {
        const key = `collection:${col.id}`;
        const value = JSON.stringify(col);
        candidates.push({ key, value, marker: toMarkerString(col.updatedAt) || toMarkerString(col.createdAt) });
    }

    // The same record can be in both stores, with different dates.
    for (const tomb of mergeTombstones(lib.deletionTombstones, rss.deletionTombstones ?? [])) {
        const key = tombstoneEntryKey(tomb);
        const value = JSON.stringify(tomb);
        candidates.push({
            key,
            value,
            marker: toMarkerString(tomb.deletedAt),
            deletion: {
                entityKey: `${tomb.entityType}:${tomb.entityId}`,
                deletedAtMs: epochOf(tomb.deletedAt) || Date.now(),
            },
        });
    }

    const add = (key: string, value: string) => {
        candidates.push({ key, value, marker: fingerprint(sharedContents(key, value)) });
    };
    for (const term of useVocabularyStore.getState().vocabularyTerms) add(VOCAB_KEY_PREFIX + term.id, JSON.stringify(term));
    for (const feed of rss.feeds) add(RSS_FEED_KEY_PREFIX + feed.id, JSON.stringify(feed));
    for (const article of rss.articles) {
        if (!isCutShort(article)) add(RSS_ARTICLE_KEY_PREFIX + article.id, JSON.stringify(article));
    }
    const settings = settingsForSync();
    if (settings) add("settings", settings);
    const stats = JSON.stringify(useSettingsStore.getState().stats);
    if (stats !== JSON.stringify(useSettingsStore.getInitialState().stats)) add("reading_stats", stats);

    return candidates.filter((c) => {
        // An entry without a date is told apart by its contents.
        c.marker ||= fingerprint(c.value);
        if (heldAsPulled(c, pulled[c.key])) {
            markers[c.key] = c.marker;
            return false;
        }
        if (!objectsUploaded && isExternal(c.value)) delete markers[c.key];
        return markers[c.key] !== c.marker;
    });
}

interface BlobPrepareResponse {
    alreadyExists: boolean;
    reservationId?: string | null;
    uploadTarget?: {
        key: string;
        uploadUrl: string;
    } | null;
}

async function uploadMissingWebBookBlobs(
    uid: string,
    keyEpoch: number,
    dekB64: string,
    uploadMarkers: Record<string, string>,
    blobStatuses: Record<string, WebBlobStatus>,
    quotaZero: boolean,
): Promise<void> {
    const books = useLibraryStore.getState().books;
    if (quotaZero) {
        for (const book of books) {
            if (book.syncedWithoutFile) continue;
            blobStatuses[book.id] = "quota_blocked";
        }
        return;
    }

    const candidates = books.filter((book) => {
        if (book.syncedWithoutFile) return false;
        const markerKey = `blob:${book.id}`;
        if (book.blobHash && uploadMarkers[markerKey] === book.blobHash && blobStatuses[book.id] === "ready") {
            return false;
        }
        return true;
    });

    for (let i = 0; i < candidates.length; i++) {
        const book = candidates[i];
        const markerKey = `blob:${book.id}`;
        try {
            const buf = await getBookData(book.id, book.storagePath || book.filePath);
            if (!buf || buf.byteLength === 0) continue;
            if (buf.byteLength > MAX_BLOB_FILE_BYTES) {
                blobStatuses[book.id] = "skipped_too_large";
                continue;
            }

            const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
            const shaHex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
            const blobHmac = wasm_cloud_blinded_blob_hmac(dekB64, digest);

            // Stream-encrypt 2 MiB chunks into a Blob so browser peak memory stays bounded.
            const chunks: ArrayBuffer[] = [];
            let totalEncryptedBytes = 0;
            let chunkIndex = 0n;
            for (let offset = 0; offset < buf.byteLength; offset += BLOB_CHUNK_BYTES) {
                const end = Math.min(offset + BLOB_CHUNK_BYTES, buf.byteLength);
                const isFinal = end >= buf.byteLength;
                const plainSlice = new Uint8Array(buf.slice(offset, end));
                const encryptedChunk = wasm_cloud_encrypt_blob_chunk(
                    dekB64,
                    uid,
                    keyEpoch,
                    blobHmac,
                    chunkIndex,
                    isFinal,
                    plainSlice,
                );
                totalEncryptedBytes += encryptedChunk.byteLength;
                const owned = new Uint8Array(encryptedChunk.byteLength);
                owned.set(encryptedChunk);
                chunks.push(owned.buffer);
                chunkIndex += 1n;
            }
            if (chunks.length === 0 || totalEncryptedBytes > MAX_ENCRYPTED_BLOB_BYTES) {
                blobStatuses[book.id] = "skipped_too_large";
                continue;
            }
            const encryptedBlob = new Blob(chunks);

            const prepRes = await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/sync/blobs/prepare`, {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    keyEpoch,
                    blobHmac,
                    sizeBytes: encryptedBlob.size,
                }),
            });
            if (!prepRes.ok) {
                if (prepRes.status === 413) {
                    for (let j = i; j < candidates.length; j++) {
                        blobStatuses[candidates[j].id] = "quota_blocked";
                    }
                    break;
                }
                continue;
            }
            const prep = (await prepRes.json()) as BlobPrepareResponse;
            if (!prep.alreadyExists && prep.uploadTarget && prep.reservationId) {
                const putRes = await fetch(prep.uploadTarget.uploadUrl, {
                    method: "PUT",
                    body: encryptedBlob,
                });
                if (!putRes.ok) continue;

                const commitRes = await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/sync/blobs/commit`, {
                    method: "POST",
                    credentials: "include",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        reservationId: prep.reservationId,
                        keyEpoch,
                        blobHmac,
                    }),
                });
                if (!commitRes.ok) continue;
            }

            blobStatuses[book.id] = "ready";
            uploadMarkers[markerKey] = shaHex;
            useLibraryStore.getState().updateBook(book.id, {
                blobHash: shaHex,
                fileSize: buf.byteLength,
            });
        } catch {
            // Best-effort per-book blob upload; metadata sync continues.
        }
    }
}

/** Splits entries into deltas that each stay within what one push may hold. */
function splitIntoDeltas(entries: PushCandidate[]): PushCandidate[][] {
    const deltas: PushCandidate[][] = [];
    let current: PushCandidate[] = [];
    let used = { inline: 0, objects: 0, objectBytes: 0, deletions: 0 };
    for (const entry of entries) {
        const size = byteLength(entry.value);
        const external = size > EXTERNAL_OBJECT_THRESHOLD_BYTES;
        const next = {
            inline: used.inline + byteLength(entry.key) + (external ? OBJECT_OVERHEAD_BYTES : size),
            objects: used.objects + (external ? 1 : 0),
            objectBytes: used.objectBytes + (external ? size + OBJECT_OVERHEAD_BYTES : 0),
            deletions: used.deletions + (entry.deletion ? 1 : 0),
        };
        const fits = next.inline <= MAX_DELTA_INLINE_BYTES
            && next.objects <= MAX_PUSH_OBJECTS
            && next.objectBytes <= MAX_PUSH_OBJECT_BYTES
            && next.deletions <= MAX_PUSH_DELETIONS;
        if (fits || current.length === 0) {
            used = next;
        } else {
            deltas.push(current);
            current = [];
            used = {
                inline: next.inline - used.inline,
                objects: next.objects - used.objects,
                objectBytes: next.objectBytes - used.objectBytes,
                deletions: next.deletions - used.deletions,
            };
        }
        current.push(entry);
    }
    if (current.length > 0) deltas.push(current);
    return deltas;
}

/** Uploads entries as one delta. A `conflict` means another device pushed first: pull, then push again. */
async function pushDelta(
    uid: string,
    keyEpoch: number,
    dekB64: string,
    baseSeq: number,
    entries: PushCandidate[],
): Promise<{ seq: number } | { conflict: Error }> {
    const inlineEntries: Record<string, string> = {};
    const externalObjects: Record<string, string> = {};
    const objectSpecs: Array<{ objHmac: string; sizeBytes: number }> = [];
    const extPayloads = new Map<string, Uint8Array>();
    const encoder = new TextEncoder();

    for (const item of entries) {
        const itemBytes = encoder.encode(item.value);
        if (itemBytes.byteLength > EXTERNAL_OBJECT_THRESHOLD_BYTES) {
            const objHmac = wasm_cloud_blinded_object_hmac(dekB64, itemBytes);
            const objCt = wasm_cloud_encrypt_object(
                dekB64,
                uid,
                keyEpoch,
                objHmac,
                itemBytes,
            );
            externalObjects[item.key] = objHmac;
            objectSpecs.push({ objHmac, sizeBytes: objCt.byteLength });
            extPayloads.set(objHmac, objCt);
        } else {
            inlineEntries[item.key] = item.value;
        }
    }

    const deletions = entries.flatMap((item) => item.deletion ?? []);
    const deletedMarkers = deletions.map((d) => ({
        entityHmac: wasm_cloud_blinded_entity_hmac(dekB64, d.entityKey),
        deletedAtMs: d.deletedAtMs,
    }));

    const envPayload: DeltaEnvelopePayload = {
        formatVersion: 1,
        protocol: SYNC_PROTOCOL,
        uid,
        deviceId: WEB_DEVICE_ID,
        keyEpoch,
        sentAtMs: Date.now(),
        entries: inlineEntries,
        externalObjects,
        deletedKeys: deletions.map((d) => d.entityKey),
    };
    const zstdFrame = wasm_cloud_zstd_raw_frame(encoder.encode(JSON.stringify(envPayload)));
    const deltaCt = wasm_cloud_encrypt_delta(
        dekB64,
        uid,
        keyEpoch,
        WEB_DEVICE_ID,
        zstdFrame,
    );

    const prepRes = await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/sync/push/prepare`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            keyEpoch,
            deltaSizeBytes: deltaCt.byteLength,
            objects: objectSpecs,
        }),
    });
    if (!prepRes.ok) {
        throw (await pushFailure(prepRes, uid, "Failed to prepare sync upload")).error;
    }
    const prep = (await prepRes.json()) as PushPrepareResponse;

    const uploads = prep.objectTargets.map((target) => {
        // The key names the object by its HMAC ("…/{objHmac}.enc").
        const ct = [...extPayloads].find(([objHmac]) => target.key.includes(objHmac))?.[1];
        // Committing would record an object nobody uploaded.
        if (!ct) throw new Error("Cloud Sync asked for an object that is not part of this upload");
        return { url: target.uploadUrl, ct };
    });
    for (let i = 0; i < uploads.length; i += OBJECT_UPLOADS_AT_ONCE) {
        await Promise.all(uploads.slice(i, i + OBJECT_UPLOADS_AT_ONCE).map(async ({ url, ct }) => {
            const putObj = await fetch(url, { method: "PUT", body: new Uint8Array(ct) });
            if (!putObj.ok) throw new Error(`Object upload failed (HTTP ${putObj.status})`);
        }));
    }

    const putDelta = await fetch(prep.deltaTarget.uploadUrl, {
        method: "PUT",
        body: new Uint8Array(deltaCt),
    });
    if (!putDelta.ok) throw new Error(`Delta upload failed (HTTP ${putDelta.status})`);

    const commitRes = await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/sync/push/commit`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            reservationId: prep.reservationId,
            keyEpoch,
            baseSeq,
            deletedMarkers,
        }),
    });
    if (!commitRes.ok) {
        const { error, retry } = await pushFailure(commitRes, uid, "Failed to commit sync delta");
        if (retry) return { conflict: error };
        throw error;
    }
    const commit = (await commitRes.json()) as PushCommitResponse;
    return { seq: commit.seq };
}

let inFlightWebSync: Promise<CloudSyncOutcome> | null = null;

export function webCloudSyncNow(): Promise<CloudSyncOutcome> {
    if (inFlightWebSync) return inFlightWebSync;
    inFlightWebSync = runWebCloudSyncNow().finally(() => {
        inFlightWebSync = null;
    });
    return inFlightWebSync;
}

async function runWebCloudSyncNow(): Promise<CloudSyncOutcome> {
    const status = await webFetchAccountStatus();
    if (!status.signedIn || !status.uid) {
        throw new Error("Sign in first via Theorem Cloud.");
    }
    const uid = status.uid;
    const dekSession = getUnlockedDek(uid);
    if (!dekSession) {
        throw new Error("Cloud Sync key is locked; unlock with your passphrase first.");
    }
    const ok = await initTheoremCoreWasm();
    if (!ok) throw new Error("Crypto WASM runtime unavailable");

    const syncState = syncStateForKey(await loadSyncState(uid), dekSession.keyEpoch);
    let lastCloudSeq = syncState.lastCloudSeq;
    let currentEpoch = dekSession.keyEpoch;
    let pulledDeltas = 0;
    let mergedEntries = 0;
    let pushedSeq: number | null = null;
    const nextMarkers = { ...syncState.markers };
    const nextBlobStatuses: Record<string, WebBlobStatus> = { ...(syncState.blobStatuses ?? {}) };
    let objectsUploaded = syncState.objectsUploaded ?? false;
    const freeBlobTier = status.blobQuotaBytes === 0;
    const saveProgress = (lastCloudSyncAt: string | null) => saveSyncState(uid, {
        keyEpoch: currentEpoch,
        lastCloudSeq,
        lastCloudSyncAt,
        markers: nextMarkers,
        blobStatuses: nextBlobStatuses,
        objectsUploaded,
    });
    let pulledEntries: Record<string, string> = {};

    attempts: for (let attempt = 0; attempt <= 2; attempt++) {
        // 1. Paginate unseen encrypted deltas and deduplicated external objects.
        let pullSince = lastCloudSeq;
        let latestServerSeq = lastCloudSeq;
        const mergedBatch: Record<string, string> = {};
        const externalObjects = new Map<string, string[]>();
        const decoder = new TextDecoder();

        while (true) {
            const pullRes = await fetch(
                `${CLOUD_SYNC_API_ORIGIN}/v1/sync/pull?since=${pullSince}&limit=100`,
                { credentials: "include" },
            );
            if (!pullRes.ok) {
                throw httpError(pullRes.status, await parseApiError(pullRes, "Failed to pull cloud updates"));
            }
            const pull = (await pullRes.json()) as PullResponse;
            if (pull.keyEpoch && pull.keyEpoch !== currentEpoch) {
                throw keyChanged(uid);
            }
            currentEpoch = pull.keyEpoch || currentEpoch;
            latestServerSeq = pull.latestSeq;

            const collectEnvelope = (envelope: DeltaEnvelopePayload) => {
                for (const [k, v] of Object.entries(envelope.entries ?? {})) {
                    externalObjects.delete(k);
                    mergedBatch[k] = v;
                }
                for (const entityKey of envelope.deletedKeys ?? []) {
                    const sep = entityKey.indexOf(":");
                    if (sep > 0) {
                        const tombKey = `tomb:${entityKey}`;
                        if (!mergedBatch[tombKey]) {
                            mergedBatch[tombKey] = JSON.stringify({
                                entityType: entityKey.slice(0, sep),
                                entityId: entityKey.slice(sep + 1),
                                deletedAt: new Date(Math.min(envelope.sentAtMs || Date.now(), Date.now())).toISOString(),
                            });
                        }
                    }
                }
                for (const [entryKey, objHmac] of Object.entries(envelope.externalObjects ?? {})) {
                    const list = externalObjects.get(entryKey);
                    if (list) {
                        list.push(objHmac);
                    } else {
                        externalObjects.set(entryKey, [objHmac]);
                    }
                }
            };

            const cpSeq = pull.activeCheckpointSeq ?? 0;
            if (pull.checkpointDownloadUrl && (cpSeq > pullSince || cpSeq === 0)) {
                const cpRes = await fetch(pull.checkpointDownloadUrl);
                if (!cpRes.ok) {
                    throw new Error(`Download checkpoint failed (HTTP ${cpRes.status})`);
                }
                const cpCt = new Uint8Array(await cpRes.arrayBuffer());
                const cpCompressed = wasm_cloud_decrypt_checkpoint(
                    dekSession.dekB64,
                    uid,
                    currentEpoch,
                    cpCt,
                );
                const cpPlain = decompressZstd(cpCompressed);
                const cpEnvelope = JSON.parse(decoder.decode(cpPlain)) as DeltaEnvelopePayload;
                if (cpEnvelope.uid !== uid || cpEnvelope.keyEpoch !== currentEpoch) {
                    throw new CloudSyncError({
                        kind: "crypto",
                        message: "Cloud checkpoint does not belong to this account or key epoch",
                    });
                }
                collectEnvelope(cpEnvelope);
                if (cpSeq > pullSince) {
                    pullSince = cpSeq;
                }
                pulledDeltas += 1;
            }

            for (const delta of pull.deltas) {
                const dlRes = await fetch(delta.downloadUrl);
                if (!dlRes.ok) {
                    throw new Error(`Download delta seq ${delta.seq} failed (HTTP ${dlRes.status})`);
                }
                const ct = new Uint8Array(await dlRes.arrayBuffer());
                let compressed: Uint8Array;
                try {
                    compressed = wasm_cloud_decrypt_delta(
                        dekSession.dekB64,
                        uid,
                        currentEpoch,
                        delta.deviceId,
                        ct,
                    );
                } catch (err) {
                    if (delta.deviceId === "web") {
                        compressed = wasm_cloud_decrypt_delta(
                            dekSession.dekB64,
                            uid,
                            currentEpoch,
                            "portal",
                            ct,
                        );
                    } else {
                        throw err;
                    }
                }
                const plainBytes = decompressZstd(compressed);
                const envelope = JSON.parse(decoder.decode(plainBytes)) as DeltaEnvelopePayload;
                collectEnvelope(envelope);
                pulledDeltas += 1;
            }

            const pageMax = pull.deltas.length > 0 ? pull.deltas[pull.deltas.length - 1].seq : pull.latestSeq;
            if (pull.deltas.length === 0 || pageMax <= pullSince || pageMax >= pull.latestSeq) {
                break;
            }
            pullSince = pageMax;
        }

        // Resolve external objects once per unique latest object HMAC (falling back to older HMACs if gone).
        while (externalObjects.size > 0) {
            const keysOfHmac = new Map<string, string[]>();
            for (const [entryKey, list] of externalObjects.entries()) {
                const nextHmac = list.pop();
                if (!nextHmac) {
                    externalObjects.delete(entryKey);
                    continue;
                }
                const group = keysOfHmac.get(nextHmac);
                if (group) group.push(entryKey);
                else keysOfHmac.set(nextHmac, [entryKey]);
            }
            const uniqueItems = [...keysOfHmac.entries()];
            for (let i = 0; i < uniqueItems.length; i += OBJECT_UPLOADS_AT_ONCE) {
                const chunk = uniqueItems.slice(i, i + OBJECT_UPLOADS_AT_ONCE);
                await Promise.all(chunk.map(async ([objHmac, keys]) => {
                    const objCt = await downloadObject(objHmac);
                    if (!objCt) return;
                    try {
                        const decoded = decoder.decode(wasm_cloud_decrypt_object(
                            dekSession.dekB64,
                            uid,
                            currentEpoch,
                            objHmac,
                            objCt,
                        ));
                        for (const entryKey of keys) {
                            externalObjects.delete(entryKey);
                            mergedBatch[entryKey] = decoded;
                        }
                    } catch {
                        console.warn(`[cloud-sync] ${keys.join(", ")} cannot be decrypted`);
                    }
                }));
            }
        }

        const batchCount = Object.keys(mergedBatch).length;
        if (batchCount > 0) {
            mergedEntries += batchCount;
            await mergeIncomingData(mergedBatch);
            await flushAllPersistence().catch(() => undefined);
            pulledEntries = { ...pulledEntries, ...mergedBatch };
        }
        lastCloudSeq = latestServerSeq;
        await saveProgress(syncState.lastCloudSyncAt);

        // 2. Upload any local web book files missing from R2 (or record explicit quota status),
        // then push changed metadata/annotations.
        if (attempt === 0) {
            await uploadMissingWebBookBlobs(
                uid,
                currentEpoch,
                dekSession.dekB64,
                nextMarkers,
                nextBlobStatuses,
                freeBlobTier,
            );
        }

        const changed = await collectChangedEntries(
            nextMarkers,
            pulledEntries,
            objectsUploaded,
            nextBlobStatuses,
            freeBlobTier,
        );
        // Save markers recorded for pulled entries and clear the legacy-object
        // migration flag even if the subsequent push fails transiently.
        objectsUploaded = true;
        await saveProgress(syncState.lastCloudSyncAt);
        for (const delta of splitIntoDeltas(changed)) {
            const push = await pushDelta(uid, currentEpoch, dekSession.dekB64, lastCloudSeq, delta);
            if ("conflict" in push) {
                if (attempt < 2) continue attempts;
                throw push.conflict;
            }
            lastCloudSeq = push.seq;
            pushedSeq = push.seq;
            // Only a committed push proves these entries reached the cloud; a
            // failed or retried commit must find them still changed.
            for (const item of delta) nextMarkers[item.key] = item.marker;
            await saveProgress(syncState.lastCloudSyncAt);
        }
        break;
    }

    await saveProgress(new Date().toISOString());

    return {
        pulledDeltas,
        mergedEntries,
        pushedSeq,
        lastCloudSeq,
    };
}

/**
 * Downloads and decrypts a synced personal book blob into browser OPFS/IndexedDB
 * when opened in `read.fundaments.work`.
 */
export async function webDownloadBookOnDemand(bookId: string): Promise<boolean> {
    const book = useLibraryStore.getState().getBook(bookId);
    if (!book?.blobHash) return false;

    const status = await webFetchAccountStatus();
    if (!status.signedIn || !status.uid) return false;

    const dekSession = getUnlockedDek(status.uid);
    if (!dekSession) {
        throw new Error("Unlock your Cloud Sync key in Settings -> Devices to open this book.");
    }
    const ok = await initTheoremCoreWasm();
    if (!ok) throw new Error("Crypto WASM runtime unavailable");

    let blobHmac = book.blobHash;
    if (/^[0-9a-fA-F]{64}$/.test(book.blobHash)) {
        const shaBytes = new Uint8Array(32);
        for (let i = 0; i < 32; i++) {
            shaBytes[i] = parseInt(book.blobHash.slice(i * 2, i * 2 + 2), 16);
        }
        blobHmac = wasm_cloud_blinded_blob_hmac(dekSession.dekB64, shaBytes);
    }

    const dlMetaRes = await fetch(
        `${CLOUD_SYNC_API_ORIGIN}/v1/sync/blobs/${encodeURIComponent(blobHmac)}`,
        { credentials: "include" },
    );
    if (!dlMetaRes.ok) return false;
    const dlMeta = (await dlMetaRes.json()) as { downloadUrl: string };

    const blobRes = await fetch(dlMeta.downloadUrl);
    if (!blobRes.ok) return false;
    const encrypted = new Uint8Array(await blobRes.arrayBuffer());

    const epoch = status.keyEpoch || dekSession.keyEpoch || 1;
    const plaintext = wasm_cloud_decrypt_blob(
        dekSession.dekB64,
        status.uid,
        epoch,
        blobHmac,
        encrypted,
    );
    const buffer = plaintext.slice().buffer;
    const storagePath = await saveBookData(book.id, buffer);
    useLibraryStore.getState().updateBook(book.id, {
        syncedWithoutFile: false,
        storagePath,
        filePath: storagePath,
    });
    return true;
}
