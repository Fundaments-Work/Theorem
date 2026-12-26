// @vitest-environment jsdom
/**
 * What the interface makes of entries another device sent, in the form the
 * native sync writes them (issues #262, #266, #267, #268, #270, #271).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book, DeletionTombstone } from "../src/core/types";

// ── Fake Tauri: IPC, events, device list ───────────────────────────────────
type Handler = (event: { payload: unknown }) => void;
const listeners = new Map<string, Set<Handler>>();
function emit(name: string, payload: unknown): void {
    for (const h of [...(listeners.get(name) ?? [])]) h({ payload });
}
vi.mock("@tauri-apps/api/event", () => ({
    listen: async (name: string, cb: Handler) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(cb);
        return () => { listeners.get(name)?.delete(cb); };
    },
}));

type Ipc = (args: Record<string, unknown>) => unknown;
let ipc: Record<string, Ipc> = {};
const ipcCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
const docsWrites: Array<{ key: string; value: string }> = [];
vi.mock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
        ipcCalls.push({ cmd, args });
        if (cmd === "docs_set_entry") docsWrites.push({ key: args.key as string, value: args.value as string });
        if (cmd === "docs_set_entries") docsWrites.push(...(args.entries as Array<{ key: string; value: string }>));
        const h = ipc[cmd];
        if (h) return h(args);
        if (cmd === "sqlite_get_kv") return "true";
        if (cmd === "sqlite_merge_sync_entries") throw new Error("no native merge in this test");
        return null;
    }),
    convertFileSrc: (p: string) => p,
}));

let pairedDevices: Array<{ deviceId: string; irohNodeId: string; protocol?: number }> = [];
vi.mock("../src/core/lib/device-sync", () => ({
    irohStart: async () => undefined,
    getPairedDevices: async () => pairedDevices,
    downloadBookFile: async () => null,
}));

vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => true,
}));


const book = (id: string, extra: Partial<Book> = {}): Book => ({
    id, title: id, author: "a", format: "epub", filePath: `/b/${id}`, fileSize: 1,
    addedAt: new Date("2026-01-01"), progress: 0.1, tags: [], isFavorite: false, readingTime: 0,
    ...extra,
} as Book);


const emptyReport = {
    domainsUpdated: [], booksCount: 0, annotationsCount: 0,
    updatedBooks: [], deletedBooks: [], updatedAnnotations: [], deletedAnnotations: [],
    updatedVocabulary: [], deletedVocabulary: [], updatedRssArticles: [], deletedRssArticles: [],
};

type Orchestrator = typeof import("../src/core/lib/sync-orchestrator");
type Stores = typeof import("../src/core/store");
let orch: Orchestrator;
let engine: typeof import("../src/core/lib/sync-merge-engine");
let stores: Stores;

beforeEach(async () => {
    vi.resetModules();
    listeners.clear();
    ipc = {};
    ipcCalls.length = 0;
    docsWrites.length = 0;
    pairedDevices = [{ deviceId: "dev-1", irohNodeId: "node-1", protocol: 2 }];
    stores = await import("../src/core/store");
    orch = await import("../src/core/lib/sync-orchestrator");
    engine = await import("../src/core/lib/sync-merge-engine");
    for (const s of [stores.useLibraryStore, stores.useSettingsStore, stores.useVocabularyStore, stores.useRssStore]) {
        vi.spyOn(s.persist, "hasHydrated").mockReturnValue(true);
    }
    stores.useLibraryStore.setState({ books: [book("b1")], annotations: [], collections: [], deletionTombstones: [] });
    stores.useVocabularyStore.setState({ vocabularyTerms: [] });
    stores.useRssStore.setState({ feeds: [], articles: [] });
});

afterEach(() => {
    orch.stopAutoSync();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const lib = () => stores.useLibraryStore.getState();
const keysWritten = () => docsWrites.map((w) => w.key);
const merge = (entries: Record<string, unknown>) =>
    engine.mergeIncomingData(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)])));
const tomb = (entityType: DeletionTombstone["entityType"], entityId: string): DeletionTombstone =>
    ({ entityType, entityId, deletedAt: new Date().toISOString() });


describe("entries as the native sync writes them", () => {
    it("accepts a feed with null fields and epoch dates", async () => {
        await merge({ "rss_feed:f1": {
            id: "f1", title: "News", url: "https://news.example/rss", siteUrl: null, description: null,
            iconUrl: null, lastFetched: 1764547200000, addedAt: 1764547200000, errorMessage: null, unreadCount: 0,
        } });
        const [feed] = stores.useRssStore.getState().feeds;
        expect(feed).toMatchObject({ id: "f1", title: "News" });
        expect(feed.description).toBeUndefined();
        expect(new Date(feed.lastFetched!).getTime()).toBe(1764547200000);
    });

    it("accepts an article with null fields and no content, and keeps it saved", async () => {
        const article = {
            id: "a1", feedId: "f1", title: "T", url: "https://e.x/1", author: null, summary: null,
            contentSource: null, imageUrl: null, publishedAt: null, fetchedAt: 1764547200000,
            isRead: false, isFavorite: false, isSaved: true, progress: null,
        };
        await merge({ "rss_article:a1": article });
        expect(stores.useRssStore.getState().articles[0]).toMatchObject({ id: "a1", content: "", isSaved: true });
        await merge({ "rss_article:a1": { ...article, isSaved: false } });
        expect(stores.useRssStore.getState().articles[0].isSaved).toBe(true);
    });

    it("merges words sent one by one", async () => {
        const word = {
            term: "ephemeral", normalizedTerm: "ephemeral", language: "en", phonetic: null,
            meanings: [], providerHistory: [], createdAt: 1764547200000, updatedAt: null,
        };
        await merge({ "vocab:v1": { ...word, id: "v1", lookupCount: 2, tags: ["x"] } });
        await merge({ "vocab:v2": { ...word, id: "v2", lookupCount: 5, tags: ["y"] } });
        const terms = stores.useVocabularyStore.getState().vocabularyTerms;
        expect(terms).toHaveLength(1);
        expect(terms[0]).toMatchObject({ id: "v1", lookupCount: 5, tags: ["x", "y"] });
    });

    it("shows the words SQLite holds after a native Cloud Sync round", async () => {
        ipc.sqlite_get_vocabulary_terms = () => [{
            id: "v1", term: "word", normalizedTerm: "word", language: "en", meaningsJson: "[]",
            providerHistoryJson: "[]", createdAt: 1, lookupCount: 3, tagsJson: '["x"]', contextsJson: null,
        }];
        await engine.mergeIncomingData({ "vocab:v1": JSON.stringify({ id: "v1", term: "word" }) }, undefined, [], { skipNativeMerge: true });
        expect(stores.useVocabularyStore.getState().vocabularyTerms[0]).toMatchObject({ lookupCount: 3, tags: ["x"] });
    });
});

it("a word keeps its count, tags and contexts in SQLite", () => {
    const term = {
        id: "v1", term: "word", normalizedTerm: "word", language: "en", meanings: [], providerHistory: [],
        createdAt: new Date(1), lookupCount: 4, tags: ["x"], contexts: ["c"], sourceBookId: "b1", contextSentence: "s",
    };
    expect(stores.fromSqliteVocabularyTerm(stores.toSqliteVocabularyTerm(term))).toMatchObject(term);
});

describe("settings and statistics", () => {
    it("settings that win bring their date with them", async () => {
        stores.useSettingsStore.setState({ settingsLastModifiedAt: "2026-12-01T00:00:00.000Z" });
        const { settings } = stores.useSettingsStore.getState();
        await merge({ settings: { ...settings, _settingsUpdatedAt: "2026-12-05T00:00:00.000Z" } });
        expect(stores.useSettingsStore.getState().settingsLastModifiedAt).toBe("2026-12-05T00:00:00.000Z");
        await merge({ settings: { ...settings, _settingsUpdatedAt: "2026-12-03T00:00:00.000Z" } });
        expect(stores.useSettingsStore.getState().settingsLastModifiedAt).toBe("2026-12-05T00:00:00.000Z");
    });

    it("folders to scan stay this device's own", async () => {
        const { settings } = stores.useSettingsStore.getState();
        stores.useSettingsStore.setState({ settings: { ...settings, scanFolders: ["/mine"] } });
        await merge({ settings: { ...settings, scanFolders: [], theme: "dark", _settingsUpdatedAt: "2030-01-01T00:00:00.000Z" } });
        expect(stores.useSettingsStore.getState().settings).toMatchObject({ theme: "dark", scanFolders: ["/mine"] });
    });

    it("an unreadable rhythm does not hold back the other statistics", async () => {
        ipc.evaluate_reading_rhythm = () => { throw new Error("Unsupported reading rhythm version"); };
        const { stats } = stores.useSettingsStore.getState();
        await merge({ reading_stats: {
            ...stats, booksCompleted: 9,
            rhythm: { version: 1, activatedOn: "2026-01-01", days: {}, goals: {} },
        } });
        expect(stores.useSettingsStore.getState().stats.booksCompleted).toBe(9);
    });
});

describe("deletions", () => {
    it("a doc deletion of an article's annotation removes it", async () => {
        stores.useLibraryStore.setState({ annotations: [
            { id: "x", bookId: "rss:art-1", type: "highlight", location: "", createdAt: new Date("2026-01-02") } as never,
        ] });
        await engine.mergeIncomingData({}, undefined, [{ key: "anno:rss:art-1:x", at: Date.now() }]);
        expect(lib().annotations).toEqual([]);
    });

    it("a book deleted elsewhere leaves the recent books too", async () => {
        stores.useLibraryStore.setState({ recentBooksCache: [{ id: "b1" }, { id: "b2" }] as never });
        await merge({ "tomb:book:b1": tomb("book", "b1") });
        expect(lib().recentBooksCache.map((b) => b.id)).toEqual(["b2"]);
    });

    it("a removed book does not return to a shelf edited later", async () => {
        const shelf = (bookIds: string[], at: string) =>
            ({ id: "c", name: "C", kind: "general", bookIds, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: at });
        stores.useLibraryStore.setState({
            collections: [shelf(["b2"], "2026-12-20T00:00:00.000Z")] as never,
            deletionTombstones: [{ entityId: "c:b1", entityType: "collection_book", deletedAt: "2026-12-10T00:00:00.000Z" }],
        });
        await merge({ "collection:c": shelf(["b1", "b2"], "2026-12-05T00:00:00.000Z") });
        expect(lib().collections[0].bookIds).toEqual(["b2"]);
    });

    it("a book imported again after its deletion stays, whatever the hash's spelling", async () => {
        const deletion = { ...tomb("book", "old"), contentHash: "ABC", deletedAt: "2026-12-10T00:00:00.000Z" };
        stores.useLibraryStore.setState({ books: [
            book("copy", { contentHash: "abc", addedAt: new Date("2026-12-01") }),
        ] });
        await merge({ "tomb:book:old": deletion });
        expect(lib().books).toEqual([]);
        stores.useLibraryStore.setState({ books: [
            book("again", { contentHash: "abc", addedAt: new Date("2026-12-11") }),
        ] });
        await merge({ "tomb:book:old": deletion });
        expect(lib().books.map((b) => b.id)).toEqual(["again"]);
    });
});

describe("starting up", () => {
    it("waits for the rows from SQLite before it writes everything out", async () => {
        ipc.sqlite_get_kv = () => null; // never provisioned
        const { trackNativeLoad } = await import("../src/core/lib/native-hydration");
        // The fake database answers nothing, which the real loads count as failures.
        for (const name of ["annotations", "vocabulary", "feeds"]) trackNativeLoad(name, Promise.resolve());
        stores.useLibraryStore.setState({ books: [] });
        let loaded = () => {};
        trackNativeLoad("books", new Promise<void>((resolve) => {
            loaded = () => {
                stores.useLibraryStore.setState({ books: [book("late")] });
                resolve();
            };
        }));
        const ready = orch.ensureResponderSyncReady();
        await new Promise((r) => setTimeout(r, 30));
        expect(keysWritten()).toEqual([]);
        loaded();
        await ready;
        expect(keysWritten()).toContain("book:late");
        expect(ipcCalls.some((c) => c.cmd === "sqlite_set_kv" && c.args.key === "theorem_sync_provisioned")).toBe(true);
    });

    it("does not remember a first write that missed rows which failed to load", async () => {
        ipc.sqlite_get_kv = () => null;
        vi.spyOn(console, "error").mockImplementation(() => {});
        const { trackNativeLoad } = await import("../src/core/lib/native-hydration");
        trackNativeLoad("books", Promise.reject(new Error("disk I/O error")));
        await orch.ensureResponderSyncReady();
        expect(ipcCalls.some((c) => c.cmd === "sqlite_set_kv" && c.args.key === "theorem_sync_provisioned")).toBe(false);
    });
});

describe("Cloud Sync on its own", () => {
    const status = (autoSync: boolean | undefined) => ({
        signedIn: true, keyUnlocked: true, uid: "u", email: null, keyEpoch: 1,
        lastCloudSeq: 0, lastCloudSyncAt: null, apiOrigin: "", autoSync,
    });
    const rounds = () => ipcCalls.filter((c) => c.cmd === "cloud_sync_now").length;
    const settle = () => new Promise((r) => setTimeout(r, 60));

    it("does not run when the plan has no automatic sync, but still when asked", async () => {
        pairedDevices = [];
        ipc.cloud_auth_status = () => status(false);
        ipc.cloud_sync_now = () => ({ mergedEntries: 0, pulledEntries: {} });
        await orch.startAutoSync();
        emit("cloud-sync-seq-advanced", { seq: 5 });
        await settle();
        expect(rounds()).toBe(0);
        await orch.syncAllPairedDevices();
        expect(rounds()).toBe(1);
    });

    it("does not run for a position the last round already reached, but does after a key reset", async () => {
        pairedDevices = [];
        ipc.cloud_auth_status = () => status(true);
        ipc.cloud_sync_now = () => ({ mergedEntries: 0, pulledEntries: {}, lastCloudSeq: 5 });
        await orch.startAutoSync();
        await orch.runCloudSync();
        emit("cloud-sync-seq-advanced", { seq: 5 });
        await settle();
        expect(rounds()).toBe(1);
        emit("cloud-sync-seq-advanced", { seq: 0 });
        await settle();
        expect(rounds()).toBe(2);
    });

    it("asks the server once what the plan includes", async () => {
        pairedDevices = [];
        let known: boolean | undefined;
        ipc.cloud_auth_status = async (args) => {
            if (args?.refresh) {
                await new Promise((r) => setTimeout(r, 10));
                known = false;
            }
            return status(known);
        };
        ipc.cloud_sync_now = () => ({ mergedEntries: 0, pulledEntries: {} });
        await orch.startAutoSync();
        emit("cloud-sync-seq-advanced", { seq: 5 });
        await settle();
        expect(rounds()).toBe(0);
        const asked = ipcCalls.filter((c) => c.cmd === "cloud_auth_status" && c.args.refresh);
        expect(asked).toHaveLength(1);
    });

    it("a book uploaded in a round keeps its file hash", async () => {
        const { useLibraryStore } = stores;
        useLibraryStore.setState({ books: [{ id: "b1", title: "Dune", author: "A", format: "epub", addedAt: new Date(), tags: [] } as never] });
        ipc.cloud_auth_status = () => status(true);
        ipc.cloud_sync_now = () => ({ mergedEntries: 0, pulledEntries: {}, uploadedBlobHashes: { b1: "abc" } });
        await orch.runCloudSync();
        expect(useLibraryStore.getState().books[0]).toMatchObject({ title: "Dune", blobHash: "abc" });
    });

    it("runs again when the server moves on during a round", async () => {
        pairedDevices = [];
        ipc.cloud_auth_status = () => status(undefined);
        let finish = () => {};
        ipc.cloud_sync_now = () => (rounds() === 1
            ? new Promise((resolve) => { finish = () => resolve({ mergedEntries: 0, pulledEntries: {} }); })
            : { mergedEntries: 0, pulledEntries: {} });
        await orch.startAutoSync();
        const first = orch.runCloudSync();
        await settle();
        emit("cloud-sync-seq-advanced", { seq: 5 });
        emit("cloud-sync-seq-advanced", { seq: 6 });
        await settle();
        expect(rounds()).toBe(1);
        finish();
        await first;
        await settle();
        expect(rounds()).toBe(2);
    });
});
