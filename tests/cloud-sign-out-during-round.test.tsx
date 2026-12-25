// @vitest-environment jsdom
/** Suspect 6: Sign out while a background Cloud Sync round runs. */
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../src/core/lib/env", async (o) => ({ ...(await o<typeof import("../src/core/lib/env")>()), isTauri: () => true, isMobile: () => false }));

import { CloudSyncSection } from "../src/features/settings/CloudSyncSection";
import { runCloudSync } from "../src/core/lib/sync-orchestrator";
import { useUIStore } from "../src/core/store";
import { flush, render, unmountAll } from "./helpers/opds-browser-harness";

afterEach(() => unmountAll());

it("signing out stops the running round and leaves no 'synced' status behind", async () => {
    let signedIn = true;
    let endRound!: (v: unknown) => void;
    const calls: string[] = [];
    h.invoke.mockImplementation(async (cmd: string) => {
        if (cmd.startsWith("cloud_")) calls.push(cmd);
        if (cmd === "cloud_auth_status") return { signedIn, uid: signedIn ? "u1" : null, email: null, keyEpoch: 1, keyUnlocked: signedIn, lastCloudSeq: 0, lastCloudSyncAt: null, apiOrigin: "" };
        if (cmd === "cloud_auth_logout") { signedIn = false; return null; }
        if (cmd === "cloud_sync_now") return new Promise((r) => { endRound = r; });
        return null;
    });
    render(<CloudSyncSection />);
    await flush();
    const round = runCloudSync(); // what auto-sync does
    await vi.waitFor(() => expect(calls).toContain("cloud_sync_now"));

    const button = [...document.querySelectorAll("button")].find((b) => /Sign out/.test(b.textContent ?? ""))!;
    expect(button.disabled).toBe(false);
    await act(async () => { button.click(); });
    await flush();
    expect(calls).toContain("cloud_auth_logout");

    const cancelSent = calls.includes("cloud_sync_cancel");
    await act(async () => { endRound({ pulledDeltas: 0, mergedEntries: 0, pushedSeq: null, lastCloudSeq: 5, cancelled: cancelSent }); await round; });
    expect({ cancelSent, status: useUIStore.getState().deviceSyncStatus }).toEqual({ cancelSent: true, status: "idle" });
});
