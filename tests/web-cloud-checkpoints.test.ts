// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/core/types";

const h = vi.hoisted(() => ({ idb: new Map<string, unknown>() }));
vi.mock("idb-keyval", () => ({
    get: async (k: string) => h.idb.get(k),
    set: async (k: string, v: unknown) => { h.idb.set(k, structuredClone(v)); },
    del: async (k: string) => { h.idb.delete(k); },
    createStore: () => ({}),
}));
vi.mock("fzstd", () => ({ decompress: (b: Uint8Array) => b }));
vi.mock("../src/core/lib/theorem-core", () => ({ initTheoremCoreWasm: async () => true }));
const getBookDataMock = vi.fn(async () => new Uint8Array([1, 2, 3, 4]).buffer);
vi.mock("../src/core/lib/storage", async (original) => ({
    ...(await original<typeof import("../src/core/lib/storage")>()),
    getBookData: (...args: unknown[]) => getBookDataMock(...(args as [])),
    saveBookData: async () => "",
}));
vi.mock("../src/core/wasm/theorem_core.js", async () => {
    const { createHash } = await import("node:crypto");
    return {
        wasm_cloud_blinded_entity_hmac: (_d: string, k: string) => `hmac-${k}`,
        wasm_cloud_blinded_object_hmac: (_d: string, b: Uint8Array) => createHash("sha256").update(b).digest("hex"),
        wasm_cloud_decrypt_checkpoint: (_d: string, _u: string, _e: number, ct: Uint8Array) => ct,
        wasm_cloud_decrypt_delta: (_d: string, _u: string, _e: number, _dev: string, ct: Uint8Array) => ct,
        wasm_cloud_encrypt_delta: (_d: string, _u: string, _e: number, _dev: string, pt: Uint8Array) => pt,
        wasm_cloud_encrypt_object: (_d: string, _u: string, _e: number, _h: string, pt: Uint8Array) => pt,
        wasm_cloud_decrypt_object: (_d: string, _u: string, _e: number, hmac: string, ct: Uint8Array) => ct ?? new Uint8Array(hmac.length),
        wasm_cloud_zstd_raw_frame: (b: Uint8Array) => b,
        wasm_cloud_blinded_blob_hmac: vi.fn(),
        wasm_cloud_decrypt_blob: vi.fn(),
        wasm_cloud_encrypt_blob_framed: vi.fn(),
        wasm_cloud_encrypt_blob_chunk: vi.fn((_d: string, _u: string, _e: number, _h: string, _i: bigint, _f: boolean, pt: Uint8Array) => pt),
        wasm_cloud_setup_key: vi.fn(),
        wasm_cloud_unlock_key: vi.fn(),
    };
});

import { useLibraryStore, useRssStore, useSettingsStore, useVocabularyStore } from "../src/core/store";
import { webCloudSyncNow, webFetchAccountStatus } from "../src/core/lib/web-cloud-sync";

const STATE = "theorem-web-cloud-state:u1";
const DEK = "theorem_web_cloud_dek:u1";

describe("web cloud checkpoints and free-tier parity", () => {
    let checkpointBytes: Uint8Array | null = null;
    let activeCheckpointSeq = 0;
    let deltas: Array<{ seq: number; deviceId: string; payload: Uint8Array }> = [];
    let pushedEnvelopes: Array<Record<string, unknown>> = [];
    let blobPrepares = 0;
    let entitlement = { plan: "free", autoSync: false, blobQuotaBytes: 0 };

    beforeEach(() => {
        h.idb.clear();
        checkpointBytes = null;
        activeCheckpointSeq = 0;
        deltas = [];
        pushedEnvelopes = [];
        blobPrepares = 0;
        entitlement = { plan: "free", autoSync: false, blobQuotaBytes: 0 };
        getBookDataMock.mockClear();

        useLibraryStore.setState({ books: [], annotations: [], collections: [], deletionTombstones: [] });
        useRssStore.setState({ feeds: [], articles: [], deletionTombstones: [] });
        useVocabularyStore.setState({ vocabularyTerms: [] });
        const { settings, stats, settingsLastModifiedAt } = useSettingsStore.getInitialState();
        useSettingsStore.setState({ settings, stats, settingsLastModifiedAt });

        sessionStorage.setItem(DEK, JSON.stringify({ uid: "u1", keyEpoch: 1, dekB64: "ZGVr" }));

        vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith("/v1/me")) {
                return new Response(JSON.stringify({ uid: "u1", email: null, keyEpoch: 1, entitlement }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            }
            if (url.includes("/v1/sync/pull")) {
                const since = Number(new URL(url).searchParams.get("since"));
                const latestSeq = Math.max(activeCheckpointSeq, deltas.reduce((m, d) => Math.max(m, d.seq), 0));
                return new Response(
                    JSON.stringify({
                        keyEpoch: 1,
                        latestSeq,
                        activeCheckpointSeq,
                        checkpointDownloadUrl: checkpointBytes ? "https://r2/cp-latest" : null,
                        serverTimeMs: Date.now(),
                        deltas: deltas
                            .filter((d) => d.seq > Math.max(since, activeCheckpointSeq))
                            .map((d) => ({ seq: d.seq, deviceId: d.deviceId, sizeBytes: d.payload.byteLength, downloadUrl: `https://r2/d/${d.seq}` })),
                    }),
                    { status: 200, headers: { "Content-Type": "application/json" } },
                );
            }
            if (url === "https://r2/cp-latest" && checkpointBytes) {
                return new Response(Buffer.from(checkpointBytes), { status: 200 });
            }
            if (url.startsWith("https://r2/d/")) {
                const seq = Number(url.slice("https://r2/d/".length));
                const d = deltas.find((x) => x.seq === seq);
                if (d) return new Response(Buffer.from(d.payload), { status: 200 });
            }
            if (url.endsWith("/v1/sync/blobs/prepare")) {
                blobPrepares += 1;
                return new Response(JSON.stringify({ alreadyExists: true }), { status: 200 });
            }
            if (url.endsWith("/v1/sync/push/prepare")) {
                return new Response(
                    JSON.stringify({
                        reservationId: "r1",
                        deltaTarget: { key: "delta", uploadUrl: "https://r2/upload-delta" },
                        objectTargets: [],
                    }),
                    { status: 200, headers: { "Content-Type": "application/json" } },
                );
            }
            if (url === "https://r2/upload-delta") {
                const body = init?.body as Uint8Array;
                pushedEnvelopes.push(JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>);
                return new Response(null, { status: 200 });
            }
            if (url.endsWith("/v1/sync/push/commit")) {
                return new Response(
                    JSON.stringify({ seq: Math.max(activeCheckpointSeq, deltas.length) + 1, keyEpoch: 1, serverTimeMs: Date.now() }),
                    { status: 200, headers: { "Content-Type": "application/json" } },
                );
            }
            return new Response(JSON.stringify({ title: "not found" }), { status: 404 });
        });
    });

    it("decrypts and merges compacted checkpoints followed by subsequent deltas", async () => {
        activeCheckpointSeq = 5;
        checkpointBytes = new TextEncoder().encode(
            JSON.stringify({
                formatVersion: 1,
                protocol: 6,
                uid: "u1",
                deviceId: "checkpoint",
                keyEpoch: 1,
                sentAtMs: Date.now(),
                entries: {
                    "book:b1": JSON.stringify({
                        id: "b1", title: "From Checkpoint", author: "A", format: "epub",
                        addedAt: "2026-01-01T00:00:00.000Z", progress: 0.25, tags: [], isFavorite: false, readingTime: 0,
                    }),
                },
                externalObjects: {},
                deletedKeys: [],
            }),
        );
        deltas.push({
            seq: 6,
            deviceId: "desktop",
            payload: new TextEncoder().encode(
                JSON.stringify({
                    formatVersion: 1,
                    protocol: 6,
                    uid: "u1",
                    deviceId: "desktop",
                    keyEpoch: 1,
                    sentAtMs: Date.now(),
                    entries: {
                        "book:b2": JSON.stringify({
                            id: "b2", title: "Post-Checkpoint Delta", author: "B", format: "pdf",
                            addedAt: "2026-01-02T00:00:00.000Z", progress: 0.5, tags: [], isFavorite: false, readingTime: 0,
                        }),
                    },
                    externalObjects: {},
                    deletedKeys: [],
                }),
            ),
        });

        const outcome = await webCloudSyncNow();
        expect(outcome.lastCloudSeq).toBe(6);
        expect(useLibraryStore.getState().getBook("b1")?.title).toBe("From Checkpoint");
        expect(useLibraryStore.getState().getBook("b2")?.title).toBe("Post-Checkpoint Delta");
        expect((h.idb.get(STATE) as { lastCloudSeq: number }).lastCloudSeq).toBe(6);
    });

    it("rejects tampered checkpoint owned by another uid without advancing seq", async () => {
        activeCheckpointSeq = 3;
        checkpointBytes = new TextEncoder().encode(
            JSON.stringify({
                formatVersion: 1,
                protocol: 6,
                uid: "wrong-user",
                deviceId: "checkpoint",
                keyEpoch: 1,
                sentAtMs: Date.now(),
                entries: {},
                externalObjects: {},
                deletedKeys: [],
            }),
        );

        await expect(webCloudSyncNow()).rejects.toThrow(/checkpoint/i);
        expect((h.idb.get(STATE) as { lastCloudSeq: number } | undefined)?.lastCloudSeq ?? 0).toBe(0);
    });

    it("pushes metadata changes for syncedWithoutFile books on Free tier without probing blob uploads", async () => {
        const status = await webFetchAccountStatus();
        expect(status.blobQuotaBytes).toBe(0);
        expect(status.autoSync).toBe(false);

        useLibraryStore.setState({
            books: [
                {
                    id: "b-free",
                    title: "Updated On Web",
                    author: "Author",
                    format: "epub",
                    filePath: "",
                    fileSize: 0,
                    addedAt: new Date("2026-01-01T00:00:00.000Z"),
                    progress: 0.8,
                    lastReadAt: new Date("2026-06-01T00:00:00.000Z"),
                    tags: ["classic"],
                    isFavorite: true,
                    readingTime: 10,
                    syncedWithoutFile: true,
                } as Book,
            ],
        });

        await webCloudSyncNow();
        expect(blobPrepares).toBe(0);
        expect(getBookDataMock).not.toHaveBeenCalled();
        expect(pushedEnvelopes).toHaveLength(1);
        const entries = pushedEnvelopes[0].entries as Record<string, string>;
        expect(entries["book:b-free"]).toBeDefined();
        const pushedBook = JSON.parse(entries["book:b-free"]) as { title: string; progress: number };
        expect(pushedBook.title).toBe("Updated On Web");
        expect(pushedBook.progress).toBe(0.8);
    });

    it("streams >2 MiB books via wasm_cloud_encrypt_blob_chunk without bumping metadataUpdatedAt and surfaces HTTP 429 rate_limited", async () => {
        entitlement = { plan: "pro", autoSync: true, blobQuotaBytes: 100 * 1024 * 1024 };
        const fiveMiB = new Uint8Array(5 * 1024 * 1024);
        fiveMiB[0] = 0x50;
        fiveMiB[fiveMiB.length - 1] = 0x4b;
        getBookDataMock.mockResolvedValueOnce(fiveMiB.buffer);
        const originalUpdatedAt = "2026-01-01T00:00:00.000Z";
        useLibraryStore.setState({
            books: [
                {
                    id: "b-big",
                    title: "Chunked Book",
                    author: "Author",
                    format: "epub",
                    filePath: "browser://b-big.epub",
                    storagePath: "browser://b-big.epub",
                    fileSize: fiveMiB.byteLength,
                    addedAt: new Date("2026-01-01T00:00:00.000Z"),
                    metadataUpdatedAt: originalUpdatedAt,
                    progress: 0,
                    tags: [],
                    isFavorite: false,
                    readingTime: 0,
                    syncedWithoutFile: false,
                } as Book,
            ],
        });

        await webCloudSyncNow();
        const wasm = await import("../src/core/wasm/theorem_core.js");
        expect(wasm.wasm_cloud_encrypt_blob_chunk).toHaveBeenCalledTimes(3);
        expect(useLibraryStore.getState().getBook("b-big")?.metadataUpdatedAt).toBe(originalUpdatedAt);
        expect(blobPrepares).toBe(1);

        // HTTP 429 on push prepare must surface a rate_limited CloudSyncError.
        vi.stubGlobal("fetch", async (input: string) => {
            const url = String(input);
            if (url.endsWith("/v1/me")) {
                return new Response(JSON.stringify({ uid: "u1", email: null, keyEpoch: 1, entitlement }), { status: 200 });
            }
            if (url.includes("/v1/sync/pull")) {
                return new Response(JSON.stringify({ keyEpoch: 1, latestSeq: 0, deltas: [], serverTimeMs: Date.now() }), { status: 200 });
            }
            if (url.endsWith("/v1/sync/push/prepare")) {
                return new Response(JSON.stringify({ code: "rate_limited", title: "Free daily limit reached" }), { status: 429 });
            }
            return new Response("not found", { status: 404 });
        });
        useLibraryStore.getState().updateBook("b-big", { title: "Trigger Push" });
        await expect(webCloudSyncNow()).rejects.toMatchObject({ kind: "rate_limited" });
    });
});
