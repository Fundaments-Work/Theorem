
import { useState, useEffect, memo, useRef, useCallback } from "react";
import type { KeyboardEvent, FormEvent } from "react";
import {
    Minus,
    Maximize2,
    X,
    Search,
    BarChart3,
    RefreshCw,
    Settings,
    Lock,
} from "lucide-react";
import { cn } from "../core/lib/utils";
import { isMobile, isTauri, useAndroidBackButton } from "../core/lib/env";
import { CLOUD_PORTAL_ACCOUNT_URL } from "../core/lib/distribution";
import { useUIStore } from "../core/store";
import type { SyncServiceSnapshot } from "../core/services/SyncService";
import { getSearchPlaceholder, hasSearchDomain, resolveSearchDomain } from "../core/lib/search/domain";
import { TheoremLogo } from "./TheoremLogo";
import { MomoIcon } from "../ui/MomoIcon";
import { useSupportPrompt } from "../core/lib/support-prompt";
import { openDeviceSyncSettings } from "../core/lib/settings-navigation";
import {
    notifyWebCloudUpdated,
    WEB_CLOUD_UPDATED_EVENT,
} from "../features/library/components/WebCloudSyncBanner";
import type { WebAccountStatus } from "../core/lib/web-cloud-sync";
import { toast } from "sonner";

interface AppTitlebarProps {
    title: string;
    className?: string;
}

const TITLEBAR_ICON_BUTTON =
    "ui-icon-btn h-11 w-11 sm:h-9 sm:w-9";
const TITLEBAR_WINDOW_BUTTON =
    "inline-flex h-9 w-11 items-center justify-center p-0 text-[color:var(--color-text-secondary)] transition-colors duration-200 ease-out hover:text-[color:var(--color-accent)]";
const TITLEBAR_CLOSE_BUTTON = `${TITLEBAR_WINDOW_BUTTON} hover:text-[color:var(--color-error)]`;

export const AppTitlebar = memo(function AppTitlebar({
    title,
    className,
}: AppTitlebarProps) {
    const [isMaximized, setIsMaximized] = useState(false);
    const [isMobileSearchOpen, setIsMobileSearchOpen] = useState(false);
    const mobileSearchTriggerRef = useRef<HTMLButtonElement>(null);
    const [isQuickSyncing, setIsQuickSyncing] = useState(false);
    const [syncSnapshot, setSyncSnapshot] = useState<SyncServiceSnapshot | null>(null);
    const currentRoute = useUIStore((state) => state.currentRoute);
    const searchQuery = useUIStore((state) => state.searchQuery);
    const setSearchQuery = useUIStore((state) => state.setSearchQuery);
    const commitSearch = useUIStore((state) => state.commitSearch);
    const setRoute = useUIStore((state) => state.setRoute);
    const setDeviceSyncStatus = useUIStore((state) => state.setDeviceSyncStatus);
    const deviceSyncStatus = useUIStore((state) => state.deviceSyncStatus);
    const deviceSyncAt = useUIStore((state) => state.deviceSyncAt);
    const isTauriRuntime = isTauri();
    const isMobileRuntime = isMobile();
    const { isEligible: showSupport, openSupport: handleSupportClick } = useSupportPrompt();
    const [lastSyncedLabel, setLastSyncedLabel] = useState("");
    const [webStatus, setWebStatus] = useState<WebAccountStatus | null>(null);
    const [webUnlockOpen, setWebUnlockOpen] = useState(false);
    const [webUnlockMode, setWebUnlockMode] = useState<"passphrase" | "recovery">("passphrase");
    const [webSecret, setWebSecret] = useState("");
    const [webUnlockError, setWebUnlockError] = useState<string | null>(null);
    const webPopoverRef = useRef<HTMLDivElement | null>(null);
    const showDesktopWindowControls = isTauriRuntime && !isMobileRuntime;
    const searchDomain = resolveSearchDomain({
        placement: "appTitlebar",
        route: currentRoute,
    });
    const isSearchVisible = hasSearchDomain(searchDomain);
    const searchPlaceholder = getSearchPlaceholder(searchDomain);

    useEffect(() => {
        let disposed = false;
        let unsub: (() => void) | undefined;
        void import("../core/services/SyncService").then(({ syncService }) => {
            if (disposed) return;
            unsub = syncService.subscribe((next) => {
                if (!disposed) setSyncSnapshot(next);
            });
            if (isTauriRuntime) {
                void syncService.refresh();
            }
        });
        return () => {
            disposed = true;
            unsub?.();
        };
    }, [isTauriRuntime]);

    useEffect(() => {
        if (!showDesktopWindowControls) {
            return;
        }

        const updateMaximizedState = async () => {
            try {
                const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
                const win = getCurrentWebviewWindow();
                const maximized = await win.isMaximized();
                setIsMaximized(maximized);
            } catch (err) {
                
                const isMax = window.innerWidth === window.screen.availWidth &&
                    window.innerHeight === window.screen.availHeight;
                setIsMaximized(isMax);
            }
        };

        let resizeTimer: ReturnType<typeof setTimeout> | null = null;

        const handleResize = () => {
            if (resizeTimer) clearTimeout(resizeTimer);
            resizeTimer = setTimeout(updateMaximizedState, 150);
        };

        window.addEventListener("resize", handleResize);
        updateMaximizedState();

        return () => {
            window.removeEventListener("resize", handleResize);
            if (resizeTimer) clearTimeout(resizeTimer);
        };
    }, [showDesktopWindowControls]);

    useEffect(() => {
        let disposed = false;
        let unsub: (() => void) | undefined;
        void import("../core/services/SyncService").then(({ syncService }) => {
            if (disposed) return;
            unsub = syncService.subscribe((next) => {
                if (!disposed) setSyncSnapshot(next);
            });
            if (isTauriRuntime) {
                void syncService.refresh();
            }
        });
        return () => {
            disposed = true;
            unsub?.();
        };
    }, [isTauriRuntime]);

    useEffect(() => {
        if (isTauriRuntime) return;
        let cancelled = false;
        const refreshWebStatus = async () => {
            try {
                const { webFetchAccountStatus } = await import("../core/lib/web-cloud-sync");
                const next = await webFetchAccountStatus();
                if (cancelled) return;
                setWebStatus(next);
                if (next.signedIn && next.keyUnlocked && next.lastCloudSyncAt) {
                    setDeviceSyncStatus("synced", undefined, next.lastCloudSyncAt);
                }
            } catch {
                // Ignore transient status failures.
            }
        };
        void refreshWebStatus();
        const onUpdated = () => void refreshWebStatus();
        window.addEventListener(WEB_CLOUD_UPDATED_EVENT, onUpdated);
        return () => {
            cancelled = true;
            window.removeEventListener(WEB_CLOUD_UPDATED_EVENT, onUpdated);
        };
    }, [isTauriRuntime, setDeviceSyncStatus]);

    useEffect(() => {
        let disposed = false;
        let unsub: (() => void) | undefined;
        void import("../core/services/SyncService").then(({ syncService }) => {
            if (disposed) return;
            unsub = syncService.subscribe((next) => {
                if (!disposed) setSyncSnapshot(next);
            });
            if (isTauriRuntime) {
                void syncService.refresh();
            }
        });
        return () => {
            disposed = true;
            unsub?.();
        };
    }, [isTauriRuntime]);

    useEffect(() => {
        if (!webUnlockOpen) return;
        const onDocClick = (e: MouseEvent) => {
            if (webPopoverRef.current && !webPopoverRef.current.contains(e.target as Node)) {
                setWebUnlockOpen(false);
            }
        };
        const onKeyDown = (e: globalThis.KeyboardEvent) => {
            if (e.key === "Escape") {
                setWebUnlockOpen(false);
            }
        };
        document.addEventListener("mousedown", onDocClick);
        document.addEventListener("keydown", onKeyDown);
        return () => {
            document.removeEventListener("mousedown", onDocClick);
            document.removeEventListener("keydown", onKeyDown);
        };
    }, [webUnlockOpen]);

    useAndroidBackButton(
        useCallback(() => {
            if (webUnlockOpen) {
                setWebUnlockOpen(false);
                return true;
            }
            if (isMobileSearchOpen) {
                setIsMobileSearchOpen(false);
                return true;
            }
            return false;
        }, [webUnlockOpen, isMobileSearchOpen])
    );

    useEffect(() => {
        let disposed = false;
        let unsub: (() => void) | undefined;
        void import("../core/services/SyncService").then(({ syncService }) => {
            if (disposed) return;
            unsub = syncService.subscribe((next) => {
                if (!disposed) setSyncSnapshot(next);
            });
            if (isTauriRuntime) {
                void syncService.refresh();
            }
        });
        return () => {
            disposed = true;
            unsub?.();
        };
    }, [isTauriRuntime]);

    useEffect(() => {
        setIsMobileSearchOpen(false);
    }, [currentRoute]);

    useEffect(() => {
        let disposed = false;
        let unsub: (() => void) | undefined;
        void import("../core/services/SyncService").then(({ syncService }) => {
            if (disposed) return;
            unsub = syncService.subscribe((next) => {
                if (!disposed) setSyncSnapshot(next);
            });
            if (isTauriRuntime) {
                void syncService.refresh();
            }
        });
        return () => {
            disposed = true;
            unsub?.();
        };
    }, [isTauriRuntime]);

    useEffect(() => {
        updateLastSyncedLabel();
        const interval = setInterval(updateLastSyncedLabel, 30000);
        return () => clearInterval(interval);
    }, [deviceSyncAt]);

    function updateLastSyncedLabel() {
        if (!deviceSyncAt) {
            setLastSyncedLabel("");
            return;
        }
        const seconds = Math.floor((Date.now() - new Date(deviceSyncAt).getTime()) / 1000);
        if (seconds < 10) {
            setLastSyncedLabel("just now");
        } else if (seconds < 60) {
            setLastSyncedLabel(`${seconds}s ago`);
        } else if (seconds < 3600) {
            setLastSyncedLabel(`${Math.floor(seconds / 60)}m ago`);
        } else if (seconds < 86400) {
            setLastSyncedLabel(`${Math.floor(seconds / 3600)}h ago`);
        } else {
            setLastSyncedLabel(`${Math.floor(seconds / 86400)}d ago`);
        }
    }

    useEffect(() => {
        let disposed = false;
        let unsub: (() => void) | undefined;
        void import("../core/services/SyncService").then(({ syncService }) => {
            if (disposed) return;
            unsub = syncService.subscribe((next) => {
                if (!disposed) setSyncSnapshot(next);
            });
            if (isTauriRuntime) {
                void syncService.refresh();
            }
        });
        return () => {
            disposed = true;
            unsub?.();
        };
    }, [isTauriRuntime]);

    useEffect(() => {
        if (!isSearchVisible) {
            setIsMobileSearchOpen(false);
        }
    }, [isSearchVisible]);

    const handleMinimize = async () => {
        if (!showDesktopWindowControls) {
            return;
        }
        try {
            const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
            const win = getCurrentWebviewWindow();
            await win.minimize();
        } catch (err) {
        }
    };

    const handleMaximize = async () => {
        if (!showDesktopWindowControls) {
            return;
        }
        try {
            const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
            const win = getCurrentWebviewWindow();
            if (isMaximized) {
                await win.unmaximize();
            } else {
                await win.maximize();
            }
        } catch (err) {
        }
    };

    const handleClose = async () => {
        if (!showDesktopWindowControls) {
            return;
        }
        try {
            const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
            const win = getCurrentWebviewWindow();
            await win.close();
        } catch (err) {
        }
    };

    const getPageTitle = () => {
        switch (currentRoute) {
            case "library":
                return "Library";
            case "reader":
                return "Books";

            case "settings":
                return "Settings";
            case "statistics":
                return "Statistics";
            case "annotations":
            case "bookmarks":
            case "vocabulary":
                return "Workbench";
            case "shelves":
                return "Shelves";
            case "feeds":
                return "Feeds";
            case "opds":
                return "Discover";
            default:
                return title;
        }
    };

    const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "Enter") {
            commitSearch();
        }
    };

    const handleQuickSync = async () => {
        // A round already running (auto-sync) is waited for, not refused.
        if (isQuickSyncing) {
            return;
        }

        setIsQuickSyncing(true);
        try {
            const { syncService } = await import("../core/services/SyncService");
            await syncService.syncNow({
                onNeedSetup: () => openDeviceSyncSettings(),
                onWebNeedSignIn: () => {
                    const returnNext = encodeURIComponent(`${window.location.origin}/`);
                    window.location.assign(`${CLOUD_PORTAL_ACCOUNT_URL}?next=${returnNext}`);
                },
                onWebUnlock: () => setWebUnlockOpen((prev) => !prev),
                onWebSynced: () => notifyWebCloudUpdated(),
            });
        } finally {
            setIsQuickSyncing(false);
        }
    };

    return (
        <header
            className={cn(
                "w-full z-[var(--z-nav)] select-none border-b border-[var(--color-border)] bg-[var(--color-surface)]",
                "pl-[max(1rem,var(--safe-area-left))] pr-[max(1rem,var(--safe-area-right))] pb-2 pt-[max(var(--safe-area-top),4px)] md:py-0",
                showDesktopWindowControls ? "lg:pl-14 lg:pr-2" : "lg:px-14",
                className
            )}
            data-tauri-drag-region={showDesktopWindowControls ? "true" : undefined}
        >
            <div
                className="flex h-12 items-center justify-between gap-3 sm:gap-4 md:h-11"
                data-tauri-drag-region={showDesktopWindowControls ? "true" : undefined}
            >
                
                {/* "deep": the title text drags too. Double-click maximizes through the drag
                    region itself; a React handler on top would toggle a second time. */}
                <div
                    className="flex items-center gap-2 shrink-0 min-w-0"
                >

                    <button
                        type="button"
                        onClick={() => {
                            if (currentRoute !== "library") {
                                setRoute("library");
                            }
                        }}
                        className="sm:hidden inline-flex min-h-11 min-w-11 items-center justify-center -ml-2"
                        aria-label="Go to Library"
                    >
                        <TheoremLogo size={24} />
                    </button>

                    {/* Visually hidden on phones (the logo takes the space) while pages render their own h1 headings. */}
                    <span
                        className="sr-only sm:not-sr-only sm:block font-sans text-sm text-[color:var(--color-text-primary)] truncate"
                        data-tauri-drag-region={showDesktopWindowControls ? "deep" : undefined}
                    >
                        {getPageTitle()}
                    </span>
                </div>

                {isSearchVisible && (
                    <div
                        className="hidden sm:flex flex-1 max-w-[var(--container-width-sm)] lg:max-w-[var(--container-width-md)] mx-2 sm:mx-4 lg:mx-6 min-w-[14rem]"
                        data-tauri-drag-region={showDesktopWindowControls ? "true" : undefined}
                    >
                        <div className="relative w-full">
                            <label htmlFor="app-search" className="sr-only">Search</label>
                            <Search className="w-4 h-4 text-[color:var(--color-text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                            <input
                                id="app-search"
                                type="text"
                                placeholder={searchPlaceholder}
                                value={searchQuery}
                                onChange={(e) => setSearchQuery(e.target.value)}
                                onKeyDown={handleSearchKeyDown}
                                className={cn(
                                    "w-full h-9 pl-8 text-xs sm:text-sm bg-[var(--color-surface)] border border-[var(--color-border-strong)] text-[color:var(--color-text-primary)] placeholder:text-[color:var(--color-text-muted)] focus:border-[var(--color-accent)] focus:outline-hidden transition-colors",
                                    searchQuery ? "pr-8" : "pr-3"
                                )}
                            />
                            {searchQuery && (
                                <button
                                    type="button"
                                    onClick={() => useUIStore.getState().clearSearch()}
                                    className="absolute right-1 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center text-[color:var(--color-text-muted)] transition-colors hover:text-[color:var(--color-accent)] cursor-pointer"
                                    aria-label="Clear search"
                                >
                                    <X className="w-3.5 h-3.5" />
                                </button>
                            )}
                        </div>
                    </div>
                )}

                <div
                    className={cn(
                        "flex items-center shrink-0",
                        showDesktopWindowControls ? "gap-0.5" : "gap-1",
                    )}
                >
                    {isSearchVisible && (
                        <button
                            ref={mobileSearchTriggerRef}
                            type="button"
                            onClick={() => setIsMobileSearchOpen((prev) => !prev)}
                            className={cn(
                                "sm:!hidden",
                                TITLEBAR_ICON_BUTTON
                            )}
                            aria-label={isMobileSearchOpen ? "Hide search" : "Search"}
                            data-active={isMobileSearchOpen ? "true" : undefined}
                            aria-pressed={isMobileSearchOpen}
                            aria-expanded={isMobileSearchOpen}
                        >
                            <Search className="w-5 h-5" />
                        </button>
                    )}

                    {isMobileRuntime && showSupport && (
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                void handleSupportClick();
                            }}
                            data-tauri-drag-region={undefined}
                            className={cn(
                                "sm:!hidden",
                                TITLEBAR_ICON_BUTTON,
                                "text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)]"
                            )}
                            title="Support Theorem"
                            aria-label="Support Theorem on Buy Me Momo"
                        >
                            <MomoIcon className="w-4 h-4" />
                        </button>
                    )}

                    <div className="relative flex items-center gap-1.5" ref={webPopoverRef}>
                        {!isTauriRuntime && webStatus && !webStatus.signedIn && (
                            <button
                                type="button"
                                onClick={() => {
                                    const returnNext = encodeURIComponent(`${window.location.origin}/`);
                                    window.location.assign(`${CLOUD_PORTAL_ACCOUNT_URL}?next=${returnNext}`);
                                }}
                                className="inline-flex min-h-9 items-center gap-1 px-2 text-[10px] sm:gap-1.5 sm:px-2.5 sm:text-xs border border-[var(--color-border)] text-[color:var(--color-text-secondary)] hover:border-[var(--color-accent)] hover:text-[color:var(--color-accent)] transition-colors"
                            >
                                Sign in
                            </button>
                        )}
                        {!isTauriRuntime && webStatus?.signedIn && !webStatus.keyUnlocked && (
                            <button
                                type="button"
                                onClick={() => {
                                    if ((webStatus.keyEpoch ?? 0) === 0) {
                                        openDeviceSyncSettings();
                                    } else {
                                        setWebUnlockOpen((v) => !v);
                                    }
                                }}
                                className="inline-flex min-h-9 items-center gap-1 px-2 text-[10px] sm:gap-1.5 sm:px-2.5 sm:text-xs border border-[var(--color-border)] text-[color:var(--color-text-secondary)] hover:border-[var(--color-accent)] hover:text-[color:var(--color-accent)] transition-colors"
                            >
                                <Lock className="w-3 h-3" />
                                <span>{(webStatus.keyEpoch ?? 0) === 0 ? "Set passphrase" : "Unlock sync"}</span>
                            </button>
                        )}
                        {lastSyncedLabel && (
                            <span className="hidden lg:block text-xs text-[color:var(--color-text-muted)] whitespace-nowrap">
                                {lastSyncedLabel}
                            </span>
                        )}
                        <button
                            onClick={() => {
                                void handleQuickSync();
                            }}
                            className={cn(
                                TITLEBAR_ICON_BUTTON,
                                (deviceSyncStatus === "syncing" || syncSnapshot?.syncing || isQuickSyncing) && "text-[color:var(--color-accent)]",
                                (deviceSyncStatus === "error" || syncSnapshot?.overall === "partialError") && "text-[color:var(--color-error)]",
                                syncSnapshot?.overall === "actionRequired" && "text-[color:var(--color-warning)]",
                            )}
                            title={
                                isQuickSyncing || deviceSyncStatus === "syncing" || syncSnapshot?.syncing
                                    ? "Syncing devices..."
                                    : syncSnapshot?.overall === "actionRequired" || syncSnapshot?.overall === "partialError"
                                      ? syncSnapshot.statusMessage
                                      : "Sync devices" + (lastSyncedLabel ? ` (${lastSyncedLabel})` : "")
                            }
                            data-active={
                                isQuickSyncing || deviceSyncStatus === "syncing" || syncSnapshot?.syncing
                                    ? "true"
                                    : undefined
                            }
                            aria-pressed={isQuickSyncing || deviceSyncStatus === "syncing" || syncSnapshot?.syncing}
                            aria-label="Sync devices"
                        >
                            <span className="relative inline-flex">
                                <RefreshCw
                                    className={cn(
                                        "w-[18px] h-[18px]",
                                        (deviceSyncStatus === "syncing" || syncSnapshot?.syncing || isQuickSyncing) && "motion-safe:animate-spin",
                                    )}
                                />
                                <span
                                    className={cn(
                                        "absolute -bottom-px -right-px w-2.5 h-2.5 ring-2 ring-[var(--color-surface)] transition-colors duration-300",
                                        (deviceSyncStatus === "syncing" || syncSnapshot?.syncing)
                                            ? "bg-[var(--color-warning)] animate-pulse"
                                            : syncSnapshot?.overall === "actionRequired"
                                              ? "bg-[var(--color-warning)]"
                                              : deviceSyncStatus === "error" || syncSnapshot?.overall === "partialError"
                                                ? "bg-[var(--color-error)]"
                                                : deviceSyncStatus === "synced" || syncSnapshot?.overall === "synced"
                                                  ? "bg-[var(--color-success)]"
                                                  : "bg-[var(--color-text-muted)]",
                                    )}
                                />
                            </span>
                        </button>
                        <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                            {deviceSyncStatus === "syncing" ? "Syncing with remote device"
                                : deviceSyncStatus === "synced" ? "Sync complete"
                                : deviceSyncStatus === "error" ? "Sync failed"
                                : ""}
                        </span>
                        {webUnlockOpen && !isTauriRuntime && (
                            <form
                                onSubmit={async (e: FormEvent) => {
                                    e.preventDefault();
                                    if (!webSecret.trim()) return;
                                    setIsQuickSyncing(true);
                                    setWebUnlockError(null);
                                    setDeviceSyncStatus("syncing", "Unlocking Cloud Sync...");
                                    try {
                                        const { webCloudKeyUnlock, webCloudSyncNow } = await import("../core/lib/web-cloud-sync");
                                        if (webUnlockMode === "passphrase") {
                                            await webCloudKeyUnlock(webSecret, undefined);
                                        } else {
                                            await webCloudKeyUnlock(undefined, webSecret);
                                        }
                                        setWebSecret("");
                                        const report = await webCloudSyncNow();
                                        setWebUnlockOpen(false);
                                        setDeviceSyncStatus("synced", undefined, new Date().toISOString());
                                        notifyWebCloudUpdated();
                                        toast.success(
                                            report.mergedEntries > 0
                                                ? `Synced ${report.mergedEntries} item(s)`
                                                : "Library unlocked and up to date",
                                        );
                                    } catch (err) {
                                        const msg = typeof err === "string" ? err : err instanceof Error ? err.message : String(err);
                                        setWebUnlockError(msg);
                                        setDeviceSyncStatus("error", msg);
                                    } finally {
                                        setIsQuickSyncing(false);
                                    }
                                }}
                                className="fixed inset-x-3 top-[calc(var(--safe-area-top)_+_3.5rem)] max-h-[calc(100dvh_-_var(--safe-area-top)_-_5rem)] overflow-y-auto border border-[var(--color-border)] bg-[var(--color-surface)] p-3 z-[var(--z-popover)] space-y-2.5 text-xs sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-2 sm:max-h-none sm:w-72 sm:overflow-visible"
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <span className="text-[color:var(--color-text-primary)]">Unlock Cloud Sync</span>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setWebUnlockMode((m) => (m === "passphrase" ? "recovery" : "passphrase"));
                                            setWebSecret("");
                                            setWebUnlockError(null);
                                        }}
                                        className="text-[11px] text-[color:var(--color-accent)] hover:underline"
                                    >
                                        {webUnlockMode === "passphrase" ? "Recovery key" : "Passphrase"}
                                    </button>
                                </div>
                                <input
                                    type={webUnlockMode === "passphrase" ? "password" : "text"}
                                    value={webSecret}
                                    onChange={(e) => setWebSecret(e.target.value)}
                                    placeholder={webUnlockMode === "passphrase" ? "Sync passphrase" : "24 recovery words"}
                                    autoFocus
                                    className="w-full min-h-11 sm:min-h-10 px-2.5 border border-[var(--color-border-strong)] bg-[var(--color-background)] text-[color:var(--color-text-primary)] text-xs focus:outline-none focus:border-[var(--color-accent)]"
                                    disabled={isQuickSyncing}
                                />
                                {webUnlockError && <p className="text-[color:var(--color-error)]">{webUnlockError}</p>}
                                <div className="flex items-center justify-between gap-2">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setWebUnlockOpen(false);
                                            openDeviceSyncSettings();
                                        }}
                                        className="text-[11px] text-[color:var(--color-text-muted)] hover:text-[color:var(--color-text-primary)]"
                                    >
                                        Settings
                                    </button>
                                    <button
                                        type="submit"
                                        disabled={isQuickSyncing || !webSecret.trim()}
                                        className="min-h-10 px-3 text-xs border border-[var(--color-accent)] text-[color:var(--color-accent)] hover:bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)] disabled:opacity-50"
                                    >
                                        {isQuickSyncing ? "Unlocking…" : "Unlock"}
                                    </button>
                                </div>
                            </form>
                        )}
                    </div>

                    {/* Phones: Statistics and Settings sit here, the bottom bar holds the five
                        destinations. Desktop has both at the foot of the rail. */}
                    <button
                        type="button"
                        onClick={() => {
                            setRoute("statistics");
                            sessionStorage.removeItem("theorem-selected-shelf");
                        }}
                        className={cn("md:!hidden", TITLEBAR_ICON_BUTTON)}
                        aria-label="Statistics"
                        data-active={currentRoute === "statistics" ? "true" : undefined}
                        aria-pressed={currentRoute === "statistics"}
                    >
                        <BarChart3 className="w-5 h-5" />
                    </button>

                    <button
                        type="button"
                        onClick={() => {
                            setRoute("settings");
                            sessionStorage.removeItem("theorem-selected-shelf");
                        }}
                        className={cn("md:!hidden", TITLEBAR_ICON_BUTTON)}
                        aria-label="Settings"
                        data-active={currentRoute === "settings" ? "true" : undefined}
                        aria-pressed={currentRoute === "settings"}
                    >
                        <Settings className="w-5 h-5" />
                    </button>

                    {showDesktopWindowControls && (
                        <div className="hidden sm:flex items-center ml-3 pl-3 border-l border-[var(--color-border)]">
                            <button
                                type="button"
                                onClick={handleMinimize}
                                className={TITLEBAR_WINDOW_BUTTON}
                                title="Minimize"
                                aria-label="Minimize"
                            >
                                <Minus className="w-4 h-4" />
                            </button>
                            <button
                                type="button"
                                onClick={handleMaximize}
                                className={TITLEBAR_WINDOW_BUTTON}
                                title={isMaximized ? "Restore" : "Maximize"}
                                aria-label={isMaximized ? "Restore" : "Maximize"}
                            >
                                <Maximize2 className="w-4 h-4" />
                            </button>
                            <button
                                type="button"
                                onClick={handleClose}
                                className={TITLEBAR_CLOSE_BUTTON}
                                title="Close"
                                aria-label="Close"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>
                    )}
                </div>
            </div>

            {isSearchVisible && isMobileSearchOpen && (
                <div className="mt-2 sm:hidden px-0.5">
                    <div className="relative w-full">
                        <Search className="w-4 h-4 text-[color:var(--color-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                            type="text"
                            aria-label={searchPlaceholder}
                            placeholder={searchPlaceholder}
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            onKeyDown={handleSearchKeyDown}
                            autoFocus
                            className="w-full h-11 pl-9 pr-12 text-sm bg-[var(--color-surface)] border border-[var(--color-border-strong)] text-[color:var(--color-text-primary)] placeholder:text-[color:var(--color-text-muted)] focus:border-[var(--color-accent)] focus:outline-hidden transition-colors"
                        />
                        <button
                            type="button"
                            onClick={() => {
                                useUIStore.getState().clearSearch();
                                setIsMobileSearchOpen(false);
                                requestAnimationFrame(() => mobileSearchTriggerRef.current?.focus());
                            }}
                            className="absolute right-0 top-1/2 -translate-y-1/2 h-11 w-11 flex items-center justify-center text-[color:var(--color-text-muted)] hover:text-[color:var(--color-text-primary)] transition-colors cursor-pointer"
                            title="Close search"
                            aria-label="Close search"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </div>
                </div>
            )}
        </header>
    );
});

export default AppTitlebar;
