import { isTauri } from "../lib/env";
import { errorKind } from "../lib/error-kind";
import { useUIStore } from "../store";

const CLOUD_PEER_ID = "__theorem_cloud__";

export type TransportStatus = "idle" | "syncing" | "synced" | "error";

export type SyncActionRequired =
    | "none"
    | "sign_in"
    | "locked"
    | "quota"
    | "rate_limited";

export type SyncOverallStatus =
    | "idle"
    | "syncing"
    | "synced"
    | "partialError"
    | "actionRequired";

export interface TransportSnapshot {
    configured: boolean;
    status: TransportStatus;
    message?: string;
    lastSyncedAt?: string;
    actionRequired: SyncActionRequired;
}

export interface SyncServiceSnapshot {
    overall: SyncOverallStatus;
    actionRequired: SyncActionRequired;
    statusMessage: string;
    lastSyncedAt?: string;
    syncing: boolean;
    p2p: TransportSnapshot & {
        peerCount: number;
    };
    cloud: TransportSnapshot & {
        signedIn: boolean;
        keyUnlocked: boolean;
        keyEpoch?: number;
        autoSync?: boolean | null;
        rateLimited: boolean;
    };
}

export interface SyncNowOptions {
    onNeedSetup?: () => void;
    onWebNeedSignIn?: () => void;
    onWebUnlock?: () => void;
    onWebSynced?: () => void;
}

export const FREE_DAILY_LIMIT_MESSAGE =
    "Free daily Cloud sync limit reached (30/day) — P2P local sync remains active";

export function deriveSyncOverallSummary(
    p2p: SyncServiceSnapshot["p2p"],
    cloud: SyncServiceSnapshot["cloud"],
): {
    overall: SyncOverallStatus;
    actionRequired: SyncActionRequired;
    statusMessage: string;
} {
    if (p2p.status === "syncing" || cloud.status === "syncing") {
        const message =
            cloud.status === "syncing" && p2p.status === "syncing"
                ? "Syncing P2P devices and Theorem Cloud..."
                : cloud.status === "syncing"
                  ? cloud.message || "Syncing with Theorem Cloud..."
                  : p2p.message || "Syncing with local peer devices...";
        return { overall: "syncing", actionRequired: "none", statusMessage: message };
    }

    const actionPriority: SyncActionRequired[] = ["locked", "sign_in", "quota", "rate_limited"];
    for (const candidate of actionPriority) {
        if (cloud.actionRequired === candidate) {
            const defaultMsg =
                candidate === "locked"
                    ? "Cloud Sync key is locked — unlock to resume Cloud sync"
                    : candidate === "sign_in"
                      ? "Sign in to enable Cloud Sync"
                      : candidate === "quota"
                        ? "Cloud Sync blob storage limit reached"
                        : FREE_DAILY_LIMIT_MESSAGE;
            return {
                overall: "actionRequired",
                actionRequired: candidate,
                statusMessage: cloud.message || defaultMsg,
            };
        }
        if (p2p.actionRequired === candidate) {
            return {
                overall: "actionRequired",
                actionRequired: candidate,
                statusMessage: p2p.message || "Peer sync needs attention",
            };
        }
    }

    if (p2p.status === "error" || cloud.status === "error") {
        const errorMessage =
            cloud.status === "error"
                ? cloud.message || "Cloud Sync encountered an error"
                : p2p.message || "Peer sync encountered an error";
        return {
            overall: "partialError",
            actionRequired: "none",
            statusMessage: errorMessage,
        };
    }

    if (p2p.status === "synced" || cloud.status === "synced") {
        const msg =
            p2p.configured && cloud.configured
                ? "Synced P2P & Cloud"
                : cloud.configured
                  ? cloud.message || "Cloud synced"
                  : p2p.message || "P2P synced";
        return {
            overall: "synced",
            actionRequired: "none",
            statusMessage: msg,
        };
    }

    const configuredMsg =
        p2p.configured && cloud.configured
            ? `${p2p.peerCount} local peer${p2p.peerCount === 1 ? "" : "s"} & Cloud ready`
            : cloud.configured
              ? "Cloud Sync ready"
              : p2p.configured
                ? `${p2p.peerCount} local peer${p2p.peerCount === 1 ? "" : "s"} paired`
                : "No sync transport configured";
    return {
        overall: "idle",
        actionRequired: "none",
        statusMessage: configuredMsg,
    };
}

function extractErrorMessage(err: unknown): string {
    if (err instanceof Error) return err.message;
    if (
        typeof err === "object"
        && err !== null
        && "message" in err
        && typeof (err as { message?: unknown }).message === "string"
    ) {
        return (err as { message: string }).message;
    }
    return String(err);
}

function classifyCloudErrorAction(err: unknown): {
    action: SyncActionRequired;
    message: string;
} {
    const kind = errorKind(err);
    const raw = extractErrorMessage(err);
    const lower = raw.toLowerCase();
    if (kind === "rate_limited" || lower.includes("daily") || lower.includes("429")) {
        return { action: "rate_limited", message: FREE_DAILY_LIMIT_MESSAGE };
    }
    if (kind === "quota_exceeded" || lower.includes("quota")) {
        return { action: "quota", message: raw || "Cloud Sync storage quota exceeded" };
    }
    if (kind === "crypto" || lower.includes("key is locked") || lower.includes("unlock")) {
        return { action: "locked", message: raw || "Cloud Sync key is locked" };
    }
    if (kind === "unauthorized" || lower.includes("sign in")) {
        return { action: "sign_in", message: raw || "Sign in to Theorem Cloud" };
    }
    return { action: "none", message: raw || "Cloud Sync failed" };
}

function buildInitialSnapshot(): SyncServiceSnapshot {
    const p2p: SyncServiceSnapshot["p2p"] = {
        configured: false,
        status: "idle",
        actionRequired: "none",
        peerCount: 0,
    };
    const cloud: SyncServiceSnapshot["cloud"] = {
        configured: false,
        status: "idle",
        actionRequired: "none",
        signedIn: false,
        keyUnlocked: false,
        rateLimited: false,
    };
    const summary = deriveSyncOverallSummary(p2p, cloud);
    return {
        ...summary,
        syncing: summary.overall === "syncing",
        p2p,
        cloud,
    };
}

class UnifiedSyncService {
    private snapshot: SyncServiceSnapshot = buildInitialSnapshot();
    private readonly listeners = new Set<(snapshot: SyncServiceSnapshot) => void>();
    private uiUnsubscribe: (() => void) | null = null;
    private inFlightSync: Promise<SyncServiceSnapshot> | null = null;
    private inFlightRefresh: Promise<SyncServiceSnapshot> | null = null;

    getSnapshot(): SyncServiceSnapshot {
        return this.snapshot;
    }

    subscribe(listener: (snapshot: SyncServiceSnapshot) => void): () => void {
        this.ensureUiSubscription();
        this.listeners.add(listener);
        listener(this.snapshot);
        return () => {
            this.listeners.delete(listener);
            if (this.listeners.size === 0 && this.uiUnsubscribe) {
                this.uiUnsubscribe();
                this.uiUnsubscribe = null;
            }
        };
    }

    async refresh(): Promise<SyncServiceSnapshot> {
        if (this.inFlightRefresh) return this.inFlightRefresh;
        this.inFlightRefresh = this.runRefresh().finally(() => {
            this.inFlightRefresh = null;
        });
        return this.inFlightRefresh;
    }

    async syncNow(options?: SyncNowOptions): Promise<SyncServiceSnapshot> {
        if (this.inFlightSync) return this.inFlightSync;
        this.inFlightSync = this.runSyncNow(options).finally(() => {
            this.inFlightSync = null;
        });
        return this.inFlightSync;
    }

    async cancel(): Promise<void> {
        try {
            const orch = await import("../lib/sync-orchestrator");
            const cancelFn = Object.getOwnPropertyDescriptor(orch, "cancelRunningSync")?.value as
                | (() => void)
                | undefined;
            cancelFn?.();
        } catch {
            // Partial mocks in unit tests may omit cancelRunningSync.
        }
        this.updateTransports({
            p2p: { ...this.snapshot.p2p, status: "idle", message: "Sync cancelled" },
            cloud: { ...this.snapshot.cloud, status: "idle", message: "Sync cancelled" },
        });
    }

    private ensureUiSubscription(): void {
        if (this.uiUnsubscribe) return;
        let prev = useUIStore.getState();
        this.uiUnsubscribe = useUIStore.subscribe((next) => {
            if (
                next.deviceSyncStatus === prev.deviceSyncStatus
                && next.deviceSyncMessage === prev.deviceSyncMessage
                && next.activeSyncPeerId === prev.activeSyncPeerId
                && next.deviceSyncAt === prev.deviceSyncAt
            ) {
                prev = next;
                return;
            }
            prev = next;
            this.applyUiStoreUpdate(next);
        });
    }

    private applyUiStoreUpdate(state: ReturnType<typeof useUIStore.getState>): void {
        const isCloudEvent = state.activeSyncPeerId === CLOUD_PEER_ID;
        const p2p = { ...this.snapshot.p2p };
        const cloud = { ...this.snapshot.cloud };
        const mappedStatus: TransportStatus =
            state.deviceSyncStatus === "syncing"
                ? "syncing"
                : state.deviceSyncStatus === "synced"
                  ? "synced"
                  : state.deviceSyncStatus === "error"
                    ? "error"
                    : "idle";

        if (isCloudEvent) {
            cloud.configured = true;
            cloud.status = mappedStatus;
            cloud.message = state.deviceSyncMessage ?? cloud.message;
            if (mappedStatus === "synced") {
                cloud.actionRequired = "none";
                cloud.rateLimited = false;
                cloud.lastSyncedAt = state.deviceSyncAt ?? new Date().toISOString();
            } else if (mappedStatus === "error" && state.deviceSyncMessage) {
                const lower = state.deviceSyncMessage.toLowerCase();
                if (lower.includes("30/day") || lower.includes("daily") || lower.includes("rate limit")) {
                    cloud.actionRequired = "rate_limited";
                    cloud.rateLimited = true;
                    cloud.message = FREE_DAILY_LIMIT_MESSAGE;
                } else if (lower.includes("locked") || lower.includes("passphrase")) {
                    cloud.actionRequired = "locked";
                }
            }
        } else if (state.activeSyncPeerId || p2p.configured || mappedStatus !== "idle") {
            p2p.status = mappedStatus;
            p2p.message = state.deviceSyncMessage ?? p2p.message;
            if (mappedStatus === "synced") {
                p2p.actionRequired = "none";
                p2p.lastSyncedAt = state.deviceSyncAt ?? new Date().toISOString();
            }
        }

        const lastSyncedAt = state.deviceSyncAt ?? this.snapshot.lastSyncedAt;
        this.updateTransports({ p2p, cloud, lastSyncedAt });
    }

    private updateTransports(patch: {
        p2p?: SyncServiceSnapshot["p2p"];
        cloud?: SyncServiceSnapshot["cloud"];
        lastSyncedAt?: string;
    }): void {
        const p2p = patch.p2p ?? this.snapshot.p2p;
        const cloud = patch.cloud ?? this.snapshot.cloud;
        const summary = deriveSyncOverallSummary(p2p, cloud);
        const lastSyncedAt =
            patch.lastSyncedAt
            ?? cloud.lastSyncedAt
            ?? p2p.lastSyncedAt
            ?? this.snapshot.lastSyncedAt;
        this.snapshot = {
            ...summary,
            syncing: summary.overall === "syncing",
            lastSyncedAt,
            p2p,
            cloud,
        };
        for (const listener of [...this.listeners]) {
            listener(this.snapshot);
        }
    }

    private async runRefresh(): Promise<SyncServiceSnapshot> {
        if (!isTauri()) {
            try {
                const { webFetchAccountStatus } = await import("../lib/web-cloud-sync");
                const webStatus = await webFetchAccountStatus();
                const actionRequired: SyncActionRequired = !webStatus.signedIn
                    ? "sign_in"
                    : !webStatus.keyUnlocked
                      ? "locked"
                      : "none";
                const cloud: SyncServiceSnapshot["cloud"] = {
                    ...this.snapshot.cloud,
                    configured: Boolean(webStatus.signedIn),
                    signedIn: Boolean(webStatus.signedIn),
                    keyUnlocked: Boolean(webStatus.keyUnlocked),
                    keyEpoch: webStatus.keyEpoch,
                    autoSync: webStatus.autoSync,
                    actionRequired,
                    lastSyncedAt: webStatus.lastCloudSyncAt ?? this.snapshot.cloud.lastSyncedAt,
                };
                this.updateTransports({
                    cloud,
                    lastSyncedAt: webStatus.lastCloudSyncAt ?? this.snapshot.lastSyncedAt,
                });
            } catch {
                // Keep prior snapshot when offline.
            }
            return this.snapshot;
        }

        const [devices, cloudStatus] = await Promise.all([
            import("../lib/device-sync")
                .then((m) => m.getPairedDevices())
                .catch(() => []),
            import("../lib/cloud-sync")
                .then((m) => {
                    const statusFn = Object.getOwnPropertyDescriptor(m, "cloudAuthStatus")?.value as
                        | (() => Promise<{
                            signedIn: boolean;
                            keyUnlocked: boolean;
                            keyEpoch?: number;
                            autoSync?: boolean | null;
                            lastCloudSyncAt?: string | null;
                        }>)
                        | undefined;
                    return typeof statusFn === "function" ? statusFn() : null;
                })
                .catch(() => null),
        ]);

        const p2p: SyncServiceSnapshot["p2p"] = {
            ...this.snapshot.p2p,
            configured: devices.length > 0,
            peerCount: devices.length,
            ...(devices.length === 0
                ? { status: "idle" as const, actionRequired: "none" as const, message: undefined }
                : {}),
        };
        const cloud: SyncServiceSnapshot["cloud"] = cloudStatus
            ? cloudStatus.signedIn
                ? {
                    ...this.snapshot.cloud,
                    configured: true,
                    signedIn: true,
                    keyUnlocked: Boolean(cloudStatus.keyUnlocked),
                    keyEpoch: cloudStatus.keyEpoch,
                    autoSync: cloudStatus.autoSync,
                    lastSyncedAt: cloudStatus.lastCloudSyncAt ?? this.snapshot.cloud.lastSyncedAt,
                    actionRequired: !cloudStatus.keyUnlocked
                        ? "locked"
                        : this.snapshot.cloud.actionRequired === "locked"
                          ? "none"
                          : this.snapshot.cloud.actionRequired,
                }
                : {
                    ...this.snapshot.cloud,
                    configured: false,
                    signedIn: false,
                    keyUnlocked: false,
                    keyEpoch: 0,
                    autoSync: cloudStatus.autoSync,
                    status: "idle",
                    actionRequired: "none",
                    rateLimited: false,
                    message: undefined,
                }
            : this.snapshot.cloud;

        this.updateTransports({
            p2p,
            cloud,
            lastSyncedAt: cloud.lastSyncedAt ?? this.snapshot.lastSyncedAt,
        });
        return this.snapshot;
    }

    private async runSyncNow(options?: SyncNowOptions): Promise<SyncServiceSnapshot> {
        const ui = useUIStore.getState();

        if (!isTauri()) {
            this.updateTransports({
                cloud: { ...this.snapshot.cloud, status: "syncing", message: "Syncing Cloud library..." },
            });
            ui.setDeviceSyncStatus("syncing", "Syncing Cloud library...", CLOUD_PEER_ID);
            try {
                const { webFetchAccountStatus, webCloudSyncNow } = await import("../lib/web-cloud-sync");
                const webStatus = await webFetchAccountStatus();
                if (!webStatus.signedIn) {
                    ui.setDeviceSyncStatus("idle");
                    this.updateTransports({
                        cloud: {
                            ...this.snapshot.cloud,
                            configured: false,
                            signedIn: false,
                            keyUnlocked: false,
                            status: "idle",
                            actionRequired: "sign_in",
                            message: "Sign in to Cloud Sync",
                        },
                    });
                    options?.onWebNeedSignIn?.();
                    return this.snapshot;
                }
                if (!webStatus.keyUnlocked) {
                    ui.setDeviceSyncStatus("idle");
                    this.updateTransports({
                        cloud: {
                            ...this.snapshot.cloud,
                            configured: true,
                            signedIn: true,
                            keyUnlocked: false,
                            keyEpoch: webStatus.keyEpoch,
                            status: "idle",
                            actionRequired: "locked",
                            message: "Unlock Cloud Sync key",
                        },
                    });
                    if ((webStatus.keyEpoch ?? 0) === 0) {
                        options?.onNeedSetup?.();
                    } else {
                        options?.onWebUnlock?.();
                    }
                    return this.snapshot;
                }

                await webCloudSyncNow();
                const syncedAt = new Date().toISOString();
                ui.setDeviceSyncStatus("synced", undefined, syncedAt, CLOUD_PEER_ID);
                this.updateTransports({
                    cloud: {
                        ...this.snapshot.cloud,
                        configured: true,
                        signedIn: true,
                        keyUnlocked: true,
                        keyEpoch: webStatus.keyEpoch,
                        autoSync: webStatus.autoSync,
                        status: "synced",
                        actionRequired: "none",
                        rateLimited: false,
                        lastSyncedAt: syncedAt,
                        message: "Cloud synced",
                    },
                    lastSyncedAt: syncedAt,
                });
                options?.onWebSynced?.();
            } catch (error: unknown) {
                const { action, message } = classifyCloudErrorAction(error);
                ui.setDeviceSyncStatus("error", message, undefined, CLOUD_PEER_ID);
                this.updateTransports({
                    cloud: {
                        ...this.snapshot.cloud,
                        status: "error",
                        actionRequired: action,
                        rateLimited: action === "rate_limited",
                        message,
                    },
                });
            }
            return this.snapshot;
        }

        const [pairedDevices, cloudStatus] = await Promise.all([
            import("../lib/device-sync")
                .then((m) => m.getPairedDevices())
                .catch(() => []),
            import("../lib/cloud-sync")
                .then((m) => {
                    const statusFn = Object.getOwnPropertyDescriptor(m, "cloudAuthStatus")?.value as
                        | (() => Promise<{ signedIn: boolean; keyUnlocked: boolean; keyEpoch?: number; autoSync?: boolean | null }>)
                        | undefined;
                    return typeof statusFn === "function" ? statusFn() : null;
                })
                .catch(() => null),
        ]);

        const cloudReady = Boolean(cloudStatus?.signedIn && cloudStatus?.keyUnlocked);
        const cloudLocked = Boolean(cloudStatus?.signedIn && !cloudStatus?.keyUnlocked);

        if (pairedDevices.length === 0 && !cloudReady) {
            if (cloudLocked) {
                this.updateTransports({
                    p2p: { ...this.snapshot.p2p, configured: false, peerCount: 0, status: "idle" },
                    cloud: {
                        ...this.snapshot.cloud,
                        configured: true,
                        signedIn: true,
                        keyUnlocked: false,
                        status: "idle",
                        actionRequired: "locked",
                        message: "Cloud Sync key is locked",
                    },
                });
            }
            options?.onNeedSetup?.();
            return this.snapshot;
        }

        this.updateTransports({
            p2p: {
                ...this.snapshot.p2p,
                configured: pairedDevices.length > 0,
                peerCount: pairedDevices.length,
                status: pairedDevices.length > 0 ? "syncing" : "idle",
            },
            cloud: {
                ...this.snapshot.cloud,
                configured: Boolean(cloudStatus?.signedIn),
                signedIn: Boolean(cloudStatus?.signedIn),
                keyUnlocked: Boolean(cloudStatus?.keyUnlocked),
                keyEpoch: cloudStatus?.keyEpoch,
                autoSync: cloudStatus?.autoSync,
                status: cloudReady ? "syncing" : "idle",
                actionRequired: cloudLocked ? "locked" : "none",
            },
        });

        try {
            const { syncAllPairedDevices } = await import("../lib/sync-orchestrator");
            await syncAllPairedDevices(pairedDevices.map((d) => d.deviceId), true);
            const after = useUIStore.getState();
            const syncedAt = after.deviceSyncAt ?? new Date().toISOString();
            const hadError = after.deviceSyncStatus === "error";
            if (hadError && after.activeSyncPeerId === CLOUD_PEER_ID) {
                const classified = classifyCloudErrorAction(after.deviceSyncMessage ?? "Cloud Sync failed");
                this.updateTransports({
                    p2p: {
                        ...this.snapshot.p2p,
                        status: pairedDevices.length > 0 ? "synced" : "idle",
                    },
                    cloud: {
                        ...this.snapshot.cloud,
                        status: "error",
                        actionRequired: classified.action,
                        rateLimited: classified.action === "rate_limited",
                        message: classified.message,
                    },
                });
            } else {
                this.updateTransports({
                    p2p: {
                        ...this.snapshot.p2p,
                        status: pairedDevices.length > 0 ? (hadError ? "error" : "synced") : "idle",
                        lastSyncedAt: pairedDevices.length > 0 && !hadError ? syncedAt : this.snapshot.p2p.lastSyncedAt,
                    },
                    cloud: {
                        ...this.snapshot.cloud,
                        status: cloudReady ? (hadError ? "error" : "synced") : "idle",
                        actionRequired: cloudLocked ? "locked" : "none",
                        rateLimited: false,
                        lastSyncedAt: cloudReady && !hadError ? syncedAt : this.snapshot.cloud.lastSyncedAt,
                    },
                    lastSyncedAt: !hadError ? syncedAt : this.snapshot.lastSyncedAt,
                });
            }
        } catch (error: unknown) {
            const message = extractErrorMessage(error);
            ui.setDeviceSyncStatus("error", message);
            const classified = classifyCloudErrorAction(error);
            this.updateTransports({
                p2p: {
                    ...this.snapshot.p2p,
                    status:
                        pairedDevices.length > 0 && classified.action !== "rate_limited"
                            ? "error"
                            : "idle",
                    message: classified.action === "rate_limited" ? undefined : message,
                },
                cloud: {
                    ...this.snapshot.cloud,
                    status: cloudReady ? "error" : "idle",
                    actionRequired: cloudReady ? classified.action : this.snapshot.cloud.actionRequired,
                    rateLimited: classified.action === "rate_limited",
                    message: classified.message,
                },
            });
        }
        return this.snapshot;
    }
}

export const syncService = new UnifiedSyncService();
