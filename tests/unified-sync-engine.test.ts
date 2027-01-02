// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/core/types";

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

let cloudDelayMs = 0;
let cloudAutoSync: boolean | null = false;
let cloudShouldSucceed = true;
const cloudCalls: string[] = [];
const p2pCalls: string[] = [];
let pairedDevices: Array<{ deviceId: string; irohNodeId: string }> = [];

const ipcHandlers: Record<string, (args: Record<string, unknown>) => unknown> = {};

vi.mock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
        if (cmd === "cloud_auth_status") {
            return {
                signedIn: true,
                uid: "u1",
                email: "user@example.com",
                keyEpoch: 1,
                keyUnlocked: true,
                lastCloudSeq: 1,
                lastCloudSyncAt: null,
                apiOrigin: "https://sync.fundaments.work",
                autoSync: cloudAutoSync,
            };
        }
        if (cmd === "cloud_sync_now") {
            cloudCalls.push("cloud_sync_now");
            if (cloudDelayMs > 0) {
                await new Promise((r) => setTimeout(r, cloudDelayMs));
            }
            if (!cloudShouldSucceed) {
                throw { kind: "network", message: "Cloud unavailable" };
            }
            return {
                pulledDeltas: 0,
                mergedEntries: 0,
                pushedSeq: 2,
                lastCloudSeq: 2,
                pulledEntries: {},
                uploadedBlobHashes: {},
                cancelled: false,
                failure: null,
            };
        }
        if (cmd === "docs_sync_now") {
            p2pCalls.push(String(args.peerDeviceId));
        }
        const h = ipcHandlers[cmd];
        if (h) return h(args);
        if (cmd === "sqlite_get_kv") return "true";
        return null;
    }),
    convertFileSrc: (p: string) => p,
}));

vi.mock("../src/core/lib/device-sync", () => ({
    irohStart: async () => undefined,
    irohStop: async () => undefined,
    getPairedDevices: async () => pairedDevices,
    downloadBookFile: async () => "/cache/book.epub",
}));

vi.mock("../src/core/lib/env", async (orig) => ({
    ...(await orig<typeof import("../src/core/lib/env")>()),
    isTauri: () => true,
}));

const sampleBook = (id: string, extra: Partial<Book> = {}): Book =>
    ({
        id,
        title: id,
        author: "Author",
        format: "epub",
        filePath: `/b/${id}.epub`,
        fileSize: 100,
        addedAt: new Date("2026-01-01"),
        progress: 0,
        tags: [],
        isFavorite: false,
        readingTime: 0,
        ...extra,
    }) as Book;

describe("unified P2P + Cloud sync engine", () => {
    let orch: typeof import("../src/core/lib/sync-orchestrator");
    let stores: typeof import("../src/core/store");
    let runtime: typeof import("../src/core/lib/sync-runtime-state");

    beforeEach(async () => {
        vi.resetModules();
        listeners.clear();
        cloudDelayMs = 0;
        cloudAutoSync = false;
        cloudShouldSucceed = true;
        cloudCalls.length = 0;
        p2pCalls.length = 0;
        pairedDevices = [];
        for (const k of Object.keys(ipcHandlers)) delete ipcHandlers[k];

        stores = await import("../src/core/store");
        runtime = await import("../src/core/lib/sync-runtime-state");
        orch = await import("../src/core/lib/sync-orchestrator");
        for (const s of [stores.useLibraryStore, stores.useSettingsStore, stores.useVocabularyStore, stores.useRssStore]) {
            vi.spyOn(s.persist, "hasHydrated").mockReturnValue(true);
        }
        stores.useLibraryStore.setState({ books: [sampleBook("b1")], annotations: [], collections: [], deletionTombstones: [] });
        stores.useUIStore.getState().setDeviceSyncStatus("idle");
    });

    afterEach(() => {
        orch.cancelRunningSync();
        orch.stopAutoSync();
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("runs Cloud Sync concurrently without waiting for an offline P2P peer to time out", async () => {
        vi.useFakeTimers();
        pairedDevices = [{ deviceId: "offline-peer", irohNodeId: "node-offline" }];

        let settled = false;
        const p = orch.syncAllPairedDevices(["offline-peer"], false);
        void p.then(() => { settled = true; });

        // Cloud runs immediately while the offline P2P peer is still waiting on its 30s+ timeout.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(p2pCalls).toEqual(["offline-peer"]);
        await vi.waitFor(() => expect(cloudCalls).toEqual(["cloud_sync_now"]));
        expect(settled).toBe(false);

        // Once the offline P2P peer finishes timing out, overall status stays synced (not red error)
        // because Cloud succeeded.
        await vi.advanceTimersByTimeAsync(65_000);
        const results = await p;
        expect(results).toHaveLength(2);
        expect(results[0].success).toBe(false);
        expect(results[1].success).toBe(true);
        expect(stores.useUIStore.getState().deviceSyncStatus).toBe("synced");
    });

    it("runs P2P auto-sync cleanly even when Cloud Sync autoSync is disabled (Free tier)", async () => {
        vi.useFakeTimers();
        cloudAutoSync = false;
        pairedDevices = [{ deviceId: "dev-1", irohNodeId: "node-1" }];
        ipcHandlers.docs_sync_now = () => {
            emit("docs-sync-finished", { peer: "node-1", synced: true, received: 0, sent: 1 });
            emit("docs-pending-content-ready", { remaining_count: 0 });
            return null;
        };

        const cur = stores.useSettingsStore.getState().settings;
        stores.useSettingsStore.setState({
            settings: { ...cur, deviceSync: { ...cur.deviceSync, autoSyncEnabled: true } },
        });

        await orch.startAutoSync();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(p2pCalls).toContain("dev-1");
        expect(cloudCalls).toEqual([]);
        expect(runtime.syncRuntime.isMerging).toBe(false);
    });

    it("records incoming cover marker matching updated book state so provision does not echo it back", async () => {
        const { mergeIncomingData } = await import("../src/core/lib/sync-merge-engine");
        const { coverEntryKey, coverMarker } = await import("../src/core/lib/sync-covers");
        const dataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8=";
        ipcHandlers.sqlite_save_cover_image = () => dataUrl;

        stores.useLibraryStore.setState({
            books: [sampleBook("b1", { coverPath: "", coverUpdatedAt: "2026-01-01T00:00:00.000Z" })],
        });

        await mergeIncomingData({
            [coverEntryKey("b1")]: JSON.stringify({
                id: "b1",
                dataUrl,
                updatedAt: "2026-06-01T00:00:00.000Z",
            }),
        });

        const updatedBook = stores.useLibraryStore.getState().getBook("b1")!;
        expect(updatedBook.coverPath).toBe(dataUrl);
        expect(runtime.syncRuntime.provisionedValues.get(coverEntryKey("b1"))).toBe(
            runtime.fingerprint(coverMarker(updatedBook)),
        );
    });

    it("keeps p2pDirty set when Cloud succeeds while paired P2P peer is offline", async () => {
        vi.useFakeTimers();
        cloudAutoSync = true;
        pairedDevices = [{ deviceId: "offline-peer", irohNodeId: "node-offline" }];

        const cur = stores.useSettingsStore.getState().settings;
        stores.useSettingsStore.setState({
            settings: { ...cur, deviceSync: { ...cur.deviceSync, autoSyncEnabled: true } },
        });
        await orch.startAutoSync();

        // Advance past startup delay (5s) and offline peer timeout (65s).
        await vi.advanceTimersByTimeAsync(75_000);
        expect(cloudCalls).toEqual(["cloud_sync_now"]);
        expect(p2pCalls).toEqual(["offline-peer"]);
        expect(runtime.syncRuntime.cloudDirty).toBe(false);
        expect(runtime.syncRuntime.p2pDirty).toBe(true);
    });
});
