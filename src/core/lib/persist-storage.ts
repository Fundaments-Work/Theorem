import type { StateStorage } from 'zustand/middleware';
import { createStore, del as idbDel, get as idbGet, set as idbSet, type UseStore } from 'idb-keyval';
import { isTauri } from './env';
import { sqliteDeleteKv, sqliteGetKv, sqliteSetKv } from './sqlite-storage';
import { errorKind } from './error-kind';

const SQLITE_PERSIST_KEY_PREFIX = 'zustand:';
// Desktop/mobile only: values that could not reach SQLite before the page went
// away (unload, failed write). Kept apart from the plain key, which is the
// pre-SQLite legacy storage, so a years-old legacy copy can never shadow SQLite.
// Every successful SQLite write of a key removes its snapshot, so a snapshot
// that survives to the next launch is always newer than the SQLite row.
const UNLOAD_SNAPSHOT_PREFIX = 'theorem-unload:';
const PERSIST_WRITE_DEBOUNCE_MS = 350;

const inMemoryPersistCache = new Map<string, string | null>();
// Set while the database is being replaced (restore) or is damaged: nothing
// held in memory may be written over the incoming or broken database.
let persistenceSuspended = false;

/**
 * Stop every store write from reaching durable storage until
 * `resumePersistence()`. Pending writes are dropped, not flushed.
 */
export function suspendPersistence(): void {
    persistenceSuspended = true;
}

export function resumePersistence(): void {
    persistenceSuspended = false;
}

export function isPersistenceSuspended(): boolean {
    return persistenceSuspended;
}

/** Drop the unload snapshots kept in localStorage (they would be replayed into SQLite on the next start). */
export function clearUnloadSnapshots(): void {
    if (typeof localStorage === 'undefined') return;
    try {
        const keys: string[] = [];
        for (let index = 0; index < localStorage.length; index += 1) {
            const key = localStorage.key(index);
            if (key?.startsWith(UNLOAD_SNAPSHOT_PREFIX)) keys.push(key);
        }
        for (const key of keys) localStorage.removeItem(key);
    } catch {
        // Storage disabled: nothing to clear.
    }
}
const pendingPersistWrites = new Map<string, string>();
const pendingPersistTimers = new Map<string, ReturnType<typeof setTimeout>>();
let flushHandlersInstalled = false;
const PERSIST_CACHE_MAX_ENTRY_CHARS = 500_000;

function setPersistCacheEntry(name: string, value: string | null): void {
    if (value && value.length > PERSIST_CACHE_MAX_ENTRY_CHARS) return;
    inMemoryPersistCache.set(name, value);
}

function asSqlitePersistKey(name: string): string {
    return `${SQLITE_PERSIST_KEY_PREFIX}${name}`;
}

// ─── Web build: IndexedDB ───────────────────────────────────────────────
// The browser build keeps its stores in IndexedDB. localStorage (the old
// home) has a ~5 MB quota that a dozen books' metadata and covers exceed,
// and the write then failed without a trace. Values still found in
// localStorage are moved over on first read.
const WEB_PERSIST_DB = 'theorem-persist';
const WEB_PERSIST_STORE = 'kv';
const WEB_PERSIST_CHANNEL = 'theorem-persist-sync';
const TAB_ID = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random()}`;
let webStore: UseStore | null = null;
let broadcastChannel: BroadcastChannel | null = null;
const crossTabListeners = new Set<(key: string) => void>();

export function onCrossTabPersistUpdate(listener: (key: string) => void): () => void {
    crossTabListeners.add(listener);
    ensureBroadcastChannel();
    return () => {
        crossTabListeners.delete(listener);
    };
}

function ensureBroadcastChannel(): BroadcastChannel | null {
    if (isTauri() || typeof BroadcastChannel === 'undefined') return null;
    if (!broadcastChannel) {
        broadcastChannel = new BroadcastChannel(WEB_PERSIST_CHANNEL);
        broadcastChannel.onmessage = (event: MessageEvent<{ tabId?: string; key?: string }>) => {
            const data = event.data;
            if (!data || data.tabId === TAB_ID || typeof data.key !== 'string') return;
            inMemoryPersistCache.delete(data.key);
            for (const listener of [...crossTabListeners]) {
                try {
                    listener(data.key);
                } catch {
                    // Isolate broken subscriber.
                }
            }
        };
    }
    return broadcastChannel;
}

function notifyCrossTabPersistWrite(key: string): void {
    try {
        ensureBroadcastChannel()?.postMessage({ tabId: TAB_ID, key });
    } catch {
        // Ignore closed/unsupported channel errors.
    }
}

async function withWebPersistLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
        return navigator.locks.request(`theorem-persist:${key}`, task);
    }
    return task();
}

function hasIndexedDb(): boolean {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function webPersistStore(): UseStore {
    if (!webStore) webStore = createStore(WEB_PERSIST_DB, WEB_PERSIST_STORE);
    return webStore;
}

/** Whether the web build stores in IndexedDB (false on Tauri and in browsers without it). */
function usesIndexedDb(): boolean {
    return !isTauri() && hasIndexedDb();
}

type PersistWriteFailureListener = (name: string, error: unknown) => void;
const persistWriteFailureListeners = new Set<PersistWriteFailureListener>();
// Keys whose last write failed: a burst of failing writes is reported once,
// and again only after a write of that key has succeeded in between.
const failingPersistKeys = new Set<string>();

/**
 * Be told when a store could not be saved (storage full, private mode, broken
 * database). The app turns this into a toast; the error is logged regardless.
 */
export function onPersistWriteFailure(listener: PersistWriteFailureListener): () => void {
    persistWriteFailureListeners.add(listener);
    return () => {
        persistWriteFailureListeners.delete(listener);
    };
}

function reportPersistWriteFailure(name: string, error: unknown): void {
    if (failingPersistKeys.has(name)) return;
    failingPersistKeys.add(name);
    console.error(`[persist] could not save "${name}"`, error);
    for (const listener of [...persistWriteFailureListeners]) {
        try {
            listener(name, error);
        } catch {
            // A broken listener must not hide the failure from the others.
        }
    }
}

function markPersistWriteOk(name: string): void {
    failingPersistKeys.delete(name);
}

function getLocalItem(name: string): string | null {
    if (typeof localStorage === 'undefined') {
        return null;
    }
    return localStorage.getItem(name);
}

function setLocalItem(name: string, value: string): void {
    if (typeof localStorage === 'undefined') {
        return;
    }
    localStorage.setItem(name, value);
}

function removeLocalItem(name: string): void {
    if (typeof localStorage === 'undefined') {
        return;
    }
    localStorage.removeItem(name);
}

function asUnloadSnapshotKey(name: string): string {
    return `${UNLOAD_SNAPSHOT_PREFIX}${name}`;
}

/** Last-chance synchronous save when SQLite is unreachable (unload, failed IPC). */
function writeFallbackItem(name: string, value: string): boolean {
    if (persistenceSuspended) return true;
    try {
        setLocalItem(isTauri() || hasIndexedDb() ? asUnloadSnapshotKey(name) : name, value);
        return true;
    } catch {
        // Quota exceeded or storage disabled: nothing left to try.
        return false;
    }
}

const prePersistFlushHooks = new Set<() => void>();

/**
 * Register a synchronous callback that commits component-held state (debounced
 * reading progress, accumulated reading time) into the stores. Hooks run before
 * every forced flush (hide, quit, window close, unload) so that state is
 * captured in the same flush instead of being lost with the process.
 */
export function registerPrePersistFlush(hook: () => void): () => void {
    prePersistFlushHooks.add(hook);
    return () => {
        prePersistFlushHooks.delete(hook);
    };
}

function runPrePersistFlushHooks(): void {
    for (const hook of [...prePersistFlushHooks]) {
        try {
            hook();
        } catch {
            // One failing hook must not block the others or the flush.
        }
    }
}

function clearPendingPersistWrite(name: string): void {
    const timer = pendingPersistTimers.get(name);
    if (timer) {
        clearTimeout(timer);
        pendingPersistTimers.delete(name);
    }
    pendingPersistWrites.delete(name);
}

async function flushPersistWrite(name: string): Promise<void> {
    const pendingValue = pendingPersistWrites.get(name);
    if (pendingValue == null) {
        return;
    }

    clearPendingPersistWrite(name);
    if (persistenceSuspended) return;

    if (!isTauri()) {
        if (!hasIndexedDb()) {
            try {
                setLocalItem(name, pendingValue);
                markPersistWriteOk(name);
            } catch (error) {
                reportPersistWriteFailure(name, error);
            }
            return;
        }
        try {
            await withWebPersistLock(name, async () => {
                await idbSet(name, pendingValue, webPersistStore());
            });
            markPersistWriteOk(name);
            removeLocalItem(name);
            removeLocalItem(asUnloadSnapshotKey(name));
            notifyCrossTabPersistWrite(name);
        } catch (error) {
            // Keep a copy in localStorage if it fits; the user hears either way,
            // because a value that only fits there is one step from being lost.
            writeFallbackItem(name, pendingValue);
            reportPersistWriteFailure(name, error);
        }
        return;
    }

    const sqliteKey = asSqlitePersistKey(name);

    try {
        await sqliteSetKv(sqliteKey, pendingValue);
        markPersistWriteOk(name);
        removeLocalItem(name);
        removeLocalItem(asUnloadSnapshotKey(name));
    } catch (error) {
        writeFallbackItem(name, pendingValue);
        // A locked or damaged database is worth telling the user about (the
        // toast says what to do); other failures stay quiet behind the
        // localStorage fallback, as before.
        const kind = errorKind(error);
        if (kind === "busy" || kind === "corrupt") {
            reportPersistWriteFailure(name, error);
        }
    }
}

async function flushAllPersistWrites(): Promise<void> {
    const names = [...pendingPersistWrites.keys()];
    if (names.length === 0) {
        return;
    }
    await Promise.allSettled(names.map((name) => flushPersistWrite(name)));
}

function schedulePersistWrite(name: string, value: string): void {
    if (persistenceSuspended) return;
    pendingPersistWrites.set(name, value);

    const existingTimer = pendingPersistTimers.get(name);
    if (existingTimer) {
        clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
        pendingPersistTimers.delete(name);
        void flushPersistWrite(name);
    }, PERSIST_WRITE_DEBOUNCE_MS);
    pendingPersistTimers.set(name, timer);
}

function installFlushHandlers(): void {
    if (flushHandlersInstalled || typeof window === 'undefined') {
        return;
    }

    // Hidden is the last reliable signal before Android may kill the process,
    // so push everything to SQLite now instead of re-entering the debounce.
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            void flushAllPersistence();
        }
    });

    window.addEventListener('beforeunload', () => {
        runPrePersistFlushHooks();
        for (const [name, value] of pendingPersistWrites.entries()) {
            writeFallbackItem(name, value);
        }
        flushDeferredPersistWrites(true);
    });

    flushHandlersInstalled = true;
}

async function readWebItem(name: string): Promise<string | null> {
    const store = webPersistStore();
    const snapshotKey = asUnloadSnapshotKey(name);
    const snapshotValue = getLocalItem(snapshotKey);
    if (snapshotValue != null) {
        setPersistCacheEntry(name, snapshotValue);
        try {
            await idbSet(name, snapshotValue, store);
            removeLocalItem(snapshotKey);
            removeLocalItem(name);
        } catch {
            // Keep the snapshot; the next successful write supersedes it.
        }
        return snapshotValue;
    }

    try {
        const stored = await idbGet<string>(name, store);
        if (stored != null) {
            setPersistCacheEntry(name, stored);
            return stored;
        }
    } catch {
        const fallbackValue = getLocalItem(name);
        setPersistCacheEntry(name, fallbackValue);
        return fallbackValue;
    }

    // One-time move from the pre-IndexedDB localStorage copy.
    const legacyValue = getLocalItem(name);
    setPersistCacheEntry(name, legacyValue);
    if (legacyValue != null) {
        try {
            await idbSet(name, legacyValue, store);
            removeLocalItem(name);
        } catch {
            // Leave it in localStorage; the next read tries again.
        }
    }
    return legacyValue;
}

export const theoremPersistStorage: StateStorage = {
    async getItem(name) {
        installFlushHandlers();

        const pendingValue = pendingPersistWrites.get(name);
        if (pendingValue != null) {
            return pendingValue;
        }

        if (inMemoryPersistCache.has(name)) {
            return inMemoryPersistCache.get(name) ?? null;
        }

        if (usesIndexedDb()) {
            return readWebItem(name);
        }

        if (!isTauri()) {
            const localValue = getLocalItem(name);
            setPersistCacheEntry(name, localValue);
            return localValue;
        }

        const sqliteKey = asSqlitePersistKey(name);

        const snapshotKey = asUnloadSnapshotKey(name);
        const snapshotValue = getLocalItem(snapshotKey);
        if (snapshotValue != null) {
            setPersistCacheEntry(name, snapshotValue);
            try {
                await sqliteSetKv(sqliteKey, snapshotValue);
                removeLocalItem(snapshotKey);
            } catch {
                // Keep the snapshot; the next successful write supersedes it.
            }
            return snapshotValue;
        }

        try {
            const sqliteValue = await sqliteGetKv(sqliteKey);
            if (sqliteValue != null) {
                setPersistCacheEntry(name, sqliteValue);
                return sqliteValue;
            }

            const legacyValue = getLocalItem(name);
            if (legacyValue != null) {
                setPersistCacheEntry(name, legacyValue);
                await sqliteSetKv(sqliteKey, legacyValue);
                return legacyValue;
            }

            setPersistCacheEntry(name, null);
            return null;
        } catch (error) {
            const fallbackValue = getLocalItem(name);
            setPersistCacheEntry(name, fallbackValue);
            return fallbackValue;
        }
    },

    async setItem(name, value) {
        installFlushHandlers();
        setPersistCacheEntry(name, value);
        schedulePersistWrite(name, value);
    },

    async removeItem(name) {
        installFlushHandlers();
        clearPendingPersistWrite(name);
        inMemoryPersistCache.delete(name);
        if (persistenceSuspended) return;

        if (usesIndexedDb()) {
            try {
                await idbDel(name, webPersistStore());
            } catch {
                // Nothing stored or database unavailable.
            }
            removeLocalItem(name);
            removeLocalItem(asUnloadSnapshotKey(name));
            return;
        }

        if (!isTauri()) {
            removeLocalItem(name);
            return;
        }

        const sqliteKey = asSqlitePersistKey(name);

        try {
            await sqliteDeleteKv(sqliteKey);
        } catch (error) {
        }

        removeLocalItem(name);
        removeLocalItem(asUnloadSnapshotKey(name));
    },
};

// ─── Deferred JSON adapter ──────────────────────────────────────────────
// zustand v5 persist runs partialize + JSON.stringify synchronously inside
// every set() — the 350ms debounce in theoremPersistStorage only defers the
// storage write, not the main-thread serialization. This adapter receives
// the partialized { state, version } object, coalesces bursts on a trailing
// timer, and moves JSON.stringify into an idle callback, so a set() costs
// O(slices) identity checks (+ O(n) light allocs only when a persisted
// slice actually changed) instead of O(n) string building every time.
// Crash-consistency is preserved: pending values flush on tab hide and
// synchronously on page unload, mirroring the string-storage behavior.

interface DeferredPersistValue {
    state: unknown;
    version?: number;
}

const pendingDeferredWrites = new Map<string, DeferredPersistValue>();
const pendingDeferredTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleIdleFlush(task: () => void): void {
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => task(), { timeout: 1000 });
    } else {
        setTimeout(task, 0);
    }
}

async function flushDeferredWrite(name: string): Promise<void> {
    const pending = pendingDeferredWrites.get(name);
    if (pending == null) {
        return;
    }
    pendingDeferredWrites.delete(name);
    const timer = pendingDeferredTimers.get(name);
    if (timer) {
        clearTimeout(timer);
        pendingDeferredTimers.delete(name);
    }
    if (persistenceSuspended) return;
    try {
        const json = JSON.stringify(pending);
        await theoremPersistStorage.setItem(name, json);
    } catch {
        // Best-effort background persistence; next flush retries.
    }
}

function flushDeferredWriteSync(name: string): void {
    const pending = pendingDeferredWrites.get(name);
    if (pending == null) {
        return;
    }
    pendingDeferredWrites.delete(name);
    const timer = pendingDeferredTimers.get(name);
    if (timer) {
        clearTimeout(timer);
        pendingDeferredTimers.delete(name);
    }
    let json: string;
    try {
        json = JSON.stringify(pending);
    } catch {
        return;
    }
    writeFallbackItem(name, json);
}

export function flushDeferredPersistWrites(sync: true): void;
export function flushDeferredPersistWrites(sync: false): Promise<void>;
export function flushDeferredPersistWrites(sync: boolean): void | Promise<void> {
    const names = [...pendingDeferredWrites.keys()];
    if (sync) {
        for (const name of names) flushDeferredWriteSync(name);
        return;
    }
    return Promise.allSettled(names.map((name) => flushDeferredWrite(name))).then(() => undefined);
}

/**
 * Push every pending store write all the way to durable storage (SQLite on
 * Tauri) and resolve once done. Deferred values are serialized first; that
 * lands them in the debounced string queue, which is then flushed without
 * waiting for its timer. Call before quitting, closing a window, or when the
 * page is hidden.
 */
export async function flushAllPersistence(): Promise<void> {
    runPrePersistFlushHooks();
    await flushDeferredPersistWrites(false);
    await flushAllPersistWrites();
}

function scheduleDeferredWrite(name: string, value: DeferredPersistValue): void {
    if (persistenceSuspended) return;
    const existing = pendingDeferredWrites.get(name);
    if (existing && existing.state === value.state && existing.version === value.version) {
        return;
    }
    pendingDeferredWrites.set(name, value);

    if (pendingDeferredTimers.has(name)) {
        return;
    }
    const timer = setTimeout(() => {
        pendingDeferredTimers.delete(name);
        scheduleIdleFlush(() => {
            void flushDeferredWrite(name);
        });
    }, PERSIST_WRITE_DEBOUNCE_MS);
    pendingDeferredTimers.set(name, timer);
}

export const deferredJsonStorage = {
    async getItem(name: string): Promise<DeferredPersistValue | null> {
        const pending = pendingDeferredWrites.get(name);
        if (pending != null) {
            return pending;
        }
        const raw = await theoremPersistStorage.getItem(name);
        if (raw == null) return null;
        try {
            return JSON.parse(raw) as DeferredPersistValue;
        } catch {
            return null;
        }
    },
    setItem(name: string, value: DeferredPersistValue): Promise<void> {
        installFlushHandlers();
        scheduleDeferredWrite(name, value);
        return Promise.resolve();
    },
    async removeItem(name: string): Promise<void> {
        pendingDeferredWrites.delete(name);
        const timer = pendingDeferredTimers.get(name);
        if (timer) {
            clearTimeout(timer);
            pendingDeferredTimers.delete(name);
        }
        await theoremPersistStorage.removeItem(name);
    },
};

// Memoized partialize: rebuild the persisted shape only when one of the
// selected slices changed identity. Unrelated sets hit the O(slices) fast
// path and reuse the previous result object, which also lets the deferred
// adapter skip rescheduling via the state-identity check above.
export function memoizePartialize<S, P>(
    selectSlices: (state: S) => unknown[],
    build: (state: S) => P,
): (state: S) => P {
    let lastSlices: unknown[] | null = null;
    let lastResult: P | null = null;
    return (state: S): P => {
        const slices = selectSlices(state);
        if (
            lastSlices !== null
            && lastResult !== null
            && slices.length === lastSlices.length
            && slices.every((slice, index) => slice === lastSlices![index])
        ) {
            return lastResult;
        }
        lastSlices = slices;
        lastResult = build(state);
        return lastResult;
    };
}
