import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Cloud, KeyRound, Lock, RefreshCw, LogOut, ShieldCheck, ExternalLink } from "lucide-react";
import { Button, TextInput } from "../../ui";
import { isMobile, isTauri } from "../../core/lib/env";
import { openExternalUrl } from "../../core/lib/open-external-url";
import { canShowExternalUpgradeLinks, CLOUD_PORTAL_ACCOUNT_URL } from "../../core/lib/distribution";
import { errorKind } from "../../core/lib/error-kind";
import { formatRelativeDate } from "../../core/lib/utils";
import {
    cloudAuthLogout,
    cloudAuthPollDeviceLogin,
    cloudAuthStartDeviceLogin,
    cloudAuthStatus,
    cloudKeySetup,
    cloudKeyUnlock,
    cloudRedeemCoupon,
    cloudErrorMessage,
    cloudStartEventStream,
    type CloudStatus,
    type DeviceLoginStart,
} from "../../core/lib/cloud-sync";
import { cancelRunningSync, runCloudSync, SYNC_CANCELLED } from "../../core/lib/sync-orchestrator";
import { CLOUD_PEER_ID } from "../../core/lib/sync-runtime-state";
import { useUIStore } from "../../core/store";
import {
    webCloudKeySetup,
    webCloudKeyUnlock,
    webCloudLogout,
    webCloudSyncNow,
    webFetchAccountStatus,
    type WebAccountStatus,
} from "../../core/lib/web-cloud-sync";
import { notifyWebCloudUpdated } from "../library/components/WebCloudSyncBanner";

function generateAutoPassphrase(): string {
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    const bytes = new Uint8Array(24);
    if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
        globalThis.crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i++) {
            bytes[i] = Math.floor(Math.random() * 256);
        }
    }
    return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

function WebCloudAccountCard() {
    const [loading, setLoading] = useState(true);
    const [status, setStatus] = useState<WebAccountStatus | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    const [setupPassphrase, setSetupPassphrase] = useState("");
    const [setupConfirm, setSetupConfirm] = useState("");
    const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
    const [recoveryReveal, setRecoveryReveal] = useState<string | null>(null);
    const [unlockMode, setUnlockMode] = useState<"passphrase" | "recovery">("passphrase");
    const [unlockSecret, setUnlockSecret] = useState("");
    const refresh = useCallback(async () => {
        try {
            const next = await webFetchAccountStatus();
            setStatus(next);
            setError(null);
        } catch (err) {
            setStatus(null);
            setError(err instanceof Error ? err.message : "Could not reach Theorem Cloud.");
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const handleSignOut = async () => {
        setBusy("logout");
        setError(null);
        try {
            await webCloudLogout(status?.uid);
            setRecoveryReveal(null);
            notifyWebCloudUpdated();
            await refresh();
        } finally {
            setBusy(null);
        }
    };

    const handleKeySetup = async (e: React.FormEvent) => {
        e.preventDefault();
        setError(null);
        setNotice(null);
        if (setupPassphrase !== setupConfirm) {
            setError("Passphrases do not match.");
            return;
        }
        setBusy("key-setup");
        try {
            const res = await webCloudKeySetup(setupPassphrase, resetConfirmOpen);
            setSetupPassphrase("");
            setSetupConfirm("");
            setResetConfirmOpen(false);
            setRecoveryReveal(res.recoveryWords);
            setNotice("Sync is ready. Save your 24 backup words below.");
            await refresh();
        } catch (err) {
            setError(typeof err === "string" ? err : err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(null);
        }
    };

    const handleKeyUnlock = async (e: React.FormEvent) => {
        e.preventDefault();
        setError(null);
        setNotice(null);
        setBusy("key-unlock");
        try {
            if (unlockMode === "passphrase") {
                await webCloudKeyUnlock(unlockSecret, undefined);
            } else {
                await webCloudKeyUnlock(undefined, unlockSecret);
            }
            setUnlockSecret("");
            await webCloudSyncNow();
            setNotice("Sync unlocked and up to date.");
            notifyWebCloudUpdated();
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(null);
        }
    };

    const handleSyncNow = async () => {
        setError(null);
        setNotice(null);
        setBusy("sync");
        try {
            await webCloudSyncNow();
            setNotice("Cloud sync complete.");
            notifyWebCloudUpdated();
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(null);
        }
    };

    const returnNext =
        typeof window !== "undefined" ? encodeURIComponent(`${window.location.origin}/`) : "";
    const signInUrl = `${CLOUD_PORTAL_ACCOUNT_URL}${returnNext ? `?next=${returnNext}` : ""}`;

    const signedIn = Boolean(status?.signedIn);
    const unlocked = Boolean(status?.keyUnlocked);
    const keyInitialized = (status?.keyEpoch ?? 0) > 0;

    useEffect(() => {
        if (!notice) return;
        const timer = window.setTimeout(() => setNotice(null), 5000);
        return () => window.clearTimeout(timer);
    }, [notice]);

    return (
        <div className="space-y-4">
            <div className="flex items-start gap-3">
                <div className="p-2 bg-[var(--color-surface-muted)] text-[color:var(--color-text-muted)]">
                    <Cloud className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                    <h2 className="text-[color:var(--color-text-primary)]">Theorem Cloud Sync</h2>
                    <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                        Unlock your end-to-end encrypted library to read synced books, highlights, and progress on the web.
                    </p>
                </div>
            </div>

            {error && (
                <div
                    role="alert"
                    className="border border-[var(--color-error)] bg-[var(--color-surface)] px-4 py-3 text-xs text-[color:var(--color-error)]"
                >
                    {error}
                </div>
            )}

            {notice && (
                <div className="border border-[var(--color-accent)] bg-[var(--color-surface)] px-4 py-3 text-xs text-[color:var(--color-text-primary)]">
                    {notice}
                </div>
            )}

            {recoveryReveal && (
                <div className="border border-[var(--color-accent)] bg-[var(--color-surface)] p-4 space-y-3">
                    <div className="flex items-center gap-2 text-xs text-[color:var(--color-text-primary)]">
                        <KeyRound className="w-4 h-4" />
                        <span>24-word recovery key — write these down; they cannot be shown again</span>
                    </div>
                    <p className="font-mono text-xs break-words [overflow-wrap:anywhere] bg-[var(--color-background)] border border-[var(--color-border)] p-3 select-all text-[color:var(--color-text-primary)]">
                        {recoveryReveal}
                    </p>
                    <div className="flex flex-wrap gap-2">
                        <Button
                            variant="ghost"
                            onClick={() => {
                                if (typeof navigator !== "undefined" && navigator.clipboard) {
                                    void navigator.clipboard.writeText(recoveryReveal).then(() => {
                                        toast.success("Backup words copied to clipboard");
                                    }).catch(() => {
                                        setError("Could not copy to clipboard — please download or write down the 24 words.");
                                    });
                                }
                            }}
                        >
                            Copy backup words
                        </Button>
                        <Button
                            variant="ghost"
                            onClick={() => {
                                if (typeof document === "undefined") return;
                                const blob = new Blob([`Theorem Cloud Sync 24-word recovery key:\n\n${recoveryReveal}\n`], { type: "text/plain;charset=utf-8" });
                                const url = URL.createObjectURL(blob);
                                const a = document.createElement("a");
                                a.href = url;
                                a.download = "theorem-cloud-recovery-key.txt";
                                document.body.appendChild(a);
                                a.click();
                                a.remove();
                                URL.revokeObjectURL(url);
                            }}
                        >
                            Download .txt
                        </Button>
                        <Button variant="ghost" onClick={() => setRecoveryReveal(null)}>
                            I saved my recovery key
                        </Button>
                    </div>
                </div>
            )}

            {loading ? (
                <div className="border border-[var(--color-border)] bg-[var(--color-surface)] p-4 text-xs text-[color:var(--color-text-muted)]">
                    Checking session…
                </div>
            ) : !signedIn ? (
                <div className="border border-[var(--color-border)] bg-[var(--color-surface)] p-4 flex flex-wrap items-center justify-between gap-3">
                    <div>
                        <p className="text-sm text-[color:var(--color-text-primary)]">
                            Not signed in
                        </p>
                        <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                            Sign in once via Theorem Cloud to share your account session here.
                        </p>
                    </div>
                    <Button
                        onClick={() => {
                            window.location.assign(signInUrl);
                        }}
                    >
                        Sign in
                    </Button>
                </div>
            ) : (
                <div className="border border-[var(--color-border)] bg-[var(--color-surface)] divide-y divide-[var(--color-border)]">
                    <div className="p-4 flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <p className="text-sm text-[color:var(--color-text-primary)] break-words">
                                {status?.email || "Signed in"}
                            </p>
                            <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                                {unlocked
                                    ? "Sync active"
                                    : keyInitialized
                                      ? "Locked — enter your passphrase or backup words"
                                      : "Choose a passphrase to finish setting up sync"}
                            </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                            <Button
                                variant="ghost"
                                onClick={() => {
                                    window.open(CLOUD_PORTAL_ACCOUNT_URL, "_blank", "noopener");
                                }}
                            >
                                <ExternalLink className="w-3.5 h-3.5 mr-1.5" />
                                Manage account
                            </Button>
                            <Button
                                variant="ghost"
                                onClick={() => void handleSignOut()}
                                disabled={busy !== null}
                            >
                                <LogOut className="w-3.5 h-3.5 mr-1.5" />
                                {busy === "logout" ? "Signing out…" : "Sign out"}
                            </Button>
                        </div>
                    </div>

                    {unlocked ? (
                        <div className="p-4 space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-3">
                                <div className="flex items-center gap-2 text-xs text-[color:var(--color-text-muted)]">
                                    <ShieldCheck className="w-4 h-4 text-[color:var(--color-accent)]" />
                                    <span>
                                        {status?.lastCloudSyncAt
                                            ? `Last synced ${formatRelativeDate(status.lastCloudSyncAt)}`
                                            : "Ready to pull encrypted books and progress"}
                                    </span>
                                </div>
                                <Button onClick={() => void handleSyncNow()} disabled={busy !== null}>
                                    <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                                    {busy === "sync" ? "Syncing..." : "Sync Now"}
                                </Button>
                            </div>
                        </div>
                    ) : !keyInitialized || resetConfirmOpen ? (
                        <form onSubmit={(e) => void handleKeySetup(e)} className="p-4 space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[color:var(--color-text-primary)]">
                                <span className="flex items-center gap-2">
                                    <Lock className="w-3.5 h-3.5" />
                                    <span>
                                        {resetConfirmOpen
                                            ? "Reset sync (clears older cloud backup)"
                                            : "Create a sync passphrase (at least 8 characters)"}
                                    </span>
                                </span>
                                {resetConfirmOpen && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setResetConfirmOpen(false);
                                            setSetupPassphrase("");
                                            setSetupConfirm("");
                                            setError(null);
                                        }}
                                        className="text-[color:var(--color-text-muted)] hover:text-[color:var(--color-text-primary)]"
                                    >
                                        Cancel
                                    </button>
                                )}
                            </div>
                            <div className="flex flex-wrap gap-2">
                                <input
                                    type="password"
                                    required
                                    minLength={8}
                                    value={setupPassphrase}
                                    onChange={(e) => setSetupPassphrase(e.target.value)}
                                    placeholder="New sync passphrase"
                                    className="w-full min-w-0 sm:flex-1 border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-xs text-[color:var(--color-text-primary)]"
                                />
                                <input
                                    type="password"
                                    required
                                    minLength={8}
                                    value={setupConfirm}
                                    onChange={(e) => setSetupConfirm(e.target.value)}
                                    placeholder="Confirm passphrase"
                                    className="w-full min-w-0 sm:flex-1 border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-xs text-[color:var(--color-text-primary)]"
                                />
                                <Button type="submit" disabled={busy !== null}>
                                    {busy === "key-setup"
                                        ? "Initializing..."
                                        : resetConfirmOpen
                                          ? "Reset key"
                                          : "Enable sync"}
                                </Button>
                            </div>
                        </form>
                    ) : (
                        <form onSubmit={(e) => void handleKeyUnlock(e)} className="p-4 space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-xs text-[color:var(--color-text-primary)] flex items-center gap-1.5">
                                    <KeyRound className="w-3.5 h-3.5" />
                                    Unlock your existing sync key
                                </span>
                                <div className="flex flex-wrap gap-2 text-xs">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setUnlockMode("passphrase");
                                            setUnlockSecret("");
                                            setError(null);
                                        }}
                                        className={`min-h-10 px-2 ${
                                            unlockMode === "passphrase"
                                                ? "text-[color:var(--color-accent)] underline"
                                                : "text-[color:var(--color-text-muted)]"
                                        }`}
                                    >
                                        Passphrase
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setUnlockMode("recovery");
                                            setUnlockSecret("");
                                            setError(null);
                                        }}
                                        className={`min-h-10 px-2 ${
                                            unlockMode === "recovery"
                                                ? "text-[color:var(--color-accent)] underline"
                                                : "text-[color:var(--color-text-muted)]"
                                        }`}
                                    >
                                        24-word recovery key
                                    </button>
                                </div>
                            </div>
                            <div className="flex flex-wrap gap-2">
                                <input
                                    type={unlockMode === "passphrase" ? "password" : "text"}
                                    required
                                    value={unlockSecret}
                                    onChange={(e) => setUnlockSecret(e.target.value)}
                                    placeholder={
                                        unlockMode === "passphrase"
                                            ? "Enter sync passphrase"
                                            : "Enter 24 recovery words separated by spaces"
                                    }
                                    className="w-full min-w-0 sm:flex-1 border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-xs text-[color:var(--color-text-primary)]"
                                />
                                <Button type="submit" disabled={busy !== null}>
                                    {busy === "key-unlock" ? "Unlocking..." : "Unlock & Sync"}
                                </Button>
                            </div>
                            {unlockMode === "passphrase" && (
                                <p className="text-[11px] text-[color:var(--color-text-muted)]">
                                    Used one-click setup on your first device? Switch to 24-word recovery key above.
                                </p>
                            )}
                            <div className="flex justify-end">
                                <button
                                    type="button"
                                    onClick={() => {
                                        setResetConfirmOpen(true);
                                        setError(null);
                                    }}
                                    className="text-[11px] text-[color:var(--color-text-muted)] hover:text-[color:var(--color-accent)]"
                                >
                                    Forgot passphrase? Reset sync key
                                </button>
                            </div>
                        </form>
                    )}
                </div>
            )}
        </div>
    );
}

export function CloudSyncSection() {
    const available = isTauri();
    const mobilePlatform = isMobile();

    const [status, setStatus] = useState<CloudStatus | null>(null);
    const [checkingAccount, setCheckingAccount] = useState(true);
    const syncStatus = useUIStore((state) => state.deviceSyncStatus);
    const syncMessage = useUIStore((state) => state.deviceSyncMessage);
    const activeSyncPeerId = useUIStore((state) => state.activeSyncPeerId);
    const [pendingLogin, setPendingLogin] = useState<DeviceLoginStart | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const isCloudSyncing = busy === "sync" || (syncStatus === "syncing" && activeSyncPeerId === CLOUD_PEER_ID);
    const [notice, setNotice] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    const [couponCode, setCouponCode] = useState("");
    const [setupPassphrase, setSetupPassphrase] = useState("");
    const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
    const [recoveryReveal, setRecoveryReveal] = useState<string | null>(null);
    const [unlockMode, setUnlockMode] = useState<"passphrase" | "recovery">("passphrase");
    const [unlockSecret, setUnlockSecret] = useState("");

    const pollTimerRef = useRef<number | null>(null);

    const stopPolling = useCallback(() => {
        if (pollTimerRef.current !== null) {
            window.clearTimeout(pollTimerRef.current);
            pollTimerRef.current = null;
        }
    }, []);

    /** Shows what this device knows at once, then what the server says about the key. */
    const refreshStatus = useCallback(async () => {
        if (!available) return;
        setCheckingAccount(true);
        try {
            const local = await cloudAuthStatus();
            setStatus(local);
            if (local.signedIn) setStatus(await cloudAuthStatus(true));
        } catch (err) {
            setError(cloudErrorMessage(err));
        } finally {
            setCheckingAccount(false);
        }
    }, [available]);

    /** Runs a Cloud Sync round with its progress and a Cancel button on screen. */
    const syncNow = useCallback(async (doneNotice: string) => {
        setBusy("sync");
        const result = await runCloudSync();
        if (result.success) {
            setNotice(doneNotice);
        } else if (result.error === SYNC_CANCELLED) {
            setNotice("Sync cancelled.");
        } else {
            setError(result.error ?? "Sync failed.");
        }
        await refreshStatus();
    }, [refreshStatus]);

    /** The first round after the key became available here. */
    const startSyncing = useCallback(async (doneNotice: string) => {
        const nextStatus = await cloudAuthStatus();
        setStatus(nextStatus);
        await syncNow(doneNotice);
        if (nextStatus.autoSync !== false) {
            await cloudStartEventStream().catch(() => undefined);
        }
    }, [syncNow]);

    const setUpKey = useCallback(async (passphrase: string, resetExisting: boolean) => {
        setError(null);
        setNotice(null);
        setBusy("setup");
        try {
            const result = await cloudKeySetup(passphrase, resetExisting);
            setSetupPassphrase("");
            setResetConfirmOpen(false);
            setRecoveryReveal(result.recoveryWords);
            await startSyncing("Sync enabled. Save your 24 backup words in case you add another device.");
        } catch (err) {
            setError(cloudErrorMessage(err));
            // Set up on another device meanwhile: this shows the unlock form.
            if (errorKind(err) === "conflict") await refreshStatus();
        } finally {
            setBusy(null);
        }
    }, [refreshStatus, startSyncing]);

    useEffect(() => {
        void refreshStatus();
        return stopPolling;
    }, [refreshStatus, stopPolling]);

    const handleStartLogin = async () => {
        setError(null);
        setNotice(null);
        setBusy("login");
        try {
            const deviceName = mobilePlatform ? "Theorem Mobile" : "Theorem Desktop";
            const platform = mobilePlatform ? "android" : "desktop";
            const started = await cloudAuthStartDeviceLogin(deviceName, platform);
            setPendingLogin(started);
            void openExternalUrl(started.verificationUri);

            const intervalMs = Math.max(started.interval || 5, 3) * 1000;
            const poll = async () => {
                try {
                    const done = await cloudAuthPollDeviceLogin(started.deviceCode);
                    if (done) {
                        stopPolling();
                        setPendingLogin(null);
                        // The server knows whether another device already set sync up.
                        const next = await cloudAuthStatus(true);
                        setStatus(next);
                        if (next.keyUnlocked) {
                            try {
                                await startSyncing("Signed in and synced.");
                            } finally {
                                setBusy(null);
                            }
                        } else if (next.keyEpoch === 0) {
                            setNotice("Signed in. Choose one-click setup or a custom passphrase below to enable sync.");
                        } else {
                            setNotice("Signed in. Enter your passphrase or 24 backup words below to unlock sync.");
                        }
                        return;
                    }
                    pollTimerRef.current = window.setTimeout(() => {
                        void poll();
                    }, intervalMs);
                } catch (err) {
                    stopPolling();
                    setPendingLogin(null);
                    setError(cloudErrorMessage(err));
                }
            };
            pollTimerRef.current = window.setTimeout(() => {
                void poll();
            }, intervalMs);
        } catch (err) {
            setError(cloudErrorMessage(err));
        } finally {
            setBusy(null);
        }
    };

    const handleLogout = async () => {
        stopPolling();
        setPendingLogin(null);
        setRecoveryReveal(null);
        setError(null);
        setBusy("logout");
        try {
            // A round still running would show "synced" after the sign-out.
            if (useUIStore.getState().deviceSyncStatus === "syncing") cancelRunningSync();
            await cloudAuthLogout();
            setNotice("Signed out of Cloud Sync on this device. Local books are untouched.");
            await refreshStatus();
        } catch (err) {
            setError(cloudErrorMessage(err));
        } finally {
            setBusy(null);
        }
    };

    const handleRedeemCoupon = async () => {
        const trimmed = couponCode.trim();
        if (!trimmed) return;
        setError(null);
        setBusy("coupon");
        try {
            const claims = await cloudRedeemCoupon(trimmed);
            // The new plan can include automatic sync.
            void cloudAuthStatus(true).then(setStatus).catch(() => undefined);
            setCouponCode("");
            const plan = typeof claims.plan === "string" ? claims.plan : "active";
            setNotice(`Coupon applied (${plan}).`);
        } catch (err) {
            setError(cloudErrorMessage(err));
        } finally {
            setBusy(null);
        }
    };

    const handleSetupKey = async (resetExisting: boolean) => {
        if (!setupPassphrase.trim()) {
            setError("Enter a passphrase to enable sync.");
            return;
        }
        await setUpKey(setupPassphrase, resetExisting);
    };

    const handleUnlockKey = async () => {
        // A passphrase counts exactly as it was set, spaces included; words are normalised natively.
        const secret = unlockSecret;
        if (!secret.trim()) return;
        setError(null);
        setNotice(null);
        setBusy("unlock");
        try {
            await cloudKeyUnlock(
                unlockMode === "passphrase" ? secret : undefined,
                unlockMode === "recovery" ? secret : undefined,
            );
            setUnlockSecret("");
            await startSyncing("Sync unlocked.");
        } catch (err) {
            setError(
                errorKind(err) === "crypto"
                    ? "Incorrect passphrase or backup words. Please try again."
                    : cloudErrorMessage(err),
            );
        } finally {
            setBusy(null);
        }
    };

    const handleSyncNow = async () => {
        setError(null);
        setNotice(null);
        try {
            await syncNow("Cloud sync complete.");
        } finally {
            setBusy(null);
        }
    };

    if (!available) {
        return <WebCloudAccountCard />;
    }

    const signedIn = Boolean(status?.signedIn);
    const unlocked = Boolean(status?.keyUnlocked);
    const keyInitialized = (status?.keyEpoch ?? 0) > 0;
    const accountHint = unlocked
        ? "Sync active"
        : keyInitialized
          ? "Locked — enter your passphrase or backup words"
          : checkingAccount
            ? "Checking your account…"
            : "Sync is not set up yet";

    useEffect(() => {
        if (!notice) return;
        const timer = window.setTimeout(() => setNotice(null), 5000);
        return () => window.clearTimeout(timer);
    }, [notice]);

    return (
        <div className="space-y-4">
            <div className="flex items-start gap-3">
                <div className="p-2 bg-[var(--color-surface-muted)] text-[color:var(--color-text-muted)]">
                    <Cloud className="w-5 h-5" />
                </div>
                <div>
                    <h2 className="text-[color:var(--color-text-primary)]">Theorem Cloud Sync</h2>
                </div>
            </div>

            {error && (
                <div
                    role="alert"
                    className="border border-[var(--color-error)] bg-[var(--color-surface)] px-4 py-3 text-xs text-[color:var(--color-error)]"
                >
                    {error}
                </div>
            )}

            {notice && (
                <div className="border border-[var(--color-accent)] bg-[var(--color-surface)] px-4 py-3 text-xs text-[color:var(--color-text-primary)]">
                    {notice}
                </div>
            )}

            {recoveryReveal && (
                <div className="border border-[var(--color-accent)] bg-[var(--color-surface)] p-4 space-y-3">
                    <div className="flex items-center gap-2 text-xs text-[color:var(--color-text-primary)]">
                        <KeyRound className="w-4 h-4" />
                        <span>24-word recovery key — write these down; they cannot be shown again</span>
                    </div>
                    <p className="font-mono text-xs break-words [overflow-wrap:anywhere] bg-[var(--color-background)] border border-[var(--color-border)] p-3 select-all text-[color:var(--color-text-primary)]">
                        {recoveryReveal}
                    </p>
                    <div className="flex flex-wrap gap-2">
                        <Button
                            variant="ghost"
                            onClick={() => {
                                if (typeof navigator !== "undefined" && navigator.clipboard) {
                                    void navigator.clipboard.writeText(recoveryReveal).then(() => {
                                        toast.success("Backup words copied to clipboard");
                                    }).catch(() => {
                                        setError("Could not copy to clipboard — please download or write down the 24 words.");
                                    });
                                }
                            }}
                        >
                            Copy backup words
                        </Button>
                        <Button
                            variant="ghost"
                            onClick={() => {
                                if (typeof document === "undefined") return;
                                const blob = new Blob([`Theorem Cloud Sync 24-word recovery key:\n\n${recoveryReveal}\n`], { type: "text/plain;charset=utf-8" });
                                const url = URL.createObjectURL(blob);
                                const a = document.createElement("a");
                                a.href = url;
                                a.download = "theorem-cloud-recovery-key.txt";
                                document.body.appendChild(a);
                                a.click();
                                a.remove();
                                URL.revokeObjectURL(url);
                            }}
                        >
                            Download .txt
                        </Button>
                        <Button variant="ghost" onClick={() => setRecoveryReveal(null)}>
                            I saved my recovery key
                        </Button>
                    </div>
                </div>
            )}

            {!signedIn && (
                <div className="border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-4">
                    {!pendingLogin ? (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div>
                                <p className="text-sm text-[color:var(--color-text-primary)]">
                                    Sign in to sync across devices
                                </p>
                                <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                                    Keep your books, highlights, and reading progress backed up and in sync everywhere.
                                </p>
                            </div>
                            <Button onClick={() => void handleStartLogin()} disabled={busy !== null}>
                                Sign in to Cloud Sync
                            </Button>
                        </div>
                    ) : (
                        <div className="space-y-3">
                            <p className="text-xs text-[color:var(--color-text-muted)]">
                                Enter this code in your browser to authorize this device:
                            </p>
                            <p className="font-mono text-lg tracking-[0.14em] text-[color:var(--color-accent)]">
                                {pendingLogin.userCode}
                            </p>
                            <div className="flex flex-wrap gap-2">
                                <Button
                                    onClick={() => void openExternalUrl(pendingLogin.verificationUri)}
                                >
                                    Open sign-in page
                                </Button>
                                <Button
                                    variant="ghost"
                                    onClick={() => {
                                        stopPolling();
                                        setPendingLogin(null);
                                    }}
                                >
                                    Cancel
                                </Button>
                            </div>
                        </div>
                    )}
                </div>
            )}

            {signedIn && (
                <div className="border border-[var(--color-border)] bg-[var(--color-surface)] divide-y divide-[var(--color-border)]">
                    <div className="p-4 flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <p className="text-sm text-[color:var(--color-text-primary)] break-words">
                                {status?.email || "Signed in"}
                            </p>
                            <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                                {accountHint}
                            </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                            {canShowExternalUpgradeLinks() && (
                                <Button
                                    variant="ghost"
                                    onClick={() => void openExternalUrl(CLOUD_PORTAL_ACCOUNT_URL)}
                                >
                                    <ExternalLink className="w-3.5 h-3.5 mr-1.5" />
                                    Manage account
                                </Button>
                            )}
                            <Button
                                variant="ghost"
                                onClick={() => void handleLogout()}
                                disabled={busy !== null}
                            >
                                <LogOut className="w-3.5 h-3.5 mr-1.5" />
                                Sign out
                            </Button>
                        </div>
                    </div>

                    {unlocked ? (
                        <div className="p-4 space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-3">
                                <div className="flex items-center gap-2 text-xs text-[color:var(--color-text-muted)]">
                                    <ShieldCheck className="w-4 h-4 text-[color:var(--color-accent)]" />
                                    <span role="status">
                                        {isCloudSyncing
                                            ? syncMessage || "Syncing..."
                                            : status?.lastCloudSyncAt
                                              ? `Last synced ${formatRelativeDate(status.lastCloudSyncAt)}`
                                              : "Ready to sync"}
                                    </span>
                                </div>
                                <div className="flex gap-2">
                                    {isCloudSyncing ? (
                                        <Button variant="ghost" onClick={cancelRunningSync}>
                                            Cancel
                                        </Button>
                                    ) : (
                                        <Button variant="primary" onClick={() => void handleSyncNow()} disabled={busy !== null}>
                                            <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                                            Sync Now
                                        </Button>
                                    )}
                                </div>
                            </div>
                        </div>
                    ) : keyInitialized ? (
                        <div className="p-4 sm:p-5 space-y-5">
                            <div className="space-y-3">
                                <div className="flex flex-wrap items-center justify-between gap-3">
                                    <span className="text-sm text-[color:var(--color-text-primary)] flex items-center gap-1.5">
                                        <Lock className="w-3.5 h-3.5 text-[color:var(--color-text-muted)]" />
                                        Unlock your library
                                    </span>
                                    <div className="inline-flex border border-[var(--color-border)] bg-[var(--color-background)]" role="group" aria-label="Unlock method">
                                        {(["passphrase", "recovery"] as const).map((mode) => (
                                            <button
                                                key={mode}
                                                type="button"
                                                aria-pressed={unlockMode === mode}
                                                onClick={() => {
                                                    setUnlockMode(mode);
                                                    setUnlockSecret("");
                                                    setError(null);
                                                }}
                                                className={
                                                    unlockMode === mode
                                                        ? "min-h-10 px-3 py-1.5 text-xs bg-[var(--color-surface-muted)] text-[color:var(--color-text-primary)] border-b-2 border-b-[var(--color-accent)]"
                                                        : "min-h-10 px-3 py-1.5 text-xs text-[color:var(--color-text-muted)] hover:text-[color:var(--color-text-primary)]"
                                                }
                                            >
                                                {mode === "passphrase" ? "Passphrase" : "24 words"}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                                <form
                                    onSubmit={(e) => {
                                        e.preventDefault();
                                        void handleUnlockKey();
                                    }}
                                    className="flex flex-col sm:flex-row sm:items-center gap-2.5"
                                >
                                    <TextInput
                                        type={unlockMode === "passphrase" ? "password" : "text"}
                                        value={unlockSecret}
                                        onChange={(e) => setUnlockSecret(e.target.value)}
                                        placeholder={
                                            unlockMode === "passphrase"
                                                ? "Sync passphrase"
                                                : "Paste 24 backup words"
                                        }
                                        aria-label={
                                            unlockMode === "passphrase"
                                                ? "Sync passphrase"
                                                : "24-word recovery key"
                                        }
                                        className="min-w-0 sm:flex-1 text-xs"
                                    />
                                    <Button type="submit" variant="primary" disabled={busy !== null} className="shrink-0">
                                        {busy === "unlock" ? "Unlocking…" : "Unlock"}
                                    </Button>
                                </form>
                                {unlockMode === "passphrase" && (
                                    <p className="text-xs text-[color:var(--color-text-muted)]">
                                        Used one-click setup on your first device? Switch to 24 words above.
                                    </p>
                                )}
                            </div>

                            <div className="border-t border-[var(--color-border)] pt-4 space-y-3">
                                {!resetConfirmOpen ? (
                                    <button
                                        type="button"
                                        onClick={() => setResetConfirmOpen(true)}
                                        disabled={busy !== null}
                                        className="text-xs text-[color:var(--color-text-muted)] hover:text-[color:var(--color-accent)] transition-colors"
                                    >
                                        Forgot passphrase? Reset cloud backup
                                    </button>
                                ) : (
                                    <div className="bg-[var(--color-surface-muted)] border-l-2 border-[var(--color-error)] p-4 space-y-3">
                                        <div className="space-y-1">
                                            <p className="text-sm text-[color:var(--color-text-primary)]">
                                                Reset cloud backup
                                            </p>
                                            <p className="text-xs text-[color:var(--color-text-muted)]">
                                                Resetting clears your older cloud backup so you can start fresh. Books on this device won't be affected.
                                            </p>
                                        </div>
                                        <form
                                            onSubmit={(e) => {
                                                e.preventDefault();
                                                void handleSetupKey(true);
                                            }}
                                            className="flex flex-col sm:flex-row sm:items-center gap-2.5"
                                        >
                                            <TextInput
                                                type="password"
                                                value={setupPassphrase}
                                                onChange={(e) => setSetupPassphrase(e.target.value)}
                                                placeholder="New sync passphrase (8+ chars)"
                                                aria-label="New sync passphrase"
                                                className="min-w-0 sm:flex-1 text-xs"
                                            />
                                            <div className="flex items-center gap-2 shrink-0">
                                                <Button
                                                    type="submit"
                                                    variant="danger"
                                                    disabled={busy !== null}
                                                >
                                                    Confirm reset
                                                </Button>
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    onClick={() => setResetConfirmOpen(false)}
                                                >
                                                    Cancel
                                                </Button>
                                            </div>
                                        </form>
                                    </div>
                                )}
                            </div>
                        </div>
                    ) : checkingAccount ? null : (
                        <div className="p-4 sm:p-5 space-y-3">
                            <p className="text-xs text-[color:var(--color-text-primary)]">
                                Finish setting up sync for your account
                            </p>
                            <div className="flex flex-wrap gap-2">
                                <Button
                                    variant="primary"
                                    onClick={() => void setUpKey(generateAutoPassphrase(), false)}
                                    disabled={busy !== null}
                                >
                                    {busy === "setup" ? "Enabling sync…" : "Enable Cloud Sync"}
                                </Button>
                            </div>
                            <details className="text-xs text-[color:var(--color-text-muted)]">
                                <summary className="cursor-pointer hover:text-[color:var(--color-text-primary)]">
                                    Or choose your own passphrase
                                </summary>
                                <form
                                    onSubmit={(e) => {
                                        e.preventDefault();
                                        void handleSetupKey(false);
                                    }}
                                    className="mt-2.5 flex flex-col sm:flex-row sm:items-center gap-2.5"
                                >
                                    <TextInput
                                        type="password"
                                        value={setupPassphrase}
                                        onChange={(e) => setSetupPassphrase(e.target.value)}
                                        placeholder="Choose a sync passphrase (8+ chars)"
                                        aria-label="New sync passphrase"
                                        className="min-w-0 sm:flex-1 text-xs"
                                    />
                                    <Button
                                        type="submit"
                                        variant="ghost"
                                        disabled={busy !== null}
                                        className="shrink-0"
                                    >
                                        Enable sync
                                    </Button>
                                </form>
                            </details>
                        </div>
                    )}

                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            void handleRedeemCoupon();
                        }}
                        className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center gap-2.5"
                    >
                        <TextInput
                            type="text"
                            value={couponCode}
                            onChange={(e) => setCouponCode(e.target.value)}
                            placeholder="Invite or promo code"
                            aria-label="Coupon code"
                            className="min-w-0 sm:flex-1 font-mono text-xs uppercase"
                        />
                        <Button
                            type="submit"
                            variant="ghost"
                            disabled={busy !== null || !couponCode.trim()}
                            className="shrink-0"
                        >
                            Apply code
                        </Button>
                    </form>
                </div>
            )}
        </div>
    );
}
