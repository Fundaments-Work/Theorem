import { isTauri } from "../lib/env";
import { browserCatalogUrl, browserOpdsProxyUrl } from "../lib/catalog-fetch-url";
import { isSafeWebUrl } from "../lib/url-safety";
import { initTheoremCoreWasm, wasmOpdsExpandSearch, wasmOpdsParse } from "../lib/theorem-core";
import { importBooksFromFilesIncremental, importBooksIncremental } from "../lib/import";
import { useLibraryStore } from "../store";
import type {
    AudioChapter,
    AudioTrackPart,
    Book,
    BookAudioTrack,
    BookAudioTrackFormat,
    CatalogSearchMedia,
    OpdsAcquisition,
    OpdsCatalog,
    OpdsCredentials,
    OpdsEntry,
    OpdsErrorKind,
    OpdsFeed,
    OpdsLoaded,
    OpdsOutcome,
    OpdsSearchRef,
    OpdsDownloadedFile,
} from "../types";
import { applyCatalogQuirks, mergeEditions } from "./opds-quirks";

/**
 * The app's own catalog: Fundaments' OPDS server. Its shelves, spotlight and search are curated
 * on the server (the private `fundaments-catalog` repo), so they change without an app release.
 */
export const FUNDAMENTS_CATALOG_ID = "fundaments-library";

export const DEFAULT_OPDS_PRESETS: OpdsCatalog[] = [
    {
        id: FUNDAMENTS_CATALOG_ID,
        title: "Fundaments Library",
        // The home file itself, not /opds: that address is a redirect, and a browser following a
        // cross-origin redirect needs CORS on the redirect too, which static redirects lack.
        url: "https://catalog.fundaments.work/opds/index.json",
        isPreset: true,
        description: "Free classics and restored editions, chosen with care.",
    },
];

// ── errors ───────────────────────────────────────────────────────────────────

export class OpdsError extends Error {
    readonly kind: OpdsErrorKind;
    readonly status?: number;
    readonly realm?: string;
    readonly retryAfter?: number;
    /** Clean target URL when the server requires interactive browser completion. */
    readonly url?: string;
    /** The server's OPDS Authentication Document, when it sent one with a 401. */
    readonly hint?: OpdsOutcome;

    constructor(
        kind: OpdsErrorKind,
        message: string,
        extra: { status?: number; realm?: string; retryAfter?: number; url?: string; hint?: OpdsOutcome } = {},
    ) {
        super(message);
        this.name = "OpdsError";
        this.kind = kind;
        Object.assign(this, extra);
    }
}

const ERROR_MESSAGES: Record<OpdsErrorKind, string> = {
    invalidUrl: "That does not look like a catalog address.",
    network: "Could not reach the catalog. Check the address and your connection.",
    timeout: "The catalog took too long to respond.",
    notFound: "The catalog address was not found (404).",
    forbidden: "The catalog refused access (403).",
    rateLimited: "The catalog is limiting requests. Try again in a moment.",
    http: "The catalog answered with HTTP error.",
    authRequired: "This catalog requires a sign-in.",
    tooLarge: "The catalog's response is larger than Theorem will accept.",
    unsupported: "This address is not an OPDS catalog.",
    interactiveRequired: "The server returned a web page instead of a book. Open it in your browser to continue.",
    io: "Could not save the download.",
    cors: "This catalog does not allow web browsers to read it. Use the Theorem desktop or mobile app.",
};

/** Native errors arrive as the serialised Rust enum: `{ kind: "authRequired", realm, ... }`. */
function fromNative(raw: unknown): OpdsError {
    if (raw instanceof OpdsError) return raw;
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const kind = (typeof o.kind === "string" ? o.kind : "network") as OpdsErrorKind;
    const message =
        typeof o.message === "string" && o.message
            ? o.message
            : kind === "http" && typeof o.status === "number"
              ? `The catalog answered with HTTP ${o.status}.`
              : ERROR_MESSAGES[kind] ?? (typeof raw === "string" ? raw : ERROR_MESSAGES.network);
    return new OpdsError(kind, message, {
        status: typeof o.status === "number" ? o.status : undefined,
        realm: typeof o.realm === "string" ? o.realm : undefined,
        retryAfter: typeof o.retryAfter === "number" ? o.retryAfter : undefined,
        url: typeof o.url === "string" ? o.url : undefined,
        hint: (o.hint as OpdsOutcome | null | undefined) ?? undefined,
    });
}

export function describeOpdsError(error: unknown): string {
    if (error instanceof OpdsError) return error.message;
    if (error instanceof Error) return error.message;
    return ERROR_MESSAGES.network;
}

// ── fetching ─────────────────────────────────────────────────────────────────

// Keep under 128 bytes so `Accept` remains CORS-safelisted and skips preflight OPTIONS on static OPDS feeds.
const ACCEPT =
    "application/opds+json,application/atom+xml,application/xml;q=0.9,text/html;q=0.5,*/*;q=0.1";
const MAX_HOPS = 3;

function basicAuth(auth?: OpdsCredentials): Record<string, string> {
    if (!auth) return {};
    // btoa only takes Latin-1; encode the credentials as UTF-8 first.
    const bytes = new TextEncoder().encode(`${auth.username}:${auth.password}`);
    let bin = "";
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    return { Authorization: `Basic ${btoa(bin)}` };
}

function statusError(status: number, headers: Headers): OpdsError {
    if (status === 401) {
        const www = headers.get("www-authenticate") ?? "";
        const realm = /realm="?([^",]+)"?/i.exec(www)?.[1];
        return new OpdsError("authRequired", ERROR_MESSAGES.authRequired, { status, realm });
    }
    if (status === 403) return new OpdsError("forbidden", ERROR_MESSAGES.forbidden, { status });
    if (status === 404 || status === 410) return new OpdsError("notFound", ERROR_MESSAGES.notFound, { status });
    if (status === 429) {
        const retry = Number(headers.get("retry-after"));
        return new OpdsError("rateLimited", ERROR_MESSAGES.rateLimited, { status, retryAfter: Number.isFinite(retry) ? retry : undefined });
    }
    return new OpdsError("http", `The catalog answered with HTTP ${status}.`, { status });
}

function effectivePort(url: URL): string {
    if (url.port) return url.port;
    return url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "";
}

/** Origin of a search template/description URL (ignore RFC 6570 `{...}` expressions). */
function searchOrigin(url: string): string {
    try {
        return new URL(url.replace(/\{[^}]*\}/g, "")).origin;
    } catch {
        return url;
    }
}

function sameOrigin(originUrl: string | undefined, targetUrl: string): boolean {
    if (!originUrl) return false;
    try {
        const origin = new URL(originUrl);
        const target = new URL(targetUrl);
        return (
            origin.protocol === target.protocol
            && origin.hostname.toLowerCase() === target.hostname.toLowerCase()
            && effectivePort(origin) === effectivePort(target)
        );
    } catch {
        return false;
    }
}

async function browserFetchWithCorsFallback(
    url: string,
    init: RequestInit,
): Promise<{ response: Response; resolvedUrl: string }> {
    const firstUrl = browserCatalogUrl(url);
    try {
        const response = await fetch(firstUrl, init);
        const resolvedUrl =
            response.url && !response.url.includes("/api/gutenberg") ? response.url : url;
        return { response, resolvedUrl };
    } catch {
        const proxyUrl = firstUrl === url ? browserOpdsProxyUrl(url) : null;
        if (!proxyUrl) {
            throw new OpdsError("cors", ERROR_MESSAGES.cors);
        }
        let proxied: Response;
        try {
            proxied = await fetch(proxyUrl, init);
        } catch {
            throw new OpdsError("cors", ERROR_MESSAGES.cors);
        }
        const ct = (proxied.headers.get("content-type") ?? "").toLowerCase();
        if (proxied.status === 404 && ct.includes("text/html")) {
            throw new OpdsError("cors", ERROR_MESSAGES.cors);
        }
        const resolvedUrl = proxied.headers.get("x-opds-final-url") || url;
        return { response: proxied, resolvedUrl };
    }
}

/** Browser (web build) path: fetch, then hand the bytes to the same Rust parser via WebAssembly. */
async function loadInBrowser(startUrl: string, auth?: OpdsCredentials, originUrl?: string): Promise<OpdsLoaded> {
    if (!(await initTheoremCoreWasm())) {
        throw new OpdsError("unsupported", "The catalog parser could not start in this browser.");
    }
    let url = startUrl.trim();
    const origin = originUrl ?? url;
    const seen = new Set<string>();
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
        if (seen.has(url)) break;
        seen.add(url);
        if (!/^https?:\/\//i.test(url)) throw new OpdsError("invalidUrl", ERROR_MESSAGES.invalidUrl);
        const scopedAuth = sameOrigin(origin, url) ? auth : undefined;
        const { response, resolvedUrl } = await browserFetchWithCorsFallback(url, {
            headers: { Accept: ACCEPT, ...basicAuth(scopedAuth) },
        });
        if (!response.ok) throw statusError(response.status, response.headers);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const finalUrl = resolvedUrl;
        const outcome = wasmOpdsParse(bytes, response.headers.get("content-type") ?? "", finalUrl) as OpdsOutcome | null;
        if (!outcome) throw new OpdsError("unsupported", "The catalog could not be read.");
        if (outcome.type === "discovery") {
            url = outcome.href;
            continue;
        }
        return { finalUrl, outcome };
    }
    throw new OpdsError("unsupported", "This address does not lead to an OPDS catalog.");
}

async function loadNative(url: string, auth?: OpdsCredentials): Promise<OpdsLoaded> {
    const { invoke } = await import("@tauri-apps/api/core");
    try {
        return await invoke<OpdsLoaded>("opds_load", { url, auth: auth ?? null });
    } catch (e) {
        throw fromNative(e);
    }
}

// ── cache ────────────────────────────────────────────────────────────────────

const FEED_TTL_MS = 5 * 60 * 1000;
const FEED_CACHE_MAX = 80;
const feedCache = new Map<string, { at: number; loaded: OpdsLoaded }>();

const IDB_NAME = "theorem-opds-swr";
const IDB_STORE = "feeds";
const IDB_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const IDB_MAX_ENTRIES = 60;

function openFeedSwrDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    return new Promise((resolve) => {
        try {
            const req = indexedDB.open(IDB_NAME, 1);
            req.onupgradeneeded = () => {
                if (!req.result.objectStoreNames.contains(IDB_STORE)) {
                    req.result.createObjectStore(IDB_STORE, { keyPath: "key" });
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
}

async function readIdbFeed(key: string): Promise<{ at: number; loaded: OpdsLoaded } | null> {
    const db = await openFeedSwrDb();
    if (!db) return null;
    try {
        return await new Promise((resolve) => {
            const tx = db.transaction(IDB_STORE, "readonly");
            const get = tx.objectStore(IDB_STORE).get(key);
            get.onsuccess = () => {
                const val = get.result as { at?: number; loaded?: OpdsLoaded } | undefined;
                if (!val?.loaded || typeof val.at !== "number" || Date.now() - val.at > IDB_STALE_MS) {
                    resolve(null);
                    return;
                }
                resolve({ at: val.at, loaded: val.loaded });
            };
            get.onerror = () => resolve(null);
        });
    } catch {
        return null;
    } finally {
        db.close();
    }
}

async function writeIdbFeed(key: string, loaded: OpdsLoaded): Promise<void> {
    const db = await openFeedSwrDb();
    if (!db) return;
    try {
        await new Promise<void>((resolve) => {
            const tx = db.transaction(IDB_STORE, "readwrite");
            const store = tx.objectStore(IDB_STORE);
            store.put({ key, at: Date.now(), loaded });
            const allReq = store.getAll();
            allReq.onsuccess = () => {
                const items = (allReq.result as { key: string; at: number }[] | undefined) ?? [];
                if (items.length > IDB_MAX_ENTRIES) {
                    items.sort((a, b) => a.at - b.at);
                    for (const stale of items.slice(0, items.length - IDB_MAX_ENTRIES)) {
                        store.delete(stale.key);
                    }
                }
            };
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
        });
    } catch {
        // Non-critical cache failure.
    } finally {
        db.close();
    }
}

function cacheKey(url: string, auth?: OpdsCredentials): string {
    return `${auth?.username ?? ""}@${url}`;
}

function remember(key: string, loaded: OpdsLoaded, persistSwr = false) {
    feedCache.delete(key);
    feedCache.set(key, { at: Date.now(), loaded });
    while (feedCache.size > FEED_CACHE_MAX) {
        const oldest = feedCache.keys().next().value;
        if (oldest === undefined) break;
        feedCache.delete(oldest);
    }
    if (persistSwr) void writeIdbFeed(key, loaded);
}

export function clearOpdsCache(): void {
    feedCache.clear();
}

// ── public API ───────────────────────────────────────────────────────────────

export interface LoadOptions {
    auth?: OpdsCredentials;
    /** Skip the short-lived cache (pull-to-refresh, retry). */
    force?: boolean;
    /** Catalog origin for scoping Basic Auth credentials. */
    originUrl?: string;
    /** Invoked asynchronously when a cached feed finishes refreshing in the background. */
    onBackgroundRefresh?: (feed: LoadedFeed) => void;
}

export interface LoadedFeed {
    feed: OpdsFeed;
    finalUrl: string;
}

/** Turn a loaded outcome into a feed, or throw the error a user should see. */
function expectFeed(loaded: OpdsLoaded): LoadedFeed {
    const { outcome, finalUrl } = loaded;
    switch (outcome.type) {
        case "feed":
            return { feed: applyCatalogQuirks(outcome.feed, finalUrl), finalUrl };
        case "authentication":
            throw new OpdsError("authRequired", outcome.title || ERROR_MESSAGES.authRequired, { hint: outcome });
        case "unsupported":
            throw new OpdsError("unsupported", outcome.reason);
        default:
            throw new OpdsError("unsupported", ERROR_MESSAGES.unsupported);
    }
}

// ── offline copy of the built-in catalog's home ─────────────────────────────
// The last good home feed of each built-in catalog is kept on the device, so Discover still
// shows something without a connection. Only built-in catalogs: never a private catalog's data.

const OFFLINE_PREFIX = "theorem-opds-offline:";
const OFFLINE_FALLBACK_KINDS = new Set<OpdsErrorKind>(["network", "timeout", "http", "rateLimited", "cors", "unsupported"]);

function offlineEligible(url: string, auth?: OpdsCredentials): boolean {
    return !auth && DEFAULT_OPDS_PRESETS.some((p) => normalizeCatalogUrl(p.url) === url);
}

function saveOffline(url: string, loaded: OpdsLoaded): void {
    try {
        localStorage.setItem(OFFLINE_PREFIX + url, JSON.stringify(loaded));
    } catch {
        // Storage full or unavailable: the copy is a convenience, never required.
    }
}

function readOffline(url: string): OpdsLoaded | null {
    try {
        const raw = localStorage.getItem(OFFLINE_PREFIX + url);
        if (!raw) return null;
        const loaded = JSON.parse(raw) as OpdsLoaded;
        return loaded?.outcome?.type === "feed" && typeof loaded.finalUrl === "string" ? loaded : null;
    } catch {
        return null;
    }
}

async function fetchRawFromNetwork(url: string, opts: LoadOptions, scopedAuth?: OpdsCredentials): Promise<OpdsLoaded> {
    const key = cacheKey(url, scopedAuth);
    let loaded: OpdsLoaded;
    try {
        loaded = isTauri()
            ? await loadNative(url, scopedAuth)
            : await loadInBrowser(url, scopedAuth, opts.originUrl ?? url);
    } catch (error) {
        const offline = error instanceof OpdsError && OFFLINE_FALLBACK_KINDS.has(error.kind) && offlineEligible(url, scopedAuth) ? readOffline(url) : null;
        if (offline) return offline;
        throw error;
    }
    // Only documents that are feeds are worth keeping; an auth challenge must be re-asked.
    if (loaded.outcome.type === "feed") {
        remember(key, loaded, !scopedAuth);
        if (offlineEligible(url, scopedAuth)) saveOffline(url, loaded);
    } else if (
        loaded.outcome.type === "unsupported"
        && OFFLINE_FALLBACK_KINDS.has("unsupported")
        && offlineEligible(url, scopedAuth)
    ) {
        const offline = readOffline(url);
        if (offline) return offline;
    }
    return loaded;
}

async function loadRaw(url: string, opts: LoadOptions = {}): Promise<OpdsLoaded> {
    const scopedAuth = sameOrigin(opts.originUrl, url) ? opts.auth : undefined;
    const key = cacheKey(url, scopedAuth);
    const hit = feedCache.get(key);
    if (!opts.force && hit && Date.now() - hit.at < FEED_TTL_MS) return hit.loaded;

    if (!opts.force && !scopedAuth) {
        const swr = await readIdbFeed(key);
        if (swr) {
            remember(key, swr.loaded, false);
            if (Date.now() - swr.at >= FEED_TTL_MS) {
                void fetchRawFromNetwork(url, opts, scopedAuth)
                    .then((fresh) => {
                        if (fresh.outcome.type === "feed") {
                            opts.onBackgroundRefresh?.(expectFeed(fresh));
                        }
                    })
                    .catch(() => undefined);
            }
            return swr.loaded;
        }
    }
    return fetchRawFromNetwork(url, opts, scopedAuth);
}

export const OpdsService = {
    /** Load a catalog feed. Throws `OpdsError`. */
    async load(url: string, opts: LoadOptions = {}): Promise<LoadedFeed> {
        const normalized = normalizeCatalogUrl(url);
        return expectFeed(await loadRaw(normalized, { ...opts, originUrl: opts.originUrl ?? normalized }));
    },

    /** Check an address a user typed: what is it, and does it need a sign-in? */
    async probe(url: string, auth?: OpdsCredentials): Promise<LoadedFeed> {
        return OpdsService.load(url, { auth, force: true });
    },

    /** Run the catalog's own search. Resolves OpenSearch description documents on the way. */
    async search(
        ref: OpdsSearchRef,
        query: string,
        auth?: OpdsCredentials,
        originUrl?: string,
        media: CatalogSearchMedia = "all",
    ): Promise<LoadedFeed> {
        const q = query.trim();
        if (!q) throw new OpdsError("invalidUrl", "Enter something to search for.");
        const origin = originUrl ?? searchOrigin(ref.href);
        const cleanMedia = media === "audiobook" || media === "ebook" ? media : undefined;
        if (isTauri()) {
            const { invoke } = await import("@tauri-apps/api/core");
            try {
                return expectFeed(await invoke<OpdsLoaded>("opds_search", {
                    searchRef: { ...ref, catalogUrl: origin },
                    query: q,
                    media: cleanMedia ?? null,
                    auth: auth ?? null,
                }));
            } catch (e) {
                throw fromNative(e);
            }
        }
        let template = ref.href;
        if (ref.kind === "description") {
            const described = await loadRaw(ref.href, { auth, originUrl: origin, force: true });
            if (described.outcome.type !== "openSearch" || described.outcome.templates.length === 0) {
                throw new OpdsError("unsupported", "This catalog's search description could not be read.");
            }
            template = described.outcome.templates[0].template;
        }
        await initTheoremCoreWasm();
        let url = wasmOpdsExpandSearch(template, q);
        if (!url) throw new OpdsError("unsupported", "This catalog's search could not be started.");
        if (cleanMedia) {
            try {
                const parsed = new URL(url);
                if (!parsed.searchParams.has("media")) {
                    parsed.searchParams.set("media", cleanMedia);
                    url = parsed.toString();
                }
            } catch {
                // Keep expanded URL intact if non-standard.
            }
        }
        // Search results are live catalog answers; never show a week-old local
        // IndexedDB copy when the reader submits a query.
        return expectFeed(await loadRaw(url, { auth, originUrl: origin, force: true }));
    },

    /**
     * The full entry for a partial one (catalogs that list books and put the downloads one click
     * deeper). Several editions in one feed are merged into a single book.
     */
    async loadDetail(entry: OpdsEntry, auth?: OpdsCredentials, originUrl?: string): Promise<OpdsEntry> {
        if (!entry.detailHref) return entry;
        const { feed } = await OpdsService.load(entry.detailHref, { auth, originUrl });
        const detail = mergeEditions(feed.entries);
        if (!detail) return entry;
        return {
            ...entry,
            ...detail,
            // Keep what the listing already knew when the detail leaves a field out.
            authors: detail.authors.length > 0 ? detail.authors : entry.authors,
            cover: detail.cover ?? entry.cover,
            thumbnail: detail.thumbnail ?? entry.thumbnail,
            webUrl: detail.webUrl ?? entry.webUrl,
            detailHref: undefined,
        };
    },

    /**
     * Download an acquisition and import it through the same pipeline as "Add Books", so metadata,
     * covers and duplicate handling are identical. Returns the imported book.
     */
    async download(
        acquisition: OpdsAcquisition,
        opts: { auth?: OpdsCredentials; originUrl?: string; onProgress?: (received: number, total?: number) => void } = {},
    ): Promise<Book> {
        const failures: unknown[] = [];
        const addBook = (book: Book) => useLibraryStore.getState().addBook(book);

        if (isTauri()) {
            const { invoke } = await import("@tauri-apps/api/core");
            const { listen } = await import("@tauri-apps/api/event");
            const id = `opds-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const unlisten = await listen<{ id: string; received: number; total?: number }>("opds-download-progress", (e) => {
                if (e.payload.id === id) opts.onProgress?.(e.payload.received, e.payload.total ?? undefined);
            });
            let file: OpdsDownloadedFile | undefined;
            try {
                file = await invoke<OpdsDownloadedFile>("opds_download", {
                    id,
                    url: acquisition.href,
                    auth: opts.auth ?? null,
                    catalogUrl: opts.originUrl ?? null,
                });
                const imported = await importBooksIncremental([file.path], addBook, (_source, err) => failures.push(err));
                if (imported[0]) return imported[0];
                throw failures[0] instanceof Error ? failures[0] : new OpdsError("unsupported", "Theorem could not import this file.");
            } catch (e) {
                throw fromNative(e);
            } finally {
                unlisten();
                if (file) void invoke("opds_cleanup_download", { path: file.path }).catch(() => undefined);
            }
        }

        const scopedAuth = sameOrigin(opts.originUrl, acquisition.href) ? opts.auth : undefined;
        const { response, resolvedUrl } = await browserFetchWithCorsFallback(acquisition.href, {
            headers: basicAuth(scopedAuth),
        });
        if (!response.ok) throw statusError(response.status, response.headers);
        const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
        const targetInteractiveUrl = stripUrlCredentials(resolvedUrl || acquisition.href);
        if (contentType === "text/html" || contentType === "application/xhtml+xml") {
            throw new OpdsError("interactiveRequired", ERROR_MESSAGES.interactiveRequired, {
                url: targetInteractiveUrl,
            });
        }
        const blob = await response.blob();
        // A login, loan or purchase page answers 200 OK where a book should be; never import that.
        if (await looksLikeHtml(blob)) {
            throw new OpdsError("interactiveRequired", ERROR_MESSAGES.interactiveRequired, {
                url: targetInteractiveUrl,
            });
        }
        const headBytes = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
        validateBookMagicBytes(headBytes, acquisition.format);
        opts.onProgress?.(blob.size, blob.size);
        const name = filenameFor(acquisition, response);
        const imported = await importBooksFromFilesIncremental([new File([blob], name, { type: blob.type })], addBook, (_s, err) => failures.push(err));
        if (imported[0]) return imported[0];
        throw failures[0] instanceof Error ? failures[0] : new OpdsError("unsupported", "Theorem could not import this file.");
    },

    /** Resolve an OPDS companion audiobook acquisition (`application/audiobook+json` or direct audio file). */
    async fetchAudiobookTrack(
        acquisition: OpdsAcquisition,
        opts: { auth?: OpdsCredentials; originUrl?: string } = {},
    ): Promise<BookAudioTrack> {
        const scopedAuth = sameOrigin(opts.originUrl, acquisition.href) ? opts.auth : undefined;
        const headers = basicAuth(scopedAuth);
        if (acquisition.format === "audiobook" || acquisition.mime.toLowerCase().includes("audiobook+json")) {
            const { response: res, resolvedUrl } = await browserFetchWithCorsFallback(acquisition.href, {
                headers: { Accept: "application/audiobook+json, application/json", ...headers },
            });
            if (!res.ok) throw statusError(res.status, res.headers);
            const manifestUrl = resolvedUrl || acquisition.href;
            let resolveHref: (href: string) => string | null;
            try {
                const base = new URL(manifestUrl);
                resolveHref = (href) => {
                    try {
                        const resolved = new URL(href, base);
                        return isSafeWebUrl(resolved.href) ? resolved.href : null;
                    } catch {
                        return null;
                    }
                };
            } catch {
                resolveHref = (href) => (isSafeWebUrl(href) ? href : null);
            }
            const manifest = (await res.json()) as {
                metadata?: { duration?: number };
                readingOrder?: Array<{ href?: string; type?: string; title?: string; duration?: number }>;
            };
            const rawOrder = Array.isArray(manifest.readingOrder) ? manifest.readingOrder : [];
            const parts: AudioTrackPart[] = [];
            const chapters: AudioChapter[] = [];
            let cursorSec = 0;
            for (let i = 0; i < rawOrder.length; i++) {
                const item = rawOrder[i];
                if (!item?.href) continue;
                // Readium manifests commonly use hrefs relative to the manifest URL.
                const href = resolveHref(item.href);
                if (!href) continue;
                const dur = typeof item.duration === "number" && Number.isFinite(item.duration) && item.duration > 0 ? item.duration : 0;
                const partTitle = item.title?.trim() || `Part ${parts.length + 1}`;
                parts.push({
                    title: partTitle,
                    url: href,
                    mime: item.type,
                    durationSec: dur,
                });
                chapters.push({
                    id: `part-${parts.length}`,
                    title: partTitle,
                    startSec: cursorSec,
                    endSec: cursorSec + dur,
                });
                cursorSec += dur;
            }
            if (parts.length === 0) {
                throw new OpdsError("unsupported", "This audiobook manifest contains no playable audio tracks.");
            }
            const firstMime = (parts[0].mime || "").toLowerCase();
            const trackFormat: BookAudioTrackFormat = firstMime.includes("mp4") || parts[0].url.toLowerCase().endsWith(".m4b")
                ? "m4b"
                : firstMime.includes("ogg") || firstMime.includes("opus")
                  ? "opus"
                  : firstMime.includes("aac")
                    ? "aac"
                    : "mp3";
            const totalDuration = typeof manifest.metadata?.duration === "number" && manifest.metadata.duration > 0
                ? manifest.metadata.duration
                : cursorSec;
            return {
                filePath: parts[0].url,
                format: trackFormat,
                durationSec: totalDuration,
                currentPositionSec: 0,
                playbackSpeed: 1,
                chapters: parts.length > 1 ? chapters : [],
                parts,
            };
        }

        if (!isSafeWebUrl(acquisition.href)) {
            throw new OpdsError("invalidUrl", "Audiobook track address must use HTTP or HTTPS.");
        }
        const format: BookAudioTrackFormat = acquisition.format === "m4b" || acquisition.format === "m4a" || acquisition.format === "aac" || acquisition.format === "opus"
            ? acquisition.format
            : "mp3";
        return {
            filePath: acquisition.href,
            format,
            durationSec: 0,
            currentPositionSec: 0,
            playbackSpeed: 1,
            chapters: [],
        };
    },
};

function stripUrlCredentials(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl);
        parsed.username = "";
        parsed.password = "";
        return parsed.toString();
    } catch {
        return rawUrl;
    }
}

function bytesMatchAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
    if (bytes.length < offset + ascii.length) return false;
    for (let i = 0; i < ascii.length; i++) {
        if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
    }
    return true;
}

function validateBookMagicBytes(head: Uint8Array, format?: OpdsAcquisition["format"]): void {
    const start = head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
    const trimmed = new TextDecoder().decode(head.subarray(start)).trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        throw new OpdsError("unsupported", "The server returned data instead of a book file.");
    }
    if (!format) return;
    const isZip =
        (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04)
        || (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x05 && head[3] === 0x06);
    if (format === "epub" || format === "cbz") {
        if (!isZip) throw new OpdsError("unsupported", `The downloaded file is not a valid ${format.toUpperCase()} book.`);
    } else if (format === "pdf") {
        const pdfHead = new TextDecoder("latin1").decode(head.subarray(0, Math.min(1024, head.length)));
        if (!pdfHead.includes("%PDF-")) {
            throw new OpdsError("unsupported", "The downloaded file is not a valid PDF book.");
        }
    } else if (format === "cbr") {
        const isRar = head.length >= 4 && head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21;
        if (!isRar && !isZip) throw new OpdsError("unsupported", "The downloaded file is not a valid CBR book.");
    } else if (format === "mobi") {
        const isMobi = bytesMatchAscii(head, 60, "BOOKMOBI") || bytesMatchAscii(head, 0, "TPZ");
        if (!isMobi) throw new OpdsError("unsupported", "The downloaded file is not a valid MOBI book.");
    } else if (format === "fb2") {
        if (!isZip && !trimmed.toLowerCase().includes("<fictionbook")) {
            throw new OpdsError("unsupported", "The downloaded file is not a valid FB2 book.");
        }
    }
}

/** Does this download start like a web page? Mirrors the desktop downloader's check. */
export async function looksLikeHtml(blob: Blob): Promise<boolean> {
    if (/^text\/html|^application\/xhtml/i.test(blob.type)) return true;
    const raw = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
    const start = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? 3 : 0;
    const head = new TextDecoder().decode(raw.subarray(start)).trimStart().toLowerCase();
    return (
        head.startsWith("<!doctype html")
        || head.startsWith("<html")
        || head.startsWith("<head")
        || head.startsWith("<body")
        || head.startsWith("<script")
        || (head.startsWith("<?xml") && head.includes("<html"))
    );
}

function filenameFor(a: OpdsAcquisition, response: Response): string {
    const disposition = response.headers.get("content-disposition") ?? "";
    const fromHeader = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition)?.[1];
    let name = fromHeader ? decodeURIComponent(fromHeader) : "";
    if (!name) {
        try {
            name = decodeURIComponent(new URL(a.href).pathname.split("/").filter(Boolean).pop() ?? "");
        } catch {
            name = "";
        }
    }
    name = name.replace(/[\\/:*?"<>|]/g, "_") || "book";
    if (a.format && !new RegExp(`\\.${a.format}(\\.[a-z0-9]+)?$`, "i").test(name)) name += `.${a.format}`;
    return name;
}

/** Hosts that are practically always plain-http servers on the user's own network. */
function isLocalHost(hostPort: string): boolean {
    const host = hostPort.split(/[/:?#]/)[0].toLowerCase();
    return (
        host === "localhost" ||
        host.endsWith(".local") ||
        host.endsWith(".lan") ||
        host.endsWith(".home") ||
        /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
        /^[^.]+$/.test(host) // a bare machine name such as "nas" or "raspberrypi"
    );
}

/**
 * Accept what people paste: bare hostnames, `host:port`, `opds://` links (the scheme many reading
 * apps hand out) and stray whitespace. Addresses on the local network default to http because
 * that is how personal servers (Calibre, Kavita, Komga) are usually run; everything else to https.
 */
export function normalizeCatalogUrl(input: string): string {
    let url = input.trim().replace(/\s+/g, "");
    if (!url) return url;
    url = url.replace(/^opds:\/\/\/?/i, "https://").replace(/^opds\+(https?):\/\//i, "$1://");
    // A real scheme is letters followed by "://" (or mailto-like "scheme:" without digits-only rest).
    // `localhost:8080` and `192.168.1.5:80` are host:port, not schemes.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
    return `${isLocalHost(url) ? "http" : "https"}://${url}`;
}
