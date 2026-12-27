import { useCallback, useEffect, useState } from "react";
import { Cloud, KeyRound, Lock, X } from "lucide-react";
import { isTauri } from "../../../core/lib/env";
import { CLOUD_PORTAL_ACCOUNT_URL } from "../../../core/lib/distribution";
import type { WebAccountStatus } from "../../../core/lib/web-cloud-sync";
import { useUIStore } from "../../../core/store";
import { toast } from "sonner";

/** Loaded when the browser build needs it: the banner itself is part of the startup code. */
const webCloudSync = () => import("../../../core/lib/web-cloud-sync");

const DISMISSED_KEY = "theorem_web_cloud_banner_dismissed";
export const WEB_CLOUD_UPDATED_EVENT = "theorem:web-cloud-updated";

export function notifyWebCloudUpdated(): void {
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(WEB_CLOUD_UPDATED_EVENT));
    }
}

const ACTION_BTN_CLASS =
    "inline-flex min-h-10 items-center gap-1.5 px-2.5 py-1 text-xs border transition-colors whitespace-nowrap shrink-0 " +
    "text-[color:var(--color-accent)] bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)] " +
    "hover:bg-[color-mix(in_srgb,var(--color-accent)_18%,transparent)] " +
    "border-[color-mix(in_srgb,var(--color-accent)_28%,transparent)] disabled:opacity-50";

export function WebCloudSyncBanner() {
    const setRoute = useUIStore((s) => s.setRoute);
    const setDeviceSyncStatus = useUIStore((s) => s.setDeviceSyncStatus);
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
            const next = await (await webCloudSync()).webFetchAccountStatus();
            setStatus(next);
            if (next.signedIn && next.keyUnlocked && next.lastCloudSyncAt) {
                setDeviceSyncStatus("synced", undefined, next.lastCloudSyncAt);
            }
        } catch {
            setStatus(null);
        }
    }, [setDeviceSyncStatus]);

    useEffect(() => {
        if (isTauri()) return;
        void refresh();
        const onUpdate = () => void refresh();
        window.addEventListener(WEB_CLOUD_UPDATED_EVENT, onUpdate);
        return () => window.removeEventListener(WEB_CLOUD_UPDATED_EVENT, onUpdate);
    }, [refresh]);

    if (isTauri() || !status || (status.signedIn && status.keyUnlocked)) return null;

    if (!status.signedIn) {
        if (dismissed) return null;
        const returnNext = encodeURIComponent(`${window.location.origin}/`);
        const signInUrl = `${CLOUD_PORTAL_ACCOUNT_URL}?next=${returnNext}`;
        return (
            <aside
                role="status"
                aria-live="polite"
                className="relative z-[39] w-full border-b bg-[color-mix(in_srgb,var(--color-surface-variant)_50%,var(--color-surface))] border-[var(--color-border)] border-l-[3px] border-l-[var(--color-accent)] text-[color:var(--color-text-primary)] text-xs animate-fade-in"
            >
                <div className="max-w-[var(--layout-content-max-width)] mx-auto px-4 sm:px-6 lg:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
                        <Cloud className="w-4 h-4 shrink-0 text-[color:var(--color-accent)]" />
                        <span className="font-mono text-[10px] tracking-[0.06em] uppercase select-none shrink-0 text-[color:var(--color-accent)]">
                            Cloud Sync
                        </span>
                        <span className="text-[13px] text-[color:var(--color-text-secondary)] truncate">
                            Sign in to sync your encrypted library across devices.
                        </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        <button
                            type="button"
                            className={ACTION_BTN_CLASS}
                            onClick={() => window.location.assign(signInUrl)}
                        >
                            Sign in
                        </button>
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
            </aside>
        );
    }

    if ((status.keyEpoch ?? 0) === 0) {
        return (
            <aside
                role="status"
                aria-live="polite"
                className="relative z-[39] w-full border-b bg-[color-mix(in_srgb,var(--color-surface-variant)_50%,var(--color-surface))] border-[var(--color-border)] border-l-[3px] border-l-[var(--color-accent)] text-[color:var(--color-text-primary)] text-xs animate-fade-in"
            >
                <div className="max-w-[var(--layout-content-max-width)] mx-auto px-4 sm:px-6 lg:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                        <Lock className="w-4 h-4 shrink-0 text-[color:var(--color-accent)]" />
                        <span className="font-mono text-[10px] tracking-[0.06em] uppercase select-none shrink-0 text-[color:var(--color-accent)]">
                            Cloud Sync
                        </span>
                        <span className="text-[13px] text-[color:var(--color-text-secondary)]">
                            Signed in as <strong className="font-normal text-[color:var(--color-text-primary)]">{status.email || "your account"}</strong> — finish setting up sync in Settings.
                        </span>
                    </div>
                    <button
                        type="button"
                        className={ACTION_BTN_CLASS}
                        onClick={() => setRoute("settings")}
                    >
                        Set passphrase
                    </button>
                </div>
            </aside>
        );
    }

    const handleUnlock = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!secret.trim()) return;
        setBusy(true);
        setError(null);
        setDeviceSyncStatus("syncing", "Unlocking Cloud Sync...");
        try {
            if (unlockMode === "passphrase") {
                await (await webCloudSync()).webCloudKeyUnlock(secret, undefined);
            } else {
                await (await webCloudSync()).webCloudKeyUnlock(undefined, secret);
            }
            setSecret("");
            const report = await (await webCloudSync()).webCloudSyncNow();
            setDeviceSyncStatus("synced", undefined, new Date().toISOString());
            notifyWebCloudUpdated();
            toast.success(
                report.mergedEntries > 0
                    ? `Library unlocked — synced ${report.mergedEntries} item(s)`
                    : "Library unlocked and up to date",
            );
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            setError(msg);
            setDeviceSyncStatus("error", msg);
        } finally {
            setBusy(false);
        }
    };

    return (
        <aside
            role="status"
            aria-live="polite"
            className="relative z-[39] w-full border-b bg-[color-mix(in_srgb,var(--color-surface-variant)_50%,var(--color-surface))] border-[var(--color-border)] border-l-[3px] border-l-[var(--color-accent)] text-[color:var(--color-text-primary)] text-xs animate-fade-in"
        >
            <form
                onSubmit={(e) => void handleUnlock(e)}
                className="max-w-[var(--layout-content-max-width)] mx-auto px-4 sm:px-6 lg:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3"
            >
                <div className="flex items-center gap-2.5 min-w-0">
                    {unlockMode === "passphrase" ? (
                        <Lock className="w-4 h-4 shrink-0 text-[color:var(--color-accent)]" />
                    ) : (
                        <KeyRound className="w-4 h-4 shrink-0 text-[color:var(--color-accent)]" />
                    )}
                    <span className="font-mono text-[10px] tracking-[0.06em] uppercase select-none shrink-0 text-[color:var(--color-accent)]">
                        Cloud Sync
                    </span>
                    <span className="text-[13px] text-[color:var(--color-text-secondary)]">
                        Signed in as <strong className="font-normal text-[color:var(--color-text-primary)]">{status.email || "your account"}</strong> — unlock to load your books.
                    </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <input
                        type={unlockMode === "passphrase" ? "password" : "text"}
                        value={secret}
                        onChange={(e) => setSecret(e.target.value)}
                        placeholder={unlockMode === "passphrase" ? "Sync passphrase" : "24 recovery words"}
                        className="w-44 sm:w-56 h-7 px-2.5 border border-[var(--color-border)] bg-[var(--color-background)] text-[color:var(--color-text-primary)] text-xs focus:outline-none focus:border-[var(--color-accent)]"
                        disabled={busy}
                    />
                    <button type="submit" className={ACTION_BTN_CLASS} disabled={busy || !secret.trim()}>
                        {busy ? "Unlocking…" : "Unlock & Sync"}
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            setUnlockMode((m) => (m === "passphrase" ? "recovery" : "passphrase"));
                            setSecret("");
                            setError(null);
                        }}
                        className="text-[11px] text-[color:var(--color-text-muted)] hover:text-[color:var(--color-accent)]"
                    >
                        {unlockMode === "passphrase" ? "Recovery key" : "Passphrase"}
                    </button>
                </div>
                {error && <p className="w-full text-[color:var(--color-error)]" role="alert">{error}</p>}
            </form>
        </aside>
    );
}
