// @vitest-environment jsdom
/** Sync rounds say what they do, stop when cancelled and never look busy forever (#241). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/core/types";

type Handler = (event: { payload: unknown }) => void;
const listeners = new Map<string, Set<Handler>>();
function emit(name: string, payload: unknown): void {
    for (const h of [...(listeners.get(name) ?? [])]) h({ payload });
}
interface ListenGate {
    name: string;
    reached: Promise<void>;
    arrive: () => void;
    release: () => void;
    released: Promise<void>;
}
let listenGate: ListenGate | null = null;
function pauseListen(name: string): ListenGate {
    let arrive = () => {};
    let release = () => {};
    const reached = new Promise<void>((resolve) => { arrive = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const gate = { name, reached, arrive, release, released };
    listenGate = gate;
    return gate;
}
vi.mock("@tauri-apps/api/event", () => ({
    listen: async (name: string, cb: Handler) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(cb);
        const gate = listenGate;
        if (gate && gate.name === name) {
            listenGate = null;
            gate.arrive();
            await gate.released;
        }
        return () => { listeners.get(name)?.delete(cb); };
    },
}));

type IpcHandler = (args?: Record<string, unknown>) => unknown;
let ipc: Record<string, IpcHandler> = {};
const calls: string[] = [];
const invocations: Array<{ command: string; args?: Record<string, unknown> }> = [];
vi.mock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
        calls.push(cmd);
        invocations.push({ command: cmd, args });
        if (ipc[cmd]) return ipc[cmd](args);
        return cmd === "sqlite_get_kv" ? "true" : null;
    }),
    convertFileSrc: (p: string) => p,
}));

const devices = [
    { deviceId: "dev-1", irohNodeId: "node-1" },
    { deviceId: "dev-2", irohNodeId: "node-2" },
];
vi.mock("../src/core/lib/device-sync", () => ({
    irohStart: async () => undefined,
    getPairedDevices: async () => devices,
    downloadBookFile: async () => "/books/b.epub",
}));
vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => true,
}));

let orch: typeof import("../src/core/lib/sync-orchestrator");
let stores: typeof import("../src/core/store");
const ui = () => stores.useUIStore.getState();

const cloudReport = (extra: object = {}) => ({
    pulledDeltas: 0, mergedEntries: 0, pushedSeq: null, lastCloudSeq: 0, pulledEntries: {}, ...extra,
});
const pulledBook = (id: string) => ({
    [`book:${id}`]: JSON.stringify({
        id, title: id, author: "a", format: "epub", filePath: `/b/${id}`, fileSize: 1,
        addedAt: "2026-01-01T00:00:00.000Z", progress: 0, tags: [], isFavorite: false, readingTime: 0,
    } satisfies Record<keyof Pick<Book, "id" | "title">, unknown> & Record<string, unknown>),
});

beforeEach(async () => {
    vi.resetModules();
    listeners.clear();
    listenGate = null;
    ipc = {};
    calls.length = 0;
    invocations.length = 0;
    stores = await import("../src/core/store");
    orch = await import("../src/core/lib/sync-orchestrator");
    for (const s of [stores.useLibraryStore, stores.useSettingsStore, stores.useVocabularyStore, stores.useRssStore]) {
        vi.spyOn(s.persist, "hasHydrated").mockReturnValue(true);
    }
    stores.useLibraryStore.setState({ books: [], annotations: [], collections: [], deletionTombstones: [] });
    ui().setDeviceSyncStatus("idle");
    vi.useFakeTimers();
});

afterEach(() => {
    orch.stopAutoSync();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("a device round", () => {
    it("counts what it received", async () => {
        const round = orch.runDeviceSync("dev-1");
        await vi.advanceTimersByTimeAsync(1_000);
        emit("docs-entry-batch", { entries: [{ key: "x", value: "1" }, { key: "y", value: "2" }] });
        expect(ui().deviceSyncMessage).toContain("2 so far");
        emit("docs-sync-finished", { peer: "node-1", synced: true });
        await vi.advanceTimersByTimeAsync(60_000);
        expect((await round).success).toBe(true);
    });

    it("ends at once when cancelled while it waits, with the devices after it", async () => {
        ipc.sync_probe_device = () => true;
        const rounds = orch.syncAllPairedDevices();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(ui().deviceSyncStatus).toBe("syncing");

        orch.cancelRunningSync();
        await vi.advanceTimersByTimeAsync(0);
        expect((await rounds).map((r) => r.error)).toEqual(["Sync cancelled"]);
        expect(ui().deviceSyncStatus).toBe("idle");
        expect(calls.filter((c) => c === "docs_sync_now")).toHaveLength(1);
        expect(listeners.get("docs-sync-finished")?.size).toBe(0);
    });

    it("ends when cancelled while the engine does not answer", async () => {
        ipc.docs_sync_now = () => new Promise(() => {});
        const round = orch.runDeviceSync("dev-1");
        await vi.advanceTimersByTimeAsync(1_000);
        orch.cancelRunningSync();
        await vi.advanceTimersByTimeAsync(0);
        expect((await round).error).toBe("Sync cancelled");
    });

    it("does not start docs sync when cancelled while listeners are being set up", async () => {
        const gate = pauseListen("docs-sync-activity");
        const round = orch.runDeviceSync("dev-1");
        await vi.advanceTimersByTimeAsync(1_000);
        await gate.reached;
        expect(calls).not.toContain("docs_sync_now");

        orch.cancelRunningSync();
        gate.release();
        await vi.advanceTimersByTimeAsync(0);
        expect((await round).error).toBe("Sync cancelled");
        expect(calls).not.toContain("docs_sync_now");
        expect(listeners.get("docs-sync-finished")?.size ?? 0).toBe(0);
    });

    it("gives up on a peer that answers but never syncs", async () => {
        ipc.sync_probe_device = () => true;
        const round = orch.runDeviceSync("dev-1");
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(ui().deviceSyncStatus).toBe("syncing");
        expect(ui().deviceSyncMessage).toMatch(/Waiting for the other device.* min/);
        await vi.advanceTimersByTimeAsync(8 * 60_000);
        expect((await round).error).toContain("stuck");
        expect(ui().deviceSyncStatus).toBe("error");
    });
});

describe("a cloud round", () => {
    it("does not invoke or cancel native sync when cancelled before it starts", async () => {
        const round = orch.runCloudSync();
        orch.cancelRunningSync();
        await vi.advanceTimersByTimeAsync(100);
        expect((await round).error).toBe("Sync cancelled");
        expect(invocations.some((call) => call.command === "cloud_sync_now")).toBe(false);
        expect(invocations.some((call) => call.command === "cloud_sync_cancel")).toBe(false);
    });

    it("shows its phase and count", async () => {
        let finish: (report: unknown) => void = () => {};
        ipc.cloud_sync_now = () => new Promise((resolve) => { finish = resolve; });
        const round = orch.runCloudSync();
        await vi.advanceTimersByTimeAsync(100);
        emit("cloud-sync-progress", { phase: "uploadingBooks", done: 3, total: 12 });
        expect(ui().deviceSyncMessage).toBe("Uploading books 3 of 12...");
        finish(cloudReport());
        await vi.advanceTimersByTimeAsync(100);
        expect((await round).success).toBe(true);
        expect(ui().deviceSyncStatus).toBe("synced");
    });

    it("cancels the native round, keeps what it pulled and ignores late progress", async () => {
        let finish: (report: unknown) => void = () => {};
        ipc.cloud_sync_now = () => new Promise((resolve) => { finish = resolve; });
        ipc.cloud_sync_cancel = () => {
            emit("cloud-sync-progress", { phase: "pushing", done: 0, total: 0 });
            finish(cloudReport({ cancelled: true, pulledEntries: pulledBook("kept") }));
            return null;
        };
        const round = orch.runCloudSync();
        await vi.advanceTimersByTimeAsync(100);
        orch.cancelRunningSync();
        expect(ui().deviceSyncStatus).toBe("idle");
        await vi.advanceTimersByTimeAsync(100);
        expect((await round).error).toBe("Sync cancelled");
        expect(ui().deviceSyncStatus).toBe("idle");
        expect(stores.useLibraryStore.getState().getBook("kept")).toBeDefined();
        const started = invocations.find((call) => call.command === "cloud_sync_now");
        const cancelled = invocations.find((call) => call.command === "cloud_sync_cancel");
        expect(started?.args?.roundId).toEqual(expect.any(String));
        expect(cancelled?.args?.roundId).toBe(started?.args?.roundId);
    });

    it("applies what it pulled before a failure and says what failed", async () => {
        ipc.cloud_sync_now = () => cloudReport({
            pulledEntries: pulledBook("kept"),
            failure: { kind: "rate_limited", message: "Cloud error (HTTP 429)" },
        });
        const round = orch.runCloudSync();
        await vi.advanceTimersByTimeAsync(100);
        expect((await round).error).toContain("Too many sync updates");
        expect(ui().deviceSyncStatus).toBe("error");
        expect(stores.useLibraryStore.getState().getBook("kept")).toBeDefined();
    });
});
