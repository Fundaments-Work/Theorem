import { useCallback, useEffect, useState } from "react";
import { Cloud, KeyRound, Lock, RefreshCw, X } from "lucide-react";
import { Button } from "../../../ui";
import { isTauri } from "../../../core/lib/env";
import { CLOUD_PORTAL_ACCOUNT_URL } from "../../../core/lib/distribution";
import {
    webCloudKeyUnlock,
    webCloudSyncNow,
    webFetchAccountStatus,
    type WebAccountStatus,
} from "../../../core/lib/web-cloud-sync";
import { useUIStore } from "../../../core/store";
import { toast } from "sonner";

const DISMISSED_KEY = "theorem_web_cloud_banner_dismissed";
export const WEB_CLOUD_UPDATED_EVENT = "theorem:web-cloud-updated";

export function notifyWebCloudUpdated(): void {
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(WEB_CLOUD_UPDATED_EVENT));
    }
}

export function WebCloudSyncBanner({ hasBooks }: { hasBooks: boolean }) {
    const setRoute = useUIStore((s) => s.setRoute);
    const [status, setStatus] = useState<WebAccountStatus | null>(null);
    const [dismissed, setDismissed] = useState(() => {
        try {
            return sessionStorage.getItem(DISMISSED_KEY) === "1";
        } catch {
            return false;
        }
    });
    const [unlockMode, setUnlockMode] = useState<"passphrase" | "recovery">("passphrase");
    const [secret, setSecret] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const refresh = useCallback(async () => {
        if (isTauri()) return;
        try {
            const next = await webFetchAccountStatus();
            setStatus(next);
        } catch {
            setStatus(null);
        }
    }, []);

    useEffect(() => {
        if (isTauri()) return;
        void refresh();
        const onUpdate = () => void refresh();
        window.addEventListener(WEB_CLOUD_UPDATED_EVENT, onUpdate);
        return () => window.removeEventListener(WEB_CLOUD_UPDATED_EVENT, onUpdate);
    }, [refresh]);

    if (isTauri() || !status) return null;

    if (!status.signedIn) {
        if (dismissed) return null;
        const returnNext = encodeURIComponent(`${window.location.origin}/`);
        const signInUrl = `${CLOUD_PORTAL_ACCOUNT_URL}?next=${returnNext}`;
        return (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 text-xs">
                <div className="flex items-center gap-2.5 text-[color:var(--color-text-secondary)]">
                    <Cloud className="w-4 h-4 shrink-0 text-[color:var(--color-accent)]" />
                    <span>Sign in to Theorem Cloud to sync your library across devices.</span>
                </div>
                <div className="flex items-center gap-2">
                    <Button
                        variant="primary"
                        className="h-8 px-3 text-xs"
                        onClick={() => {
                            window.location.assign(signInUrl);
                        }}
                    >
                        Sign in
                    </Button>
                    <button
                        type="button"
                        aria-label="Dismiss sign-in prompt"
                        onClick={() => {
                            try {
                                sessionStorage.setItem(DISMISSED_KEY, "1");
                            } catch {
                                // Ignore storage errors.
                            }
                            setDismissed(true);
                        }}
                        className="p-1 text-[color:var(--color-text-muted)] hover:text-[color:var(--color-text-primary)]"
                    >
                        <X className="w-3.5 h-3.5" />
                    </button>
                </div>
            </div>
        );
    }

    if (status.keyUnlocked) {
        if (hasBooks) return null;
        return (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 text-xs">
                <div className="flex items-center gap-2.5 text-[color:var(--color-text-secondary)]">
                    <Cloud className="w-4 h-4 shrink-0 text-[color:var(--color-accent)]" />
                    <span>
                        Signed in as <strong className="font-normal text-[color:var(--color-text-primary)]">{status.email || status.uid}</strong>
                        {status.lastCloudSyncAt ? ` · Last synced ${status.lastCloudSyncAt}` : ""}
                    </span>
                </div>
                <Button
                    variant="ghost"
                    className="h-8 px-3 text-xs"
                    disabled={busy}
                    onClick={async () => {
                        setBusy(true);
                        setError(null);
                        try {
                            const report = await webCloudSyncNow();
                            notifyWebCloudUpdated();
                            toast.success(`Synced (${report.mergedEntries} updated)`);
                        } catch (err) {
                            setError(err instanceof Error ? err.message : String(err));
                        } finally {
                            setBusy(false);
                        }
                    }}
                >
                    <RefreshCw className={`w-3.5 h-3.5 mr-1.5 ${busy ? "animate-spin" : ""}`} />
                    {busy ? "Syncing…" : "Sync now"}
                </Button>
                {error && <p className="w-full text-[color:var(--color-error)]">{error}</p>}
            </div>
        );
    }

    if ((status.keyEpoch ?? 0) === 0) {
        return (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 text-xs">
                <div className="flex items-center gap-2.5 text-[color:var(--color-text-secondary)]">
                    <Lock className="w-4 h-4 shrink-0 text-[color:var(--color-accent)]" />
                    <span>
                        Signed in as <strong className="font-normal text-[color:var(--color-text-primary)]">{status.email || status.uid}</strong> — set a sync passphrase in Settings to start syncing.
                    </span>
                </div>
                <Button
                    variant="primary"
                    className="h-8 px-3 text-xs"
                    onClick={() => setRoute("settings")}
                >
                    Open Settings
                </Button>
            </div>
        );
    }

    const handleUnlock = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!secret.trim()) return;
        setBusy(true);
        setError(null);
        try {
            if (unlockMode === "passphrase") {
                await webCloudKeyUnlock(secret, undefined);
            } else {
                await webCloudKeyUnlock(undefined, secret);
            }
            setSecret("");
            const report = await webCloudSyncNow();
            notifyWebCloudUpdated();
            toast.success(
                report.mergedEntries > 0
                    ? `Library unlocked — synced ${report.mergedEntries} item(s)`
                    : "Library unlocked and up to date",
            );
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setBusy(false);
        }
    };

    return (
        <form
            onSubmit={(e) => void handleUnlock(e)}
            className="mb-4 border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 space-y-2.5 text-xs"
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[color:var(--color-text-secondary)]">
                    {unlockMode === "passphrase" ? (
                        <Lock className="w-4 h-4 shrink-0 text-[color:var(--color-accent)]" />
                    ) : (
                        <KeyRound className="w-4 h-4 shrink-0 text-[color:var(--color-accent)]" />
                    )}
                    <span>
                        Signed in as <strong className="font-normal text-[color:var(--color-text-primary)]">{status.email || status.uid}</strong> — enter your {unlockMode === "passphrase" ? "sync passphrase" : "24-word recovery key"} to load your books.
                    </span>
                </div>
                <button
                    type="button"
                    onClick={() => {
                        setUnlockMode((m) => (m === "passphrase" ? "recovery" : "passphrase"));
                        setSecret("");
                        setError(null);
                    }}
                    className="text-[color:var(--color-accent)] hover:underline"
                >
                    {unlockMode === "passphrase" ? "Use recovery key" : "Use passphrase"}
                </button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <input
                    type={unlockMode === "passphrase" ? "password" : "text"}
                    value={secret}
                    onChange={(e) => setSecret(e.target.value)}
                    placeholder={unlockMode === "passphrase" ? "Sync passphrase" : "24 recovery words"}
                    className="min-w-[14rem] flex-1 h-9 px-3 border border-[var(--color-border)] bg-[var(--color-background)] text-[color:var(--color-text-primary)] text-xs focus:outline-none focus:border-[var(--color-accent)]"
                    disabled={busy}
                />
                <Button type="submit" variant="primary" className="h-9 px-4 text-xs" disabled={busy || !secret.trim()}>
                    {busy ? "Unlocking & syncing…" : "Unlock & Sync"}
                </Button>
            </div>
            {error && <p className="text-[color:var(--color-error)]" role="alert">{error}</p>}
        </form>
    );
}
