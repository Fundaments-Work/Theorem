import { useCallback, useEffect, useRef, useState } from "react";
import { Cloud, KeyRound, Lock, RefreshCw, LogOut, ShieldCheck, ExternalLink } from "lucide-react";
import { Button } from "../../ui";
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
    cloudStartEventStream,
    cloudSyncNow,
    type CloudStatus,
    type DeviceLoginStart,
} from "../../core/lib/cloud-sync";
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

function formatError(err: unknown): string {
    const kind = errorKind(err);
    const raw = err instanceof Error ? err.message : String(err);
    if (kind === "crypto") {
        return "Incorrect passphrase or backup words. Please try again.";
    }
    if (kind === "quota_exceeded") {
        return "Cloud storage limit reached. Your books on this device are unaffected.";
    }
    if (kind === "rate_limited") {
        return "Too many sync updates today. Sync will resume automatically later.";
    }
    if (kind === "unauthorized") {
        return "Your session expired. Please sign in again.";
    }
    return raw;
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
        } catch {
            setStatus(null);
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
                                        setNotice("Backup words copied to clipboard.");
                                    }).catch(() => undefined);
                                }
                            }}
                        >
                            Copy backup words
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
                                        onClick={() => setUnlockMode("passphrase")}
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
                                        onClick={() => setUnlockMode("recovery")}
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
    const [pendingLogin, setPendingLogin] = useState<DeviceLoginStart | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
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

    const refreshStatus = useCallback(async () => {
        if (!available) return;
        try {
            const next = await cloudAuthStatus();
            setStatus(next);
        } catch (err) {
            setError(formatError(err));
        }
    }, [available]);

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
                        const next = await cloudAuthStatus();
                        setStatus(next);
                        if ((next.keyEpoch ?? 0) === 0 && !next.keyUnlocked) {
                            try {
                                const autoResult = await cloudKeySetup(generateAutoPassphrase(), false);
                                setRecoveryReveal(autoResult.recoveryWords);
                                await cloudSyncNow().catch(() => undefined);
                                await cloudStartEventStream().catch(() => undefined);
                                setNotice("Signed in and sync enabled. Save your 24 backup words below in case you add another device.");
                                await refreshStatus();
                                return;
                            } catch {
                                setNotice("Signed in. Finish setting up sync below.");
                                return;
                            }
                        }
                        if (next.keyUnlocked) {
                            await cloudSyncNow().catch(() => undefined);
                            await cloudStartEventStream().catch(() => undefined);
                            setNotice("Signed in and synced.");
                            await refreshStatus();
                            return;
                        }
                        setNotice("Signed in. Enter your passphrase or 24 backup words below to unlock sync.");
                        return;
                    }
                    pollTimerRef.current = window.setTimeout(() => {
                        void poll();
                    }, intervalMs);
                } catch (err) {
                    stopPolling();
                    setPendingLogin(null);
                    setError(formatError(err));
                }
            };
            pollTimerRef.current = window.setTimeout(() => {
                void poll();
            }, intervalMs);
        } catch (err) {
            setError(formatError(err));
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
            await cloudAuthLogout();
            setNotice("Signed out of Cloud Sync on this device. Local books are untouched.");
            await refreshStatus();
        } catch (err) {
            setError(formatError(err));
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
            setCouponCode("");
            const plan = typeof claims.plan === "string" ? claims.plan : "active";
            setNotice(`Coupon applied (${plan}).`);
        } catch (err) {
            setError(formatError(err));
        } finally {
            setBusy(null);
        }
    };

    const handleSetupKey = async (resetExisting: boolean) => {
        if (!setupPassphrase.trim()) {
            setError("Enter a passphrase to enable sync.");
            return;
        }
        setError(null);
        setNotice(null);
        setBusy("setup");
        try {
            const result = await cloudKeySetup(setupPassphrase, resetExisting);
            setSetupPassphrase("");
            setResetConfirmOpen(false);
            setRecoveryReveal(result.recoveryWords);
            await cloudSyncNow().catch(() => undefined);
            await cloudStartEventStream().catch(() => undefined);
            setNotice("Sync enabled. Save your 24 backup words below.");
            await refreshStatus();
        } catch (err) {
            setError(formatError(err));
        } finally {
            setBusy(null);
        }
    };

    const handleUnlockKey = async () => {
        const secret = unlockSecret.trim();
        if (!secret) return;
        setError(null);
        setNotice(null);
        setBusy("unlock");
        try {
            await cloudKeyUnlock(
                unlockMode === "passphrase" ? secret : undefined,
                unlockMode === "recovery" ? secret : undefined,
            );
            setUnlockSecret("");
            await cloudSyncNow().catch(() => undefined);
            await cloudStartEventStream().catch(() => undefined);
            setNotice("Sync unlocked.");
            await refreshStatus();
        } catch (err) {
            setError(formatError(err));
        } finally {
            setBusy(null);
        }
    };

    const handleSyncNow = async () => {
        setError(null);
        setNotice(null);
        setBusy("sync");
        try {
            await cloudSyncNow();
            setNotice("Cloud sync complete.");
            await refreshStatus();
        } catch (err) {
            setError(formatError(err));
        } finally {
            setBusy(null);
        }
    };

    if (!available) {
        return <WebCloudAccountCard />;
    }

    const signedIn = Boolean(status?.signedIn);
    const unlocked = Boolean(status?.keyUnlocked);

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
                                        setNotice("Backup words copied to clipboard.");
                                    }).catch(() => undefined);
                                }
                            }}
                        >
                            Copy backup words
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
                                {unlocked
                                    ? "Sync active"
                                    : "Locked — enter your passphrase or backup words"}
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
                                    <span>
                                        {status?.lastCloudSyncAt
                                            ? `Last synced ${formatRelativeDate(status.lastCloudSyncAt)}`
                                            : "Ready to sync"}
                                    </span>
                                </div>
                                <Button onClick={() => void handleSyncNow()} disabled={busy !== null}>
                                    <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                                    {busy === "sync" ? "Syncing..." : "Sync Now"}
                                </Button>
                            </div>
                        </div>
                    ) : (status?.keyEpoch ?? 0) > 0 ? (
                        <div className="p-4 space-y-4">
                            <div className="space-y-2">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="text-xs text-[color:var(--color-text-primary)] flex items-center gap-1.5">
                                        <Lock className="w-3.5 h-3.5" />
                                        Unlock your library
                                    </span>
                                    <div className="flex gap-2">
                                        <Button
                                            variant={unlockMode === "passphrase" ? "primary" : "ghost"}
                                            onClick={() => setUnlockMode("passphrase")}
                                            className="min-h-10"
                                        >
                                            Passphrase
                                        </Button>
                                        <Button
                                            variant={unlockMode === "recovery" ? "primary" : "ghost"}
                                            onClick={() => setUnlockMode("recovery")}
                                            className="min-h-10"
                                        >
                                            24 words
                                        </Button>
                                    </div>
                                </div>
                                <div className="flex flex-wrap gap-2">
                                    <input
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
                                        className="w-full min-w-0 sm:flex-1 border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-xs text-[color:var(--color-text-primary)]"
                                    />
                                    <Button onClick={() => void handleUnlockKey()} disabled={busy !== null}>
                                        {busy === "unlock" ? "Unlocking…" : "Unlock"}
                                    </Button>
                                </div>
                                {unlockMode === "passphrase" && (
                                    <p className="text-[11px] text-[color:var(--color-text-muted)]">
                                        Used one-click setup on your first device? Switch to 24 words above.
                                    </p>
                                )}
                            </div>

                            <div className="border-t border-[var(--color-border)] pt-3 space-y-2">
                                {!resetConfirmOpen ? (
                                    <button
                                        type="button"
                                        onClick={() => setResetConfirmOpen(true)}
                                        disabled={busy !== null}
                                        className="text-xs text-[color:var(--color-text-muted)] hover:text-[color:var(--color-accent)]"
                                    >
                                        Forgot passphrase? Reset cloud backup
                                    </button>
                                ) : (
                                    <div className="border border-[var(--color-error)] p-3 space-y-2.5">
                                        <p className="text-xs text-[color:var(--color-text-primary)]">
                                            Resetting clears your older cloud backup so you can start fresh. Books on this device won't be affected.
                                        </p>
                                        <div className="flex flex-wrap gap-2">
                                            <input
                                                type="password"
                                                value={setupPassphrase}
                                                onChange={(e) => setSetupPassphrase(e.target.value)}
                                                placeholder="New sync passphrase (8+ chars)"
                                                aria-label="New sync passphrase"
                                                className="w-full min-w-0 sm:flex-1 border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-xs text-[color:var(--color-text-primary)]"
                                            />
                                            <Button
                                                variant="danger"
                                                onClick={() => void handleSetupKey(true)}
                                                disabled={busy !== null}
                                            >
                                                Confirm reset
                                            </Button>
                                            <Button
                                                variant="ghost"
                                                onClick={() => setResetConfirmOpen(false)}
                                            >
                                                Cancel
                                            </Button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    ) : (
                        <div className="p-4 space-y-3">
                            <p className="text-xs text-[color:var(--color-text-primary)]">
                                Finish setting up sync for your account
                            </p>
                            <div className="flex flex-wrap gap-2">
                                <Button
                                    onClick={async () => {
                                        setError(null);
                                        setBusy("setup");
                                        try {
                                            const res = await cloudKeySetup(generateAutoPassphrase(), false);
                                            setRecoveryReveal(res.recoveryWords);
                                            await cloudSyncNow().catch(() => undefined);
                                            await cloudStartEventStream().catch(() => undefined);
                                            setNotice("Sync enabled. Save your 24 backup words above in case you add another device.");
                                            await refreshStatus();
                                        } catch (err) {
                                            setError(formatError(err));
                                        } finally {
                                            setBusy(null);
                                        }
                                    }}
                                    disabled={busy !== null}
                                >
                                    {busy === "setup" ? "Enabling sync…" : "Enable Cloud Sync"}
                                </Button>
                            </div>
                            <details className="text-xs text-[color:var(--color-text-muted)]">
                                <summary className="cursor-pointer hover:text-[color:var(--color-text-primary)]">
                                    Or choose your own passphrase
                                </summary>
                                <div className="mt-2 flex flex-wrap gap-2">
                                    <input
                                        type="password"
                                        value={setupPassphrase}
                                        onChange={(e) => setSetupPassphrase(e.target.value)}
                                        placeholder="Choose a sync passphrase (8+ chars)"
                                        aria-label="New sync passphrase"
                                        className="w-full min-w-0 sm:flex-1 border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-xs text-[color:var(--color-text-primary)]"
                                    />
                                    <Button
                                        variant="ghost"
                                        onClick={() => void handleSetupKey(false)}
                                        disabled={busy !== null}
                                    >
                                        Enable sync
                                    </Button>
                                </div>
                            </details>
                        </div>
                    )}

                    <div className="p-4 flex flex-wrap items-center gap-2">
                        <input
                            type="text"
                            value={couponCode}
                            onChange={(e) => setCouponCode(e.target.value)}
                            placeholder="Invite or promo code"
                            aria-label="Coupon code"
                            className="w-full min-w-0 sm:flex-1 border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 font-mono text-xs uppercase text-[color:var(--color-text-primary)]"
                        />
                        <Button
                            variant="ghost"
                            onClick={() => void handleRedeemCoupon()}
                            disabled={busy !== null || !couponCode.trim()}
                        >
                            Apply code
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}
