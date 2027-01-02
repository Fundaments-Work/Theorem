// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
    mockIsTauri: vi.fn(() => true),
    mockPairedDevices: vi.fn<() => Promise<Array<{ deviceId: string }>>>(async () => []),
    mockCloudStatus: vi.fn<
        () => Promise<{ signedIn: boolean; keyUnlocked: boolean; keyEpoch?: number; autoSync?: boolean | null }>
    >(async () => ({ signedIn: false, keyUnlocked: false, keyEpoch: 0, autoSync: null })),
    mockSyncAllPairedDevices: vi.fn<(...args: [string[], boolean]) => Promise<void>>(async () => undefined),
    mockWebStatus: vi.fn<
        () => Promise<{ signedIn: boolean; keyUnlocked: boolean; keyEpoch: number; autoSync?: boolean }>
    >(async () => ({ signedIn: false, keyUnlocked: false, keyEpoch: 0 })),
    mockWebSyncNow: vi.fn<() => Promise<void>>(async () => undefined),
}));

vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => h.mockIsTauri(),
}));

vi.mock("../src/core/lib/device-sync", () => ({
    getPairedDevices: () => h.mockPairedDevices(),
}));

vi.mock("../src/core/lib/cloud-sync", () => ({
    cloudAuthStatus: () => h.mockCloudStatus(),
}));

vi.mock("../src/core/lib/sync-orchestrator", () => ({
    syncAllPairedDevices: (ids: string[], includeCloud: boolean) =>
        h.mockSyncAllPairedDevices(ids, includeCloud),
    cancelRunningSync: vi.fn(),
}));

vi.mock("../src/core/lib/web-cloud-sync", () => ({
    webFetchAccountStatus: () => h.mockWebStatus(),
    webCloudSyncNow: () => h.mockWebSyncNow(),
}));

import {
    deriveSyncOverallSummary,
    FREE_DAILY_LIMIT_MESSAGE,
    syncService,
    type SyncServiceSnapshot,
} from "../src/core/services/SyncService";
import { SyncSummaryHeader } from "../src/features/settings/SyncSummaryHeader";
import { useUIStore } from "../src/core/store";

const baseP2P = (overrides: Partial<SyncServiceSnapshot["p2p"]> = {}): SyncServiceSnapshot["p2p"] => ({
    configured: false,
    status: "idle",
    actionRequired: "none",
    peerCount: 0,
    ...overrides,
});

const baseCloud = (overrides: Partial<SyncServiceSnapshot["cloud"]> = {}): SyncServiceSnapshot["cloud"] => ({
    configured: false,
    status: "idle",
    actionRequired: "none",
    signedIn: false,
    keyUnlocked: false,
    rateLimited: false,
    ...overrides,
});

describe("SyncService summary precedence & unified orchestration", () => {
    beforeEach(async () => {
        h.mockIsTauri.mockReturnValue(true);
        h.mockPairedDevices.mockReset().mockResolvedValue([]);
        h.mockCloudStatus
            .mockReset()
            .mockResolvedValue({ signedIn: false, keyUnlocked: false, keyEpoch: 0, autoSync: null });
        h.mockSyncAllPairedDevices.mockReset().mockResolvedValue(undefined);
        h.mockWebStatus.mockReset().mockResolvedValue({ signedIn: false, keyUnlocked: false, keyEpoch: 0 });
        h.mockWebSyncNow.mockReset().mockResolvedValue(undefined);
        useUIStore.getState().setDeviceSyncStatus("idle");
        document.body.innerHTML = "";
        await syncService.refresh();
    });

    it("enforces deterministic summary precedence: syncing > actionRequired > partialError > synced > idle", () => {
        expect(deriveSyncOverallSummary(baseP2P(), baseCloud()).overall).toBe("idle");
        expect(
            deriveSyncOverallSummary(baseP2P({ configured: true, peerCount: 1, status: "synced" }), baseCloud())
                .overall,
        ).toBe("synced");
        expect(
            deriveSyncOverallSummary(baseP2P({ status: "synced" }), baseCloud({ status: "error", message: "timeout" }))
                .overall,
        ).toBe("partialError");
        expect(
            deriveSyncOverallSummary(
                baseP2P({ status: "error" }),
                baseCloud({ configured: true, signedIn: true, actionRequired: "locked" }),
            ).overall,
        ).toBe("actionRequired");
        expect(
            deriveSyncOverallSummary(
                baseP2P({ status: "syncing" }),
                baseCloud({ actionRequired: "locked" }),
            ).overall,
        ).toBe("syncing");
    });

    it("surfaces Free 30/day rate limit explicitly while keeping P2P active", async () => {
        h.mockPairedDevices.mockResolvedValue([{ deviceId: "peer-1" }]);
        h.mockCloudStatus.mockResolvedValue({ signedIn: true, keyUnlocked: true, keyEpoch: 1, autoSync: false });
        h.mockSyncAllPairedDevices.mockRejectedValueOnce({
            kind: "rate_limited",
            message: "HTTP 429 Too Many Requests",
        });

        const snap = await syncService.syncNow();
        expect(snap.overall).toBe("actionRequired");
        expect(snap.actionRequired).toBe("rate_limited");
        expect(snap.cloud.rateLimited).toBe(true);
        expect(snap.statusMessage).toBe(FREE_DAILY_LIMIT_MESSAGE);

        const host = document.createElement("div");
        document.body.appendChild(host);
        const root = createRoot(host);
        await act(async () => root.render(createElement(SyncSummaryHeader)));
        expect(document.body.textContent).toContain("Free daily Cloud sync limit reached (30/day)");
        act(() => root.unmount());
    });

    it("opens setup when neither P2P nor unlocked Cloud is configured", async () => {
        const onNeedSetup = vi.fn();
        await syncService.syncNow({ onNeedSetup });
        expect(onNeedSetup).toHaveBeenCalledTimes(1);
        expect(h.mockSyncAllPairedDevices).not.toHaveBeenCalled();
    });

    it("shows Not set up and disables Sync Now when neither transport is configured", async () => {
        const host = document.createElement("div");
        document.body.appendChild(host);
        const root = createRoot(host);
        await act(async () => root.render(createElement(SyncSummaryHeader)));
        expect(host.textContent).toContain("Not set up");
        const syncButton = Array.from(host.querySelectorAll("button")).find((b) =>
            b.textContent?.includes("Sync Now"),
        );
        expect(syncButton?.disabled).toBe(true);
        act(() => root.unmount());
    });
});
