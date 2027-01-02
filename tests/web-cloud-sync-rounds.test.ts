// @vitest-environment jsdom
/** Whole web Cloud Sync rounds against a small stand-in for the server and its
 *  object storage. Crypto and zstd are identity functions; everything else,
 *  the stores and the merge included, is the real code. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Annotation, Collection, DeletionTombstone, RssArticle, RssFeed, VocabularyTerm } from "../src/core/types";

const h = vi.hoisted(() => ({ idb: new Map<string, unknown>() }));
vi.mock("idb-keyval", () => ({
    get: async (k: string) => h.idb.get(k),
    set: async (k: string, v: unknown) => { h.idb.set(k, structuredClone(v)); },
    del: async (k: string) => { h.idb.delete(k); },
    createStore: () => ({}),
}));
vi.mock("fzstd", () => ({ decompress: (b: Uint8Array) => b }));
vi.mock("../src/core/lib/theorem-core", () => ({ initTheoremCoreWasm: async () => true }));
vi.mock("../src/core/lib/storage", async (original) => ({
    ...(await original<typeof import("../src/core/lib/storage")>()),
    getBookData: async () => null,
    saveBookData: async () => "",
}));
vi.mock("../src/core/wasm/theorem_core.js", async () => {
    const { createHash } = await import("node:crypto");
    return {
        wasm_cloud_blinded_entity_hmac: (_d: string, k: string) => `hmac-${k}`,
        wasm_cloud_blinded_object_hmac: (_d: string, b: Uint8Array) => createHash("sha256").update(b).digest("hex"),
        wasm_cloud_decrypt_delta: (_d: string, _u: string, _e: number, _dev: string, ct: Uint8Array) => ct,
        wasm_cloud_encrypt_delta: (_d: string, _u: string, _e: number, _dev: string, pt: Uint8Array) => pt,
        wasm_cloud_encrypt_object: (_d: string, _u: string, _e: number, _h: string, pt: Uint8Array) => pt,
        wasm_cloud_decrypt_object: (_d: string, _u: string, _e: number, hmac: string, ct: Uint8Array) => {
            if (createHash("sha256").update(ct).digest("hex") !== hmac) throw new Error("damaged");
            return ct;
        },
        wasm_cloud_zstd_raw_frame: (b: Uint8Array) => b,
        wasm_cloud_blinded_blob_hmac: vi.fn(), wasm_cloud_decrypt_blob: vi.fn(),
        wasm_cloud_decrypt_checkpoint: (_d: string, _u: string, _e: number, ct: Uint8Array) => ct,
        wasm_cloud_encrypt_blob_framed: vi.fn(), wasm_cloud_encrypt_blob_chunk: vi.fn(), wasm_cloud_setup_key: vi.fn(), wasm_cloud_unlock_key: vi.fn(),
    };
});

import { errorKind } from "../src/core/lib/error-kind";
import { useLibraryStore, useRssStore, useSettingsStore, useVocabularyStore } from "../src/core/store";
import { webCloudSyncNow, webFetchAccountStatus } from "../src/core/lib/web-cloud-sync";

const STATE = "theorem-web-cloud-state:u1";
const DEK = "theorem_web_cloud_dek:u1";
const LONG = "x".repeat(20_000);

interface Envelope {
    entries: Record<string, string>;
    externalObjects: Record<string, string>;
    deletedKeys: string[];
}
interface Prepare { objects: Array<{ objHmac: string; sizeBytes: number }>; deltaSizeBytes: number }
interface Commit { baseSeq: number; deletedMarkers: Array<{ entityHmac: string; deletedAtMs: number }> }

const server = {
    deltas: [] as Uint8Array[],
    r2: new Map<string, Uint8Array>(),
    prepares: [] as Prepare[],
    commits: [] as Commit[],
    /** Replies used up before the server answers normally. */
    prepareReplies: [] as Response[],
    commitReplies: [] as Response[],
    /** Status for a URL containing the text, instead of the normal reply. */
    statusFor: null as { text: string; status: number } | null,
    checkpointDownloadUrl: null as string | null,
    extraTargets: [] as Array<{ key: string; uploadUrl: string }>,
    keyEpoch: 1,
};

const reply = (data: unknown, status = 200) => ({
    ok: status >= 200 && status < 300, status, json: async () => data,
}) as unknown as Response;

const envelope = (index: number) => JSON.parse(new TextDecoder().decode(server.deltas[index])) as Envelope;
const saved = () => h.idb.get(STATE) as { lastCloudSeq: number; markers: Record<string, string> } | undefined;

/** A delta another device pushed; values above the inline limit are objects. */
function pushFromAnotherDevice(entries: Record<string, unknown>, objects: Record<string, string> = {}): void {
    server.deltas.push(new TextEncoder().encode(JSON.stringify({
        formatVersion: 1, protocol: 6, uid: "u1", deviceId: "desktop", keyEpoch: 1, sentAtMs: Date.now(),
        entries: Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, JSON.stringify(v)])),
        externalObjects: objects, deletedKeys: [],
    })));
}

function resetStores(): void {
    useLibraryStore.setState({ books: [], annotations: [], collections: [], deletionTombstones: [] });
    useRssStore.setState({ feeds: [], articles: [], deletionTombstones: [] });
    useVocabularyStore.setState({ vocabularyTerms: [] });
    const { settings, stats, settingsLastModifiedAt } = useSettingsStore.getInitialState();
    useSettingsStore.setState({ settings, stats, settingsLastModifiedAt });
}

/** The same account in another browser that has nothing yet. */
function openAnotherBrowser(): void {
    resetStores();
    h.idb.delete(STATE);
}

const at = "2026-06-01T00:00:00.000Z";
const annotation = (id: string, noteContent = "note"): Annotation => ({
    id, bookId: "b1", type: "note", location: "epubcfi(/1)", noteContent, createdAt: at, updatedAt: at,
} as unknown as Annotation);
const collection = (id: string): Collection => ({ id, name: id, bookIds: [], kind: "general", createdAt: at, updatedAt: at } as unknown as Collection);
const tombstone = (entityType: DeletionTombstone["entityType"], entityId: string): DeletionTombstone =>
    ({ entityType, entityId, deletedAt: new Date(Date.now() - 60_000).toISOString() });
const term = (id: string): VocabularyTerm => ({
    id, term: id, normalizedTerm: id, language: "en", meanings: [], providerHistory: [], createdAt: at,
} as unknown as VocabularyTerm);
const feed = (id: string): RssFeed => ({ id, title: id, url: `https://example.com/${id}`, addedAt: at, unreadCount: 0 } as unknown as RssFeed);
const article = (id: string, extra: Partial<RssArticle> = {}): RssArticle => ({
    id, feedId: "f1", title: id, url: `https://example.com/a/${id}`, content: "<p>text</p>", fetchedAt: at,
    isRead: false, isFavorite: false, isSaved: false, ...extra,
} as unknown as RssArticle);

beforeEach(() => {
    h.idb.clear();
    server.deltas = [];
    server.r2.clear();
    server.prepares = [];
    server.commits = [];
    server.prepareReplies = [];
    server.commitReplies = [];
    server.statusFor = null;
    server.checkpointDownloadUrl = null;
    server.extraTargets = [];
    server.keyEpoch = 1;
    resetStores();
    sessionStorage.setItem(DEK, JSON.stringify({ uid: "u1", keyEpoch: 1, dekB64: "ZGVr" }));
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
        const url = String(input);
        if (server.statusFor && url.includes(server.statusFor.text)) return reply({ title: "no" }, server.statusFor.status);
        if (url.endsWith("/v1/me")) return reply({ uid: "u1", email: null, keyEpoch: server.keyEpoch });
        if (url.includes("/v1/sync/pull")) {
            const since = Number(new URL(url).searchParams.get("since"));
            return reply({
                keyEpoch: 1, latestSeq: server.deltas.length, serverTimeMs: Date.now(),
                activeCheckpointSeq: 0, checkpointDownloadUrl: server.checkpointDownloadUrl,
                deltas: server.deltas
                    .map((_, i) => ({ seq: i + 1, deviceId: "d", sizeBytes: 1, downloadUrl: `https://r2/delta/${i}` }))
                    .filter((d) => d.seq > since),
            });
        }
        if (url.endsWith("/push/prepare")) {
            const body = JSON.parse(String(init!.body)) as Prepare;
            server.prepares.push(body);
            const canned = server.prepareReplies.shift();
            if (canned) return canned;
            return reply({
                reservationId: "r", deltaTarget: { key: "d", uploadUrl: "https://r2/pending" },
                objectTargets: [
                    ...body.objects.map((o) => ({
                        key: `users/u1/objects/${o.objHmac}.enc`, uploadUrl: `https://r2/users/u1/objects/${o.objHmac}.enc`,
                    })),
                    ...server.extraTargets,
                ],
            });
        }
        if (init?.method === "PUT") {
            server.r2.set(url, init.body as Uint8Array);
            return reply({});
        }
        if (url.endsWith("/push/commit")) {
            const body = JSON.parse(String(init!.body)) as Commit;
            const canned = server.commitReplies.shift();
            if (canned) return canned;
            if (body.baseSeq !== server.deltas.length) return reply({ code: "seq_conflict" }, 409);
            server.commits.push(body);
            server.deltas.push(server.r2.get("https://r2/pending")!);
            return reply({ seq: server.deltas.length, keyEpoch: 1, serverTimeMs: 1 });
        }
        const object = /\/v1\/sync\/objects\/(.+)$/.exec(url);
        if (object) return reply({ downloadUrl: `https://r2/users/u1/objects/${object[1]}.enc` });
        const delta = /^https:\/\/r2\/delta\/(\d+)$/.exec(url);
        const bytes = delta ? server.deltas[Number(delta[1])] : server.r2.get(url);
        if (!bytes) return reply({}, 404);
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(bytes).buffer } as unknown as Response;
    });
});

describe("large entries, stored as objects", () => {
    it("reach another browser", async () => {
        useLibraryStore.setState({ annotations: [annotation("big", LONG), annotation("small")] });
        await webCloudSyncNow();
        expect(Object.keys(envelope(0).externalObjects)).toEqual(["anno:b1:big"]);

        openAnotherBrowser();
        await webCloudSyncNow();
        expect(useLibraryStore.getState().annotations.map((a) => a.id).sort()).toEqual(["big", "small"]);
    });

    it("are not committed when the server asks for an object this push does not have", async () => {
        server.extraTargets = [{ key: "users/u1/objects/unknown.enc", uploadUrl: "https://r2/unknown" }];
        useLibraryStore.setState({ annotations: [annotation("big", LONG)] });
        await expect(webCloudSyncNow()).rejects.toThrow();
        expect(server.commits).toEqual([]);
        expect(saved()?.markers ?? {}).toEqual({});
    });

    it("are not committed when an upload fails, and go out in the next round", async () => {
        useLibraryStore.setState({ annotations: [annotation("big", LONG)] });
        server.statusFor = { text: "r2/users/u1/objects", status: 500 };
        await expect(webCloudSyncNow()).rejects.toThrow();
        expect(server.commits).toEqual([]);
        server.statusFor = null;
        await webCloudSyncNow();
        expect(Object.keys(envelope(0).externalObjects)).toEqual(["anno:b1:big"]);
    });

    it("recorded as sent by a version that never uploaded them are sent again, once", async () => {
        useLibraryStore.setState({ annotations: [annotation("big", LONG), annotation("small")] });
        h.idb.set(STATE, {
            keyEpoch: 1, lastCloudSeq: 0, lastCloudSyncAt: null,
            markers: { "anno:b1:big": at, "anno:b1:small": at },
        });
        await webCloudSyncNow();
        expect(Object.keys(envelope(0).externalObjects)).toEqual(["anno:b1:big"]);
        expect(envelope(0).entries).toEqual({});
        await webCloudSyncNow();
        expect(server.deltas).toHaveLength(1);
    });
});

describe("what is already in the cloud", () => {
    it("is not pushed again: a deletion goes out once, dated when it was made", async () => {
        const deletion = tombstone("book", "old");
        useLibraryStore.setState({ deletionTombstones: [deletion] });
        await webCloudSyncNow();
        await webCloudSyncNow();
        expect(server.deltas).toHaveLength(1);
        expect(envelope(0).deletedKeys).toEqual(["book:old"]);
        expect(server.commits[0].deletedMarkers).toEqual([
            { entityHmac: "hmac-book:old", deletedAtMs: Date.parse(deletion.deletedAt as unknown as string) },
        ]);
    });

    it("is not pushed again: an annotation without any date goes out once", async () => {
        const { createdAt: _c, updatedAt: _u, ...undated } = annotation("a1");
        useLibraryStore.setState({ annotations: [undated as Annotation] });
        await webCloudSyncNow();
        await webCloudSyncNow();
        expect(server.deltas).toHaveLength(1);
    });

    it("is not pushed back in the round that pulled it", async () => {
        pushFromAnotherDevice({
            "anno:b1:a1": annotation("a1"),
            "collection:c1": collection("c1"),
            "tomb:book:gone": tombstone("book", "gone"),
        });
        await webCloudSyncNow();
        expect(useLibraryStore.getState().annotations).toHaveLength(1);
        expect(useLibraryStore.getState().collections).toHaveLength(1);
        expect(useLibraryStore.getState().deletionTombstones).toHaveLength(1);
        expect(server.prepares).toEqual([]);
        await webCloudSyncNow();
        expect(server.prepares).toEqual([]);
    });

    it("is pushed when this browser holds a newer version than the pulled one", async () => {
        useLibraryStore.setState({ annotations: [{ ...annotation("a1", "mine"), updatedAt: new Date("2026-07-01") }] });
        pushFromAnotherDevice({ "anno:b1:a1": annotation("a1", "theirs"), "anno:b1:a2": annotation("a2") });
        await webCloudSyncNow();
        expect(Object.keys(envelope(1).entries)).toEqual(["anno:b1:a1"]);
        expect(JSON.parse(envelope(1).entries["anno:b1:a1"]).noteContent).toBe("mine");
    });

    it("is still known after the push of that round failed", async () => {
        useLibraryStore.setState({ annotations: [annotation("mine")] });
        pushFromAnotherDevice({ "anno:b1:a1": annotation("a1") });
        server.prepareReplies = [reply({ title: "down" }, 503)];
        await expect(webCloudSyncNow()).rejects.toThrow("down");
        await webCloudSyncNow();
        expect(Object.keys(envelope(1).entries)).toEqual(["anno:b1:mine"]);
    });
});

describe("a round that cannot read everything", () => {
    it("stops at a checkpoint without moving past it", async () => {
        pushFromAnotherDevice({ "anno:b1:a1": annotation("a1") });
        useLibraryStore.setState({ annotations: [annotation("mine")] });
        server.checkpointDownloadUrl = "https://r2/checkpoint";
        await expect(webCloudSyncNow()).rejects.toThrow(/checkpoint/);
        expect(saved()?.lastCloudSeq ?? 0).toBe(0);
        expect(server.prepares).toEqual([]);
    });

    const stored = async (value: unknown) => {
        const { createHash } = await import("node:crypto");
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        const hmac = createHash("sha256").update(bytes).digest("hex");
        server.r2.set(`https://r2/users/u1/objects/${hmac}.enc`, bytes);
        return hmac;
    };

    it.each([
        ["/v1/sync/objects/", 500], ["/v1/sync/objects/", 503], ["r2/users/u1/objects", 502], ["r2/users/u1/objects", 403],
    ])("ends when %s answers %i, and reads the object in a later round", async (text, status) => {
        pushFromAnotherDevice({}, { "anno:b1:big": await stored(annotation("big", LONG)) });
        server.statusFor = { text, status };
        await expect(webCloudSyncNow()).rejects.toThrow();
        expect(saved()?.lastCloudSeq ?? 0).toBe(0);
        server.statusFor = null;
        await webCloudSyncNow();
        expect(useLibraryStore.getState().annotations.map((a) => a.id)).toEqual(["big"]);
        expect(saved()!.lastCloudSeq).toBe(1);
    });

    it.each([
        ["/v1/sync/objects/", 404], ["/v1/sync/objects/", 410], ["r2/users/u1/objects", 404], ["r2/users/u1/objects", 410],
    ])("goes on without an object that is gone for good (%s, %i)", async (text, status) => {
        pushFromAnotherDevice({ "anno:b1:a1": annotation("a1") }, { "anno:b1:big": await stored(annotation("big", LONG)) });
        server.statusFor = { text, status };
        await webCloudSyncNow();
        expect(useLibraryStore.getState().annotations.map((a) => a.id)).toEqual(["a1"]);
        expect(saved()!.lastCloudSeq).toBe(1);
    });

    it("goes on without an object that is damaged where it is stored", async () => {
        const hmac = await stored(annotation("big", LONG));
        server.r2.set(`https://r2/users/u1/objects/${hmac}.enc`, new Uint8Array([1]));
        pushFromAnotherDevice({ "anno:b1:a1": annotation("a1") }, { "anno:b1:big": hmac });
        await webCloudSyncNow();
        expect(useLibraryStore.getState().annotations.map((a) => a.id)).toEqual(["a1"]);
        expect(saved()!.lastCloudSeq).toBe(1);
    });
});

describe("a refused push", () => {
    const mismatch = () => reply({ code: "key_epoch_mismatch", title: "stale epoch" }, 409);

    it.each(["prepareReplies", "commitReplies"] as const)("for an outdated key locks sync instead of retrying (%s)", async (replies) => {
        server[replies] = [mismatch()];
        useLibraryStore.setState({ annotations: [annotation("a1")] });
        const error = await webCloudSyncNow().catch((e: unknown) => e);
        expect(errorKind(error)).toBe("conflict");
        expect(server.prepares).toHaveLength(1);
        expect(server.commits).toEqual([]);
        expect(sessionStorage.getItem(DEK)).toBeNull();
        expect(await webFetchAccountStatus()).toMatchObject({ signedIn: true, keyUnlocked: false });
        expect(saved()?.markers ?? {}).toEqual({});
    });

    it("for another device's push pulls that push and tries again", async () => {
        useLibraryStore.setState({ annotations: [annotation("mine")] });
        server.commitReplies = [reply({ code: "seq_conflict" }, 409)];
        await webCloudSyncNow();
        expect(server.commits).toHaveLength(1);
        expect(sessionStorage.getItem(DEK)).not.toBeNull();
    });

    it("gives up after the third conflict and keeps the change for later", async () => {
        useLibraryStore.setState({ annotations: [annotation("mine")] });
        server.commitReplies = [1, 2, 3].map(() => reply({ code: "seq_conflict" }, 409));
        await expect(webCloudSyncNow()).rejects.toThrow("Another device was syncing");
        await webCloudSyncNow();
        expect(Object.keys(envelope(0).entries)).toEqual(["anno:b1:mine"]);
    });
});

describe("vocabulary, feeds, settings and reading stats", () => {
    it("are pushed under the keys the other devices read, once", async () => {
        useVocabularyStore.setState({ vocabularyTerms: [term("v1")] });
        useRssStore.setState({ feeds: [feed("f1")], articles: [article("r1")], deletionTombstones: [tombstone("feed", "f0")] });
        useSettingsStore.setState((s) => ({
            settings: { ...s.settings, theme: "light" }, settingsLastModifiedAt: at,
            stats: { ...s.stats, totalReadingTime: 5 },
        }));
        await webCloudSyncNow();
        const { entries, deletedKeys } = envelope(0);
        expect(Object.keys(entries).sort()).toEqual([
            "reading_stats", "rss_article:r1", "rss_feed:f1", "settings", "tomb:feed:f0", "vocab:v1",
        ]);
        expect(deletedKeys).toEqual(["feed:f0"]);
        expect(JSON.parse(entries["vocab:v1"])).toEqual(term("v1"));
        expect(JSON.parse(entries["rss_feed:f1"])).toEqual(feed("f1"));
        expect(JSON.parse(entries["rss_article:r1"])).toEqual(article("r1"));
        expect(JSON.parse(entries.settings)).toMatchObject({ theme: "light", _settingsUpdatedAt: at });
        expect(JSON.parse(entries.reading_stats)).toMatchObject({ totalReadingTime: 5 });
        await webCloudSyncNow();
        expect(server.deltas).toHaveLength(1);
    });

    it("never include this device's own settings, and stay readable for other devices", async () => {
        useSettingsStore.setState((s) => ({
            settingsLastModifiedAt: at,
            settings: {
                ...s.settings,
                cli: { enabled: true },
                vault: { ...s.settings.vault, enabled: true, vaultPath: "/home/me/secret-vault" },
                deviceSync: { ...s.settings.deviceSync, deviceId: "secret-id", deviceName: "secret-name" },
            },
        }));
        await webCloudSyncNow();
        const value = envelope(0).entries.settings;
        expect(value).not.toContain("secret");
        expect(JSON.parse(value)).not.toHaveProperty("cli");
        const { validateSyncDomain } = await import("../src/core/lib/sync-schemas");
        expect(validateSyncDomain("settings", value)).not.toBeNull();
    });

    it("are not sent by a browser where they were never touched", async () => {
        await webCloudSyncNow();
        expect(server.prepares).toEqual([]);
    });

    it("are not pushed back in the round that pulled them", async () => {
        const { settings, stats } = useSettingsStore.getInitialState();
        pushFromAnotherDevice({
            "rss_feed:f1": { ...feed("f1"), unreadCount: 7 },
            "rss_article:r1": article("r1"),
            settings: { ...settings, theme: "light", deviceSync: { ...settings.deviceSync, deviceId: "desktop" }, _settingsUpdatedAt: at },
        });
        // Changed here too, but before the other device's change.
        useSettingsStore.setState({ settingsLastModifiedAt: "2026-05-01T00:00:00.000Z", settings: { ...settings, theme: "system" }, stats });
        await webCloudSyncNow();
        expect(useRssStore.getState().articles).toHaveLength(1);
        expect(useSettingsStore.getState().settings.theme).toBe("light");
        expect(server.prepares).toEqual([]);
        await webCloudSyncNow();
        expect(server.prepares).toEqual([]);
    });

    it("send settings changed here after the pulled ones", async () => {
        const { settings } = useSettingsStore.getInitialState();
        pushFromAnotherDevice({ settings: { ...settings, theme: "light", _settingsUpdatedAt: at } });
        useSettingsStore.setState({ settings: { ...settings, theme: "system" }, settingsLastModifiedAt: "2026-07-01T00:00:00.000Z" });
        await webCloudSyncNow();
        expect(JSON.parse(envelope(1).entries.settings).theme).toBe("system");
    });

    it("hold back an article whose text this browser cut short when it was saved", async () => {
        // What the RSS store keeps in browser storage: see its `partialize`.
        useRssStore.setState({ articles: [
            article("cut", { content: `${"y".repeat(1000)}...`, isRead: true }),
            article("cut-with-summary", { content: `${"y".repeat(500)}...`, summary: "s", isRead: true }),
            article("no-full-text", { contentSource: "extracted", isRead: true }),
            article("whole", { content: "y".repeat(1003), isRead: true }),
            article("whole-extracted", { contentSource: "extracted", fullContent: "all of it" }),
        ] });
        await webCloudSyncNow();
        expect(Object.keys(envelope(0).entries).sort()).toEqual(["rss_article:whole", "rss_article:whole-extracted"]);
    });
});

describe("a push larger than the server takes at once", () => {
    const MIB = 1024 * 1024;
    const allKeys = () => server.deltas.flatMap((_, i) => [...Object.keys(envelope(i).entries), ...Object.keys(envelope(i).externalObjects)]);

    it("is split at 1,000 objects", async () => {
        const text = "z".repeat(16 * 1024);
        useLibraryStore.setState({ annotations: Array.from({ length: 1001 }, (_, i) => annotation(`a${i}`, text)) });
        await webCloudSyncNow();
        expect(server.prepares.map((p) => p.objects.length)).toEqual([1000, 1]);
        expect(new Set(allKeys()).size).toBe(1001);
        expect(server.commits.map((c) => c.baseSeq)).toEqual([0, 1]);
        await webCloudSyncNow();
        expect(server.deltas).toHaveLength(2);
    });

    it("is split at 64 MiB of objects", async () => {
        useLibraryStore.setState({ annotations: Array.from({ length: 5 }, (_, i) => annotation(`a${i}`, "z".repeat(16 * MIB))) });
        await webCloudSyncNow();
        for (const p of server.prepares) {
            expect(p.objects.reduce((sum, o) => sum + o.sizeBytes, 0)).toBeLessThanOrEqual(64 * MIB);
        }
        expect(new Set(allKeys()).size).toBe(5);
    });

    it("is split at 12 MiB inside the delta, counted in bytes", async () => {
        // Three bytes each in UTF-8: 900 entries of 15,000 bytes are 12.9 MiB.
        const text = "\u20ac".repeat(5000);
        useLibraryStore.setState({ annotations: Array.from({ length: 900 }, (_, i) => annotation(`a${i}`, text)) });
        await webCloudSyncNow();
        expect(server.deltas).toHaveLength(2);
        for (let i = 0; i < 2; i++) {
            const size = Object.values(envelope(i).entries).reduce((sum, v) => sum + new TextEncoder().encode(v).byteLength, 0);
            expect(size).toBeLessThanOrEqual(12 * MIB);
        }
        expect(new Set(allKeys()).size).toBe(900);
    });

    it("is split at 5,000 deletions", async () => {
        useLibraryStore.setState({ deletionTombstones: Array.from({ length: 5001 }, (_, i) => tombstone("annotation", `a${i}`)) });
        await webCloudSyncNow();
        expect(server.commits.map((c) => c.deletedMarkers.length)).toEqual([5000, 1]);
    });

    it("keeps what was committed when a later part fails", async () => {
        const text = "z".repeat(16 * 1024);
        useLibraryStore.setState({ annotations: Array.from({ length: 1001 }, (_, i) => annotation(`a${i}`, text)) });
        const put = globalThis.fetch;
        vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
            server.deltas.length === 1 && init?.method === "PUT" ? reply({}, 500) : put(input, init));
        await expect(webCloudSyncNow()).rejects.toThrow();
        vi.stubGlobal("fetch", put);
        expect(saved()!.lastCloudSeq).toBe(1);
        await webCloudSyncNow();
        expect(server.deltas).toHaveLength(2);
        expect(Object.keys(envelope(1).externalObjects)).toEqual(["anno:b1:a1000"]);
    });
});
