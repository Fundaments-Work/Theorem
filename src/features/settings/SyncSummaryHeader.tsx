import { useEffect, useState } from "react";
import { RefreshCw, AlertTriangle, Check, Lock } from "lucide-react";
import { Button } from "../../ui";
import { isTauri } from "../../core/lib/env";
import { cn, formatRelativeDate } from "../../core/lib/utils";
import { syncService, type SyncServiceSnapshot } from "../../core/services/SyncService";

export function SyncSummaryHeader() {
    const [snapshot, setSnapshot] = useState<SyncServiceSnapshot>(() => syncService.getSnapshot());

    useEffect(() => {
        const unsub = syncService.subscribe(setSnapshot);
        void syncService.refresh();
        return unsub;
    }, []);

    const isSyncing = snapshot.syncing;
    const isNativeApp = isTauri();
    const hasConfiguredTransport = snapshot.p2p.configured || snapshot.cloud.configured;
    const overallLabel =
        snapshot.overall === "syncing"
            ? "Syncing"
            : snapshot.overall === "actionRequired"
              ? "Action Required"
              : snapshot.overall === "partialError"
                ? "Attention Needed"
                : snapshot.overall === "synced"
                  ? "Synced"
                  : hasConfiguredTransport
                    ? "Ready"
                    : "Not set up";

    return (
        <div className="border border-[var(--color-border)] bg-[var(--color-surface)] p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2">
                        <h2 className="text-base text-[color:var(--color-text-primary)]">Sync</h2>
                        <span
                            className={cn(
                                "inline-flex items-center gap-1 px-2 py-0.5 text-[11px] border",
                                snapshot.overall === "synced" && "border-[var(--color-success)] text-[color:var(--color-success)]",
                                snapshot.overall === "syncing" && "border-[var(--color-accent)] text-[color:var(--color-accent)]",
                                snapshot.overall === "actionRequired" && "border-[var(--color-warning)] text-[color:var(--color-warning)]",
                                snapshot.overall === "partialError" && "border-[var(--color-error)] text-[color:var(--color-error)]",
                                snapshot.overall === "idle" && "border-[var(--color-border)] text-[color:var(--color-text-muted)]",
                            )}
                        >
                            {snapshot.overall === "synced" && <Check className="w-3 h-3" />}
                            {snapshot.overall === "actionRequired" && <Lock className="w-3 h-3" />}
                            {snapshot.overall === "partialError" && <AlertTriangle className="w-3 h-3" />}
                            {overallLabel}
                        </span>
                    </div>
                    <p className="text-xs text-[color:var(--color-text-muted)] [overflow-wrap:anywhere]">
                        {snapshot.statusMessage}
                        {snapshot.lastSyncedAt && (
                            <> · Last synced {formatRelativeDate(snapshot.lastSyncedAt)}</>
                        )}
                    </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                    {isSyncing ? (
                        <Button variant="ghost" onClick={() => void syncService.cancel()}>
                            Cancel
                        </Button>
                    ) : (
                        <Button
                            variant={hasConfiguredTransport ? "primary" : "default"}
                            disabled={!hasConfiguredTransport}
                            title={
                                hasConfiguredTransport
                                    ? undefined
                                    : "Sign in to Cloud Sync or pair a device below"
                            }
                            onClick={() => void syncService.syncNow()}
                            className="inline-flex items-center gap-1.5"
                        >
                            <RefreshCw className="w-3.5 h-3.5" />
                            <span>Sync Now</span>
                        </Button>
                    )}
                </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-[var(--color-border)]">
                <div className="space-y-0.5">
                    <p className="text-[11px] uppercase tracking-wider text-[color:var(--color-text-muted)]">
                        Cloud Sync
                    </p>
                    <p className="text-xs text-[color:var(--color-text-secondary)] [overflow-wrap:anywhere]">
                        {snapshot.cloud.rateLimited
                            ? "Free daily Cloud sync limit reached (30/day) — P2P local sync remains active"
                            : !snapshot.cloud.signedIn
                              ? "Not signed in"
                              : !snapshot.cloud.keyUnlocked
                                ? "Locked — unlock key below"
                                : snapshot.cloud.status === "syncing"
                                  ? "Syncing..."
                                  : snapshot.cloud.status === "error"
                                    ? snapshot.cloud.message || "Error"
                                    : "Ready"}
                    </p>
                </div>
                <div className="space-y-0.5">
                    <p className="text-[11px] uppercase tracking-wider text-[color:var(--color-text-muted)]">
                        Local Peer Devices
                    </p>
                    <p className="text-xs text-[color:var(--color-text-secondary)] [overflow-wrap:anywhere]">
                        {!isNativeApp
                            ? "Desktop / mobile app only"
                            : snapshot.p2p.status === "syncing"
                              ? "Syncing..."
                              : snapshot.p2p.status === "error"
                                ? snapshot.p2p.message || "Error"
                                : snapshot.p2p.peerCount > 0
                                  ? `${snapshot.p2p.peerCount} paired device${snapshot.p2p.peerCount === 1 ? "" : "s"}`
                                  : "No paired devices"}
                    </p>
                </div>
            </div>
        </div>
    );
}
