// @vitest-environment jsdom
/** Deletions through the web Cloud Sync client: what one browser pushes, another pulls.
 *  Crypto and zstd are identity functions; the server is a list of deltas. */
import { beforeEach, expect, it, vi } from "vitest";
import type { Book, DeletionTombstone } from "../src/core/types";

const h = vi.hoisted(() => ({ idb: new Map<string, unknown>(), deltas: [] as Uint8Array[] }));
vi.mock("idb-keyval", () => ({
    get: async (k: string) => h.idb.get(k), set: async (k: string, v: unknown) => { h.idb.set(k, v); }, del: async (k: string) => { h.idb.delete(k); }, createStore: () => ({}),
}));
vi.mock("fzstd", () => ({ decompress: (b: Uint8Array) => b }));
vi.mock("../src/core/lib/theorem-core", () => ({ initTheoremCoreWasm: async () => true }));
vi.mock("../src/core/lib/storage", () => ({ getBookData: async () => null, saveBookData: async () => "" }));
vi.mock("../src/core/wasm/theorem_core.js", () => ({
    wasm_cloud_blinded_entity_hmac: (_d: string, k: string) => `hmac-${k}`,
    wasm_cloud_decrypt_delta: (_d: string, _u: string, _e: number, _dev: string, ct: Uint8Array) => ct,
    wasm_cloud_encrypt_delta: (_d: string, _u: string, _e: number, _dev: string, pt: Uint8Array) => pt,
    wasm_cloud_zstd_raw_frame: (b: Uint8Array) => b,
    wasm_cloud_blinded_blob_hmac: vi.fn(), wasm_cloud_blinded_object_hmac: vi.fn(), wasm_cloud_decrypt_blob: vi.fn(), wasm_cloud_decrypt_object: vi.fn(),
    wasm_cloud_encrypt_blob_framed: vi.fn(), wasm_cloud_encrypt_blob_chunk: vi.fn(), wasm_cloud_encrypt_object: vi.fn(), wasm_cloud_setup_key: vi.fn(), wasm_cloud_unlock_key: vi.fn(),
}));

import { useLibraryStore } from "../src/core/store";
import { webCloudSyncNow } from "../src/core/lib/web-cloud-sync";

const json = (d: unknown) => ({ ok: true, status: 200, json: async () => d }) as unknown as Response;
const book = (id: string): Book => ({ id, title: id, author: "a", format: "epub", filePath: `browser://${id}`, fileSize: 1,
    addedAt: new Date("2026-01-01"), progress: 0.1, tags: [], isFavorite: false, readingTime: 0, syncedWithoutFile: true } as Book);
const tomb = (id: string): DeletionTombstone => ({ entityType: "book", entityId: id, deletedAt: new Date().toISOString() });
const STATE = "theorem-web-cloud-state:u1";

beforeEach(() => {
    h.idb.clear(); h.deltas.length = 0;
    sessionStorage.setItem("theorem_web_cloud_dek:u1", JSON.stringify({ uid: "u1", keyEpoch: 1, dekB64: "ZGVr" }));
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/me")) return json({ uid: "u1", email: null, keyEpoch: 1 });
        if (url.includes("/v1/sync/pull")) {
            const since = Number(new URL(url).searchParams.get("since"));
            return json({ keyEpoch: 1, latestSeq: h.deltas.length, serverTimeMs: 1,
                deltas: h.deltas.map((_, i) => ({ seq: i + 1, deviceId: "web", sizeBytes: 1, downloadUrl: `https://r2/${i}` })).filter((d) => d.seq > since) });
        }
        if (url.endsWith("/push/prepare")) return json({ reservationId: "r", deltaTarget: { key: "d", uploadUrl: "https://r2/put" }, objectTargets: [] });
        if (url === "https://r2/put") { h.deltas.push(init!.body as Uint8Array); return json({}); }
        if (url.endsWith("/push/commit")) return json({ seq: h.deltas.length, keyEpoch: 1, serverTimeMs: 1 });
        const m = /^https:\/\/r2\/(\d+)$/.exec(url)!;
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(h.deltas[Number(m[1])]).buffer } as unknown as Response;
    });
});

it("a second deletion made in one browser reaches another browser", async () => {
    // Browser A deletes "old" and syncs, later deletes "gone" and syncs.
    useLibraryStore.setState({ books: [], annotations: [], collections: [], deletionTombstones: [tomb("old")] });
    await webCloudSyncNow();
    useLibraryStore.setState({ deletionTombstones: [...useLibraryStore.getState().deletionTombstones, tomb("gone")] });
    await webCloudSyncNow();
    expect(h.deltas).toHaveLength(2);
    const second = JSON.parse(new TextDecoder().decode(h.deltas[1]));
    expect(second.deletedKeys).toEqual(["book:gone"]); // "old" is in the cloud already
    expect(Object.keys(second.entries)).toEqual(["tomb:book:gone"]);

    // Versions up to 1.6.5 repeated every earlier deletion here, without its record.
    h.deltas[1] = new TextEncoder().encode(JSON.stringify({ ...second, deletedKeys: ["book:old", "book:gone"] }));

    // Browser B already has delta 1, and still has "gone".
    h.idb.set(STATE, { keyEpoch: 1, lastCloudSeq: 1, lastCloudSyncAt: null, markers: {} });
    useLibraryStore.setState({ books: [book("gone"), book("kept")], annotations: [], collections: [], deletionTombstones: [] });
    await webCloudSyncNow();
    expect((h.idb.get(STATE) as { lastCloudSeq: number }).lastCloudSeq).toBeGreaterThanOrEqual(2); // never pulled again
    expect(useLibraryStore.getState().books.map((b) => b.id)).toEqual(["kept"]);
    const { sentAtMs } = second;
    const received = useLibraryStore.getState().deletionTombstones.filter((t) => t.entityId === "old").map((t) => t.deletedAt);
    expect(received).toEqual([new Date(sentAtMs).toISOString()]);
});
