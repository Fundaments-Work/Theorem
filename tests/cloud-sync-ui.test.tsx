// @vitest-environment jsdom
/**
 * Lazy Cloud Sync Settings UI and distribution-channel gating tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";

const h = vi.hoisted(() => ({
    tauri: true,
    mobile: false,
    invoke: vi.fn(),
    openExternal: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => h.tauri,
    isMobile: () => h.mobile,
}));
vi.mock("../src/core/lib/open-external-url", () => ({
    openExternalUrl: h.openExternal,
}));

import { canShowExternalUpgradeLinks } from "../src/core/lib/distribution";
import { CloudSyncSection } from "../src/features/settings/CloudSyncSection";
import { flush, render, unmountAll } from "./helpers/opds-browser-harness";

describe("distribution channel gating", () => {
    it("allows portal account links on direct builds and hides them on play builds", () => {
        expect(canShowExternalUpgradeLinks("direct")).toBe(true);
        expect(canShowExternalUpgradeLinks("play")).toBe(false);
    });
});

describe("CloudSyncSection", () => {
    beforeEach(() => {
        h.invoke.mockReset();
        h.openExternal.mockReset();
    });

    afterEach(() => {
        unmountAll();
    });

    it("starts RFC 8628 device code flow when signed out and shows the user code", async () => {
        h.invoke.mockImplementation(async (cmd: string) => {
            if (cmd === "cloud_auth_status") {
                return {
                    signedIn: false,
                    uid: null,
                    email: null,
                    keyEpoch: 0,
                    keyUnlocked: false,
                    lastCloudSeq: 0,
                    lastCloudSyncAt: null,
                    apiOrigin: "https://api.theorem.fundaments.work",
                };
            }
            if (cmd === "cloud_auth_start_device_login") {
                return {
                    deviceCode: "dev_123",
                    userCode: "WXYZ-2345",
                    verificationUri: "https://theorem.fundaments.work/link?code=WXYZ-2345",
                    expiresIn: 600,
                    interval: 60,
                };
            }
            return null;
        });

        render(<CloudSyncSection />);
        await flush();

        const btn = Array.from(document.body.querySelectorAll("button")).find((b) =>
            b.textContent?.includes("Sign in to Cloud Sync"),
        );
        expect(btn).toBeTruthy();

        await act(async () => {
            btn!.click();
        });
        await flush();

        expect(document.body.textContent).toContain("WXYZ-2345");
        expect(h.invoke).toHaveBeenCalledWith("cloud_auth_start_device_login", {
            deviceName: "Theorem Desktop",
            platform: "desktop",
        });
    });

    it("shows unlocked sync controls and runs cloud_sync_now", async () => {
        h.invoke.mockImplementation(async (cmd: string) => {
            if (cmd === "cloud_auth_status") {
                return {
                    signedIn: true,
                    uid: "u_alice",
                    email: null,
                    keyEpoch: 1,
                    keyUnlocked: true,
                    lastCloudSeq: 4,
                    lastCloudSyncAt: new Date(Date.now() - 5 * 60_000)
                        .toISOString()
                        .replace(/Z$/, "710606Z"),
                    apiOrigin: "https://api.theorem.fundaments.work",
                };
            }
            if (cmd === "cloud_sync_now") {
                return {
                    pulledDeltas: 1,
                    mergedEntries: 3,
                    pushedSeq: 5,
                    lastCloudSeq: 5,
                };
            }
            return null;
        });

        render(<CloudSyncSection />);
        await flush();

        expect(document.body.textContent).toContain("Signed in");
        expect(document.body.textContent).not.toContain("u_alice");
        expect(document.body.textContent).toContain("Sync active");
        expect(document.body.textContent).toContain("Last synced 5m ago");
        expect(document.body.textContent).not.toContain("epoch");
        expect(document.body.textContent).not.toContain("seq");

        const syncBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
            b.textContent?.includes("Sync Now"),
        );
        await act(async () => {
            syncBtn!.click();
        });
        await flush();

        expect(h.invoke).toHaveBeenCalledWith("cloud_sync_now");
        expect(document.body.textContent).toContain("Cloud sync complete.");
        expect(document.body.textContent).not.toContain("pulled=");
        expect(document.body.textContent).not.toContain("pushedSeq");
    });

    it("keeps locked sync controls usable at narrow widths", async () => {
        h.invoke.mockImplementation(async (cmd: string) => {
            if (cmd === "cloud_auth_status") {
                return {
                    signedIn: true,
                    uid: "u_alice",
                    email: null,
                    keyEpoch: 1,
                    keyUnlocked: false,
                    lastCloudSeq: 0,
                    lastCloudSyncAt: null,
                    apiOrigin: "https://api.theorem.fundaments.work",
                };
            }
            return null;
        });

        render(<CloudSyncSection />);
        await flush();

        const passphraseToggle = Array.from(document.body.querySelectorAll("button")).find((button) =>
            button.textContent?.includes("Passphrase"),
        );
        const recoveryToggle = Array.from(document.body.querySelectorAll("button")).find((button) =>
            button.textContent?.includes("24 words"),
        );
        const passphraseInput = document.querySelector<HTMLInputElement>(
            'input[aria-label="Sync passphrase"]',
        );

        expect(passphraseToggle?.className).toContain("min-h-10");
        expect(recoveryToggle?.className).toContain("min-h-10");
        expect(passphraseInput?.className).toContain("w-full");
        expect(passphraseInput?.className).toContain("min-w-0");
        expect(document.body.textContent).not.toContain("u_alice");
    });
});
