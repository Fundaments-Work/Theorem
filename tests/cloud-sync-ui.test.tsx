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

        expect(h.invoke).toHaveBeenCalledWith("cloud_sync_now", {
            roundId: expect.any(String),
        });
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

describe("an account that already has a sync key (#240)", () => {
    const status = (extra: object = {}) => ({
        signedIn: true, uid: "u_alice", email: null, keyEpoch: 0, keyUnlocked: false,
        lastCloudSeq: 0, lastCloudSyncAt: null, apiOrigin: "https://api.theorem.fundaments.work",
        ...extra,
    });
    const button = (label: string) =>
        Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.includes(label));
    const passphraseInput = () =>
        document.querySelector<HTMLInputElement>('input[aria-label="Sync passphrase"]');
    const click = async (label: string) => {
        await act(async () => button(label)!.click());
        await flush();
    };
    const setupCalls = () => h.invoke.mock.calls.filter(([cmd]) => cmd === "cloud_key_setup");

    beforeEach(() => h.invoke.mockReset());
    afterEach(() => {
        vi.useRealTimers();
        unmountAll();
    });

    it.each([["desktop", false], ["Android", true]])("offers unlock and reset on %s", async (_name, mobile) => {
        h.mobile = mobile;
        // This device recorded no key; the server knows of one.
        h.invoke.mockImplementation(async (cmd: string, args?: { refresh?: boolean }) =>
            cmd === "cloud_auth_status" ? status({ keyEpoch: args?.refresh ? 2 : 0 }) : null);
        render(<CloudSyncSection />);
        await flush();
        h.mobile = false;

        expect(passphraseInput()).not.toBeNull();
        expect(button("Forgot")).toBeDefined();
        expect(document.body.textContent).not.toContain("Finish setting up");
        expect(setupCalls()).toHaveLength(0);
    });

    it("does not offer setup before the server answered", async () => {
        h.invoke.mockImplementation(async (cmd: string, args?: { refresh?: boolean }) =>
            cmd === "cloud_auth_status" ? (args?.refresh ? new Promise(() => {}) : status()) : null);
        render(<CloudSyncSection />);
        await flush();
        expect(document.body.textContent).toContain("Checking your account");
        expect(document.body.textContent).not.toContain("Finish setting up");
    });

    it("signing in asks for the passphrase and never creates a key", async () => {
        let signedIn = false;
        h.invoke.mockImplementation(async (cmd: string, args?: { refresh?: boolean }) => {
            if (cmd === "cloud_auth_status") return status({ signedIn, keyEpoch: args?.refresh ? 1 : 0 });
            if (cmd === "cloud_auth_start_device_login") {
                return { deviceCode: "d", userCode: "WXYZ-2345", verificationUri: "https://x.test", expiresIn: 600, interval: 1 };
            }
            if (cmd === "cloud_auth_poll_device_login") return (signedIn = true);
            return null;
        });
        render(<CloudSyncSection />);
        await flush();
        vi.useFakeTimers();
        await act(async () => button("Sign in to Cloud Sync")!.click());
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

        expect(signedIn).toBe(true);
        expect(setupCalls()).toHaveLength(0);
        expect(passphraseInput()).not.toBeNull();
    });

    it("a key set up elsewhere meanwhile turns setup into unlock", async () => {
        let conflicted = false;
        h.invoke.mockImplementation(async (cmd: string) => {
            if (cmd === "cloud_auth_status") return status({ keyEpoch: conflicted ? 1 : 0 });
            if (cmd === "cloud_key_setup") {
                conflicted = true;
                throw { kind: "conflict", message: "Sync is already set up for this account." };
            }
            return null;
        });
        render(<CloudSyncSection />);
        await flush();
        await click("Enable");
        expect(document.body.textContent).toContain("Sync is already set up for this account.");
        expect(document.body.textContent).not.toContain("[object Object]");
        expect(passphraseInput()).not.toBeNull();
    });

    it("sends the passphrase exactly as typed and explains a wrong one", async () => {
        h.invoke.mockImplementation(async (cmd: string) => {
            if (cmd === "cloud_auth_status") return status({ keyEpoch: 1 });
            if (cmd === "cloud_key_unlock") throw { kind: "crypto", message: "tag mismatch" };
            return null;
        });
        render(<CloudSyncSection />);
        await flush();
        const input = passphraseInput()!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " spaced pass ");
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await click("Unlock");
        expect(h.invoke).toHaveBeenCalledWith(
            "cloud_key_unlock",
            expect.objectContaining({ passphrase: " spaced pass " }),
        );
        expect(document.body.textContent).toContain("Incorrect passphrase or backup words");
    });
});
