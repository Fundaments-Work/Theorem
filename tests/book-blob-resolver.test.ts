// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/core/types";

let mockIsTauri = true;
let pairedDevices: Array<{ deviceId: string; irohNodeId: string }> = [];
const downloadBookFile = vi.fn<(...args: [string, string]) => Promise<string>>();
const probePairedDevice = vi.fn<(deviceId: string) => Promise<boolean>>();
const cloudAuthStatus = vi.fn<() => Promise<{ signedIn: boolean; keyUnlocked: boolean; autoSync: boolean | null }>>();
const cloudBookBlobStatus = vi.fn<(bookId: string) => Promise<string | null>>();
const cloudDownloadBook = vi.fn<(bookId: string) => Promise<string>>();
const webDownloadBookOnDemand = vi.fn<(bookId: string) => Promise<boolean>>();
const webBookBlobStatus = vi.fn<(bookId: string) => Promise<string | null>>();

vi.mock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async () => null),
    convertFileSrc: (p: string) => p,
}));

vi.mock("@tauri-apps/api/event", () => ({
    listen: async () => () => {},
}));

vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => mockIsTauri,
}));

vi.mock("../src/core/lib/sqlite-storage", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/sqlite-storage")>()),
    sqliteRegisterMaterializedBook: vi.fn(async () => undefined),
}));

vi.mock("../src/core/lib/device-sync", () => ({
    getPairedDevices: async () => pairedDevices,
    downloadBookFile: (peerId: string, bookId: string) => downloadBookFile(peerId, bookId),
    probePairedDevice: (peerId: string) => probePairedDevice(peerId),
}));

vi.mock("../src/core/lib/cloud-sync", () => ({
    cloudAuthStatus: () => cloudAuthStatus(),
    cloudBookBlobStatus: (bookId: string) => cloudBookBlobStatus(bookId),
    cloudDownloadBook: (bookId: string) => cloudDownloadBook(bookId),
}));

vi.mock("../src/core/lib/web-cloud-sync", () => ({
    webDownloadBookOnDemand: (bookId: string) => webDownloadBookOnDemand(bookId),
    webBookBlobStatus: (bookId: string) => webBookBlobStatus(bookId),
}));

const makeBook = (id: string, extra: Partial<Book> = {}): Book =>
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
        syncedWithoutFile: true,
        ...extra,
    }) as Book;

describe("BookBlobResolver", () => {
    let resolver: typeof import("../src/core/lib/book-blob-resolver");
    let stores: typeof import("../src/core/store");
    let runtime: typeof import("../src/core/lib/sync-runtime-state");

    beforeEach(async () => {
        vi.resetModules();
        mockIsTauri = true;
        pairedDevices = [];
        downloadBookFile.mockReset();
        probePairedDevice.mockReset();
        cloudAuthStatus.mockReset();
        cloudBookBlobStatus.mockReset();
        cloudDownloadBook.mockReset();
        webDownloadBookOnDemand.mockReset();
        webBookBlobStatus.mockReset();

        probePairedDevice.mockResolvedValue(true);
        cloudAuthStatus.mockResolvedValue({ signedIn: false, keyUnlocked: false, autoSync: null });
        cloudBookBlobStatus.mockResolvedValue(null);
        webBookBlobStatus.mockResolvedValue(null);

        stores = await import("../src/core/store");
        runtime = await import("../src/core/lib/sync-runtime-state");
        resolver = await import("../src/core/lib/book-blob-resolver");

        runtime.syncRuntime.cancelGeneration = 0;
        runtime.syncRuntime.lastSyncPeerId = undefined;
        runtime.syncRuntime.isMerging = false;
        stores.useLibraryStore.setState({
            books: [makeBook("b1", { blobHash: "a".repeat(64) })],
            annotations: [],
            collections: [],
            deletionTombstones: [],
        });
        stores.useUIStore.getState().setDownloadingBook(undefined);
        stores.useUIStore.getState().setDeviceSyncStatus("idle");
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("coalesces concurrent resolveBookBlob calls for the same bookId onto a single transfer", async () => {
        pairedDevices = [{ deviceId: "peer-1", irohNodeId: "node-1" }];
        let resolveTransfer!: (path: string) => void;
        downloadBookFile.mockImplementation(
            () =>
                new Promise<string>((res) => {
                    resolveTransfer = res;
                }),
        );

        const p1 = resolver.resolveBookBlob("b1");
        const p2 = resolver.resolveBookBlob("b1");
        await vi.waitFor(() => expect(downloadBookFile).toHaveBeenCalledTimes(1));

        resolveTransfer("/cache/b1.book");
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toEqual({ ok: true, source: "p2p", localPath: "/cache/b1.book" });
        expect(r2).toEqual({ ok: true, source: "p2p", localPath: "/cache/b1.book" });
        expect(cloudDownloadBook).not.toHaveBeenCalled();
        expect(stores.useLibraryStore.getState().getBook("b1")?.syncedWithoutFile).toBe(false);
    });

    it("starts Cloud fallback after p2pHeadStartMs when paired peer stalls", async () => {
        vi.useFakeTimers();
        pairedDevices = [{ deviceId: "slow-peer", irohNodeId: "node-slow" }];
        cloudAuthStatus.mockResolvedValue({ signedIn: true, keyUnlocked: true, autoSync: false });
        downloadBookFile.mockImplementation(() => new Promise<string>(() => {}));
        cloudDownloadBook.mockResolvedValue("/cache/cloud-b1.book");

        const pending = resolver.resolveBookBlob("b1", { p2pHeadStartMs: 100 });
        await vi.advanceTimersByTimeAsync(150);

        const result = await pending;
        expect(result).toEqual({ ok: true, source: "cloud", localPath: "/cache/cloud-b1.book" });
        expect(cloudDownloadBook).toHaveBeenCalledWith("b1");
        expect(stores.useUIStore.getState().downloadingBookId).toBeUndefined();
    });

    it("returns typed key_locked error when Cloud is signed in with a locked key and no peers exist", async () => {
        cloudAuthStatus.mockResolvedValue({ signedIn: true, keyUnlocked: false, autoSync: false });

        const result = await resolver.resolveBookBlob("b1");
        expect(result.ok).toBe(false);
        expect(result.error?.code).toBe("key_locked");
        expect(result.error?.message).toContain("Cloud Sync key is locked");
    });

    it("returns typed blob_missing / quota_exceeded errors from Cloud rejection", async () => {
        cloudAuthStatus.mockResolvedValue({ signedIn: true, keyUnlocked: true, autoSync: true });
        cloudDownloadBook.mockRejectedValueOnce({ kind: "notFound", message: "no cloud blob hash recorded" });

        const missing = await resolver.resolveBookBlob("b1");
        expect(missing.ok).toBe(false);
        expect(missing.error?.code).toBe("blob_missing");

        cloudDownloadBook.mockRejectedValueOnce({ kind: "quotaExceeded", message: "quota exceeded" });
        const quota = await resolver.resolveBookBlob("b1");
        expect(quota.ok).toBe(false);
        expect(quota.error?.code).toBe("quota_exceeded");
    });

    it("purges book and returns book_deleted when a peer reports PEER_BOOK_DELETED", async () => {
        pairedDevices = [{ deviceId: "peer-1", irohNodeId: "node-1" }];
        cloudAuthStatus.mockResolvedValue({ signedIn: true, keyUnlocked: true, autoSync: true });
        downloadBookFile.mockRejectedValueOnce(new Error("PEER_BOOK_DELETED"));
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});

        const res = await resolver.resolveBookBlob("b1");
        expect(res.ok).toBe(false);
        expect(res.error?.code).toBe("book_deleted");
        expect(cloudDownloadBook).not.toHaveBeenCalled();
        expect(stores.useLibraryStore.getState().getBook("b1")).toBeUndefined();
    });

    it("classifies locked key errors in browser mode", async () => {
        mockIsTauri = false;
        webDownloadBookOnDemand.mockRejectedValueOnce(
            new Error("Unlock your Cloud Sync key in Settings -> Devices to open this book."),
        );

        const res = await resolver.resolveBookBlob("b1");
        expect(res.ok).toBe(false);
        expect(res.error?.code).toBe("key_locked");
    });

    it("fails fast on unreachable P2P peers after bounded probe and falls back to Cloud", async () => {
        pairedDevices = [{ deviceId: "offline-peer", irohNodeId: "node-off" }];
        probePairedDevice.mockResolvedValueOnce(false);
        cloudAuthStatus.mockResolvedValue({ signedIn: true, keyUnlocked: true, autoSync: false });
        cloudDownloadBook.mockResolvedValue("/cache/cloud-b1.book");

        const res = await resolver.resolveBookBlob("b1");
        expect(res).toEqual({ ok: true, source: "cloud", localPath: "/cache/cloud-b1.book" });
        expect(downloadBookFile).not.toHaveBeenCalled();
    });

    it("ignores stale PEER_BOOK_DELETED when Cloud explicitly holds a ready blob and reports quota_blocked", async () => {
        pairedDevices = [{ deviceId: "peer-1", irohNodeId: "node-1" }];
        cloudAuthStatus.mockResolvedValue({ signedIn: true, keyUnlocked: true, autoSync: false });
        cloudBookBlobStatus.mockResolvedValue("ready");
        downloadBookFile.mockRejectedValueOnce(new Error("PEER_BOOK_DELETED"));
        cloudDownloadBook.mockResolvedValue("/cache/cloud-b1.book");
        vi.spyOn(console, "error").mockImplementation(() => {});

        const recovered = await resolver.resolveBookBlob("b1");
        expect(recovered).toEqual({ ok: true, source: "cloud", localPath: "/cache/cloud-b1.book" });
        expect(stores.useLibraryStore.getState().getBook("b1")).toBeDefined();

        pairedDevices = [];
        cloudBookBlobStatus.mockResolvedValue("quota_blocked");
        const quotaRes = await resolver.resolveBookBlob("b1");
        expect(quotaRes.ok).toBe(false);
        expect(quotaRes.error?.code).toBe("quota_exceeded");
    });
});
