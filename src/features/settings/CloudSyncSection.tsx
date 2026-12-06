import { useCallback, useEffect, useRef, useState } from "react";
import { Cloud, KeyRound, Lock, RefreshCw, LogOut, ShieldCheck, ExternalLink } from "lucide-react";
import { Button } from "../../ui";
import { isMobile, isTauri } from "../../core/lib/env";
import { openExternalUrl } from "../../core/lib/open-external-url";
import {
    canShowExternalUpgradeLinks,
    CLOUD_PORTAL_ACCOUNT_URL,
    CLOUD_SYNC_API_ORIGIN,
} from "../../core/lib/distribution";
import { errorKind } from "../../core/lib/error-kind";
import {
    cloudAuthLogout,
    cloudAuthPollDeviceLogin,
    cloudAuthStartDeviceLogin,
    cloudAuthStatus,
    cloudKeySetup,
    cloudKeyUnlock,
    cloudRedeemCoupon,
    cloudSyncNow,
    type CloudStatus,
    type CloudSyncReport,
    type DeviceLoginStart,
} from "../../core/lib/cloud-sync";

function formatError(err: unknown): string {
    const kind = errorKind(err);
    const raw = err instanceof Error ? err.message : String(err);
    if (kind === "crypto") {
        return `Wrong sync passphrase or recovery key (${raw}).`;
    }
    if (kind === "quota_exceeded") {
        return `Storage quota reached: ${raw}`;
    }
    if (kind === "unauthorized") {
        return "This device authorization expired or was revoked. Sign in again.";
    }
    return raw;
}

interface WebAccountProfile {
    uid: string;
    email: string | null;
    entitlement: {
        plan: string;
        status: string;
    };
}

function WebCloudAccountCard() {
    const [loading, setLoading] = useState(true);
    const [profile, setProfile] = useState<WebAccountProfile | null>(null);
    const [busy, setBusy] = useState(false);

    const refresh = useCallback(async () => {
        try {
            const res = await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/me`, {
                credentials: "include",
            });
            if (res.ok) {
                setProfile((await res.json()) as WebAccountProfile);
            } else {
                setProfile(null);
            }
        } catch {
            setProfile(null);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const handleSignOut = async () => {
        setBusy(true);
        try {
            await fetch(`${CLOUD_SYNC_API_ORIGIN}/v1/auth/logout`, {
                method: "POST",
                credentials: "include",
            });
            setProfile(null);
        } finally {
            setBusy(false);
        }
    };

    const returnNext =
        typeof window !== "undefined" ? encodeURIComponent(window.location.origin + "/") : "";
    const signInUrl = `${CLOUD_PORTAL_ACCOUNT_URL}${returnNext ? `?next=${returnNext}` : ""}`;

    return (
        <div className="space-y-4">
            <div className="flex items-start gap-3">
                <div className="p-2 bg-[var(--color-surface-muted)] text-[color:var(--color-text-muted)]">
                    <Cloud className="w-5 h-5" />
                </div>
                <div>
                    <h2 className="text-[color:var(--color-text-primary)]">Theorem Cloud</h2>
                    <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                        Your account session is shared across cloud.fundaments.work and read.fundaments.work.
                    </p>
                </div>
            </div>

            <div className="border border-[var(--color-border)] bg-[var(--color-surface)] p-4 flex flex-wrap items-center justify-between gap-3">
                {loading ? (
                    <p className="text-xs text-[color:var(--color-text-muted)]">
                        Checking session…
                    </p>
                ) : profile ? (
                    <>
                        <div>
                            <p className="text-sm text-[color:var(--color-text-primary)]">
                                {profile.email || profile.uid}
                            </p>
                            <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                                Plan: {profile.entitlement.plan} · Encrypted library sync runs in Desktop, Android, and CLI; web library decryption is not enabled yet.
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
                                disabled={busy}
                            >
                                <LogOut className="w-3.5 h-3.5 mr-1.5" />
                                {busy ? "Signing out…" : "Sign out"}
                            </Button>
                        </div>
                    </>
                ) : (
                    <>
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
                    </>
                )}
            </div>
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
    const [lastReport, setLastReport] = useState<CloudSyncReport | null>(null);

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

            const intervalMs = Math.max(started.interval || 5, 3) * 1000;
            const poll = async () => {
                try {
                    const done = await cloudAuthPollDeviceLogin(started.deviceCode);
                    if (done) {
                        stopPolling();
                        setPendingLogin(null);
                        setNotice("Device linked. Initialize or unlock your sync key below.");
                        await refreshStatus();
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
            setLastReport(null);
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
            setError("Enter a passphrase before initializing your sync key.");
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
            setNotice(`Sync key initialized (epoch ${result.keyEpoch}). Save the 24 recovery words below now.`);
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
            const epoch = await cloudKeyUnlock(
                unlockMode === "passphrase" ? secret : undefined,
                unlockMode === "recovery" ? secret : undefined,
            );
            setUnlockSecret("");
            setNotice(`Sync key unlocked (epoch ${epoch}).`);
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
            const report = await cloudSyncNow();
            setLastReport(report);
            setNotice(
                `Cloud sync finished: pulled ${report.pulledDeltas} delta(s) (${report.mergedEntries} entries), seq ${report.lastCloudSeq}.`,
            );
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
                    <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                        Optional end-to-end encrypted cloud backup and sync. Local reading and free LAN P2P sync below work offline without an account.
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
                    <p className="font-mono text-xs bg-[var(--color-background)] border border-[var(--color-border)] p-3 select-all text-[color:var(--color-text-primary)]">
                        {recoveryReveal}
                    </p>
                    <Button variant="ghost" onClick={() => setRecoveryReveal(null)}>
                        I saved my recovery key
                    </Button>
                </div>
            )}

            {!signedIn && (
                <div className="border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-4">
                    {!pendingLogin ? (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <div>
                                <p className="text-sm text-[color:var(--color-text-primary)]">
                                    Sign in to link this device
                                </p>
                                <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                                    Uses a one-time device code approved in your browser.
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
                                    Open verification page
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
                            <p className="text-sm text-[color:var(--color-text-primary)]">
                                {status?.email || status?.uid}
                            </p>
                            <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                                {unlocked
                                    ? `Key unlocked (epoch ${status?.keyEpoch ?? 1}) • seq ${status?.lastCloudSeq ?? 0}`
                                    : "Sync key locked — enter your passphrase or recovery key"}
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
                                            ? `Last synced ${status.lastCloudSyncAt}`
                                            : "Ready to run first encrypted sync round"}
                                    </span>
                                </div>
                                <Button onClick={() => void handleSyncNow()} disabled={busy !== null}>
                                    <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
                                    {busy === "sync" ? "Syncing..." : "Sync Now"}
                                </Button>
                            </div>
                            {lastReport && (
                                <p className="text-xs font-mono text-[color:var(--color-text-muted)]">
                                    pulled={lastReport.pulledDeltas} merged={lastReport.mergedEntries} pushedSeq=
                                    {lastReport.pushedSeq ?? "none"} cloudSeq={lastReport.lastCloudSeq}
                                </p>
                            )}
                        </div>
                    ) : (
                        <div className="p-4 space-y-4">
                            <div className="space-y-2">
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-xs text-[color:var(--color-text-primary)] flex items-center gap-1.5">
                                        <Lock className="w-3.5 h-3.5" />
                                        Unlock existing account
                                    </span>
                                    <div className="flex gap-2">
                                        <Button
                                            variant={unlockMode === "passphrase" ? "primary" : "ghost"}
                                            onClick={() => setUnlockMode("passphrase")}
                                        >
                                            Passphrase
                                        </Button>
                                        <Button
                                            variant={unlockMode === "recovery" ? "primary" : "ghost"}
                                            onClick={() => setUnlockMode("recovery")}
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
                                                : "Paste 24 recovery words"
                                        }
                                        aria-label={
                                            unlockMode === "passphrase"
                                                ? "Sync passphrase"
                                                : "24-word recovery key"
                                        }
                                        className="flex-1 min-w-[14rem] border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-xs text-[color:var(--color-text-primary)]"
                                    />
                                    <Button onClick={() => void handleUnlockKey()} disabled={busy !== null}>
                                        Unlock
                                    </Button>
                                </div>
                            </div>

                            <div className="border-t border-[var(--color-border)] pt-4 space-y-2">
                                <p className="text-xs text-[color:var(--color-text-primary)]">
                                    First time on Cloud Sync? Set an encryption passphrase
                                </p>
                                <div className="flex flex-wrap gap-2">
                                    <input
                                        type="password"
                                        value={setupPassphrase}
                                        onChange={(e) => setSetupPassphrase(e.target.value)}
                                        placeholder="Choose strong sync passphrase"
                                        aria-label="New sync passphrase"
                                        className="flex-1 min-w-[14rem] border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 text-xs text-[color:var(--color-text-primary)]"
                                    />
                                    <Button
                                        variant="ghost"
                                        onClick={() => void handleSetupKey(false)}
                                        disabled={busy !== null}
                                    >
                                        Initialize key
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        onClick={() => setResetConfirmOpen(true)}
                                        disabled={busy !== null}
                                    >
                                        Reset encrypted cloud
                                    </Button>
                                </div>
                                {resetConfirmOpen && (
                                    <div className="border border-[var(--color-error)] p-3 space-y-2">
                                        <p className="text-xs text-[color:var(--color-text-primary)]">
                                            Resetting increments keyEpoch and invalidates older encrypted cloud data. Continue?
                                        </p>
                                        <div className="flex gap-2">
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
                    )}

                    <div className="p-4 flex flex-wrap items-center gap-2">
                        <input
                            type="text"
                            value={couponCode}
                            onChange={(e) => setCouponCode(e.target.value)}
                            placeholder="Beta or invite coupon code"
                            aria-label="Coupon code"
                            className="flex-1 min-w-[14rem] border border-[var(--color-border)] bg-[var(--color-background)] px-3 py-2 font-mono text-xs uppercase text-[color:var(--color-text-primary)]"
                        />
                        <Button
                            variant="ghost"
                            onClick={() => void handleRedeemCoupon()}
                            disabled={busy !== null || !couponCode.trim()}
                        >
                            Redeem coupon
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}
