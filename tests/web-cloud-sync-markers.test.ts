// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const idb = vi.hoisted(() => new Map<string, unknown>());
vi.mock("idb-keyval", () => ({
    get: async (key: string) => idb.get(key),
    set: async (key: string, value: unknown) => { idb.set(key, value); },
}));
vi.mock("../src/core/lib/theorem-core", () => ({ initTheoremCoreWasm: async () => true }));
vi.mock("../src/core/lib/storage", () => ({
    getBookData: async () => null,
    saveBookData: async () => "",
}));
vi.mock("../src/core/wasm/theorem_core.js", () => ({
    wasm_cloud_blinded_blob_hmac: vi.fn(() => "blob-hmac"),
    wasm_cloud_blinded_entity_hmac: vi.fn(() => "entity-hmac"),
    wasm_cloud_blinded_object_hmac: vi.fn(() => "object-hmac"),
    wasm_cloud_decrypt_blob: vi.fn(),
    wasm_cloud_decrypt_delta: vi.fn(),
    wasm_cloud_decrypt_object: vi.fn(),
    wasm_cloud_encrypt_blob_framed: vi.fn(() => new Uint8Array([1])),
    wasm_cloud_encrypt_delta: vi.fn(() => new Uint8Array([1, 2, 3])),
    wasm_cloud_encrypt_object: vi.fn(() => new Uint8Array([1])),
    wasm_cloud_setup_key: vi.fn(),
    wasm_cloud_unlock_key: vi.fn(),
    wasm_cloud_zstd_raw_frame: vi.fn((data: Uint8Array) => data),
}));

const jsonResponse = (data: unknown, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(data)).buffer,
}) as unknown as Response;

const fetches: string[] = [];
let commitCount = 0;

function mockFetch() {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        fetches.push(url);
        if (url.endsWith("/v1/me")) {
            return jsonResponse({
                uid: "u1", email: null, entitlement: { plan: "free" }, keyEpoch: 1,
            });
        }
        if (url.includes("/v1/sync/pull")) {
            return jsonResponse({ keyEpoch: 1, latestSeq: 0, deltas: [], serverTimeMs: 1 });
        }
        if (url.endsWith("/v1/sync/push/prepare")) {
            return jsonResponse({
                reservationId: `r${commitCount + 1}`,
                deltaTarget: { key: "d", uploadUrl: "https://r2.example/delta" },
                objectTargets: [],
            });
        }
        if (url === "https://r2.example/delta" && init?.method === "PUT") {
            return jsonResponse({});
        }
        if (url.endsWith("/v1/sync/push/commit")) {
            commitCount += 1;
            if (commitCount === 1) return jsonResponse({ title: "conflict" }, 409);
            return jsonResponse({ seq: 1, keyEpoch: 1, serverTimeMs: 1 });
        }
        throw new Error(`unexpected fetch ${url}`);
    });
}

beforeEach(() => {
    idb.clear();
    fetches.length = 0;
    commitCount = 0;
    vi.stubGlobal("fetch", mockFetch());
    sessionStorage.clear();
    sessionStorage.setItem(
        "theorem_web_cloud_dek:u1",
        JSON.stringify({ uid: "u1", keyEpoch: 1, dekB64: "ZGVr" }),
    );
    const annotation = {
        id: "a1", bookId: "b1", type: "highlight", location: "epubcfi(/1)",
        selectedText: "text", createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"), color: "yellow",
    };
    idb.set("theorem-web-cloud-state:u1", {
        keyEpoch: 1, lastCloudSeq: 0, lastCloudSyncAt: null, markers: {},
    });
});

describe("web Cloud Sync push markers", () => {
    it("does not record a marker before the push commit succeeds", async () => {
        const { useLibraryStore } = await import("../src/core/store");
        useLibraryStore.setState({
            books: [],
            annotations: [
                {
                    id: "a1", bookId: "b1", type: "highlight", location: "epubcfi(/1)",
                    selectedText: "text", createdAt: new Date("2026-01-01T00:00:00Z"),
                    updatedAt: new Date("2026-01-01T00:00:00Z"), color: "yellow",
                } as never,
            ],
            collections: [],
            deletionTombstones: [],
        });
        const { webCloudSyncNow } = await import("../src/core/lib/web-cloud-sync");
        const outcome = await webCloudSyncNow();

        expect(commitCount).toBe(2);
        expect(outcome.pushedSeq).toBe(1);
        const saved = idb.get("theorem-web-cloud-state:u1") as {
            keyEpoch: number; lastCloudSeq: number; markers: Record<string, string>;
        };
        expect(saved.keyEpoch).toBe(1);
        expect(saved.lastCloudSeq).toBe(1);
        expect(Object.keys(saved.markers)).toEqual(["anno:b1:a1"]);
        vi.unstubAllGlobals();
    });
});
