/** The part of `sync-orchestrator` that starting auto sync needs. */
export interface AutoSyncModule {
    ensureResponderSyncReady(): Promise<unknown>;
    subscribeZustandToIrohDocs(): () => void;
    startAutoSync(): Promise<unknown>;
    stopAutoSync(): void;
}

export interface TransportHostModule extends AutoSyncModule {
    hasConfiguredTransports?(): Promise<{ p2p: boolean; cloudAuto: boolean }>;
}

function report(step: string, error: unknown): void {
    console.error(`[Sync] ${step} failed during startup:`, error);
}

/**
 * Decouples transport initialization (P2P responder + store bridge + live Cloud SSE
 * / lifecycle listeners) from `deviceSync.autoSyncEnabled`, so disabling periodic P2P
 * auto-sync never stops incoming peer syncs or unlocked Cloud sync listeners.
 */
export function bootstrapTransportHost(
    loadSync: () => Promise<TransportHostModule>,
    delayMs: number,
): () => void {
    let cancelled = false;
    let sync: TransportHostModule | null = null;
    let bridgeCleanup: (() => void) | null = null;
    let startRequested = false;

    const stopStarted = () => {
        const cleanupBridge = bridgeCleanup;
        bridgeCleanup = null;
        cleanupBridge?.();
        if (startRequested && sync) {
            startRequested = false;
            sync.stopAutoSync();
        }
    };

    const bootstrap = async () => {
        try {
            sync = await loadSync();
        } catch (error) {
            report("Loading the sync module", error);
            return;
        }
        if (cancelled) return;

        let p2pConfigured = true;
        if (typeof sync.hasConfiguredTransports === "function") {
            try {
                const status = await sync.hasConfiguredTransports();
                p2pConfigured = status.p2p;
            } catch {
                p2pConfigured = false;
            }
        }
        if (cancelled) return;

        if (p2pConfigured) {
            try {
                await sync.ensureResponderSyncReady();
            } catch (error) {
                report("Preparing the sync responder", error);
            }
            if (cancelled) return;
        }

        try {
            bridgeCleanup = sync.subscribeZustandToIrohDocs();
        } catch (error) {
            report("Subscribing stores to sync", error);
        }
        if (cancelled) {
            stopStarted();
            return;
        }

        startRequested = true;
        try {
            await sync.startAutoSync();
        } catch (error) {
            report("Starting auto sync", error);
        }
        if (cancelled) stopStarted();
    };

    const timer = setTimeout(() => {
        void bootstrap();
    }, delayMs);

    return () => {
        cancelled = true;
        clearTimeout(timer);
        stopStarted();
    };
}

/**
 * Start auto sync `delayMs` after the call and return the effect cleanup.
 *
 * The cleanup can run at any point, including while one of the steps is
 * still awaiting: whatever has started by then (or starts afterwards) is
 * stopped, so no auto-sync interval outlives the effect. The sync module is
 * passed as a loader so it stays out of the startup bundle.
 */
export function bootstrapAutoSync(
    loadSync: () => Promise<AutoSyncModule>,
    autoSyncEnabled: boolean,
    delayMs: number,
): () => void {
    let cancelled = false;
    let sync: AutoSyncModule | null = null;
    let bridgeCleanup: (() => void) | null = null;
    let startRequested = false;

    const stopStarted = () => {
        const cleanupBridge = bridgeCleanup;
        bridgeCleanup = null;
        cleanupBridge?.();
        if (startRequested && sync) {
            startRequested = false;
            sync.stopAutoSync();
        }
    };

    const bootstrap = async () => {
        try {
            sync = await loadSync();
        } catch (error) {
            report("Loading the sync module", error);
            return;
        }
        if (cancelled) return;

        if (!autoSyncEnabled) {
            sync.stopAutoSync();
            return;
        }

        try {
            await sync.ensureResponderSyncReady();
        } catch (error) {
            report("Preparing the sync responder", error);
        }
        if (cancelled) return;

        try {
            bridgeCleanup = sync.subscribeZustandToIrohDocs();
        } catch (error) {
            report("Subscribing stores to sync", error);
        }

        // Marked before the await: a cleanup that lands while it is in flight
        // must still stop the interval it arms.
        startRequested = true;
        try {
            await sync.startAutoSync();
        } catch (error) {
            report("Starting auto sync", error);
        }
        if (cancelled) stopStarted();
    };

    const timer = setTimeout(() => {
        void bootstrap();
    }, delayMs);

    return () => {
        cancelled = true;
        clearTimeout(timer);
        stopStarted();
    };
}
