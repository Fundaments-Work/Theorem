
import { useState, useEffect, memo } from "react";
import type { KeyboardEvent } from "react";
import {
    Minus,
    Maximize2,
    X,
    Search,
    BarChart3,
    RefreshCw,
    Settings,
} from "lucide-react";
import { cn } from "../core/lib/utils";
import { isMobile, isTauri } from "../core/lib/env";
import { useUIStore } from "../core/store";
import { getPairedDevices } from "../core/lib/device-sync";
import { getSearchPlaceholder, hasSearchDomain, resolveSearchDomain } from "../core/lib/search/domain";
import { TheoremLogo } from "./TheoremLogo";
import { MomoIcon } from "../ui/MomoIcon";
import { useSupportPrompt } from "../core/lib/support-prompt";
import { openDeviceSyncSettings } from "../core/lib/settings-navigation";

interface AppTitlebarProps {
    title: string;
    className?: string;
}

const TITLEBAR_ICON_BUTTON =
    "ui-icon-btn !h-9 !w-9";
const TITLEBAR_WINDOW_BUTTON =
    "inline-flex h-9 w-11 items-center justify-center p-0 text-[color:var(--color-text-secondary)] transition-colors duration-200 ease-out hover:text-[color:var(--color-accent)]";
const TITLEBAR_CLOSE_BUTTON = `${TITLEBAR_WINDOW_BUTTON} hover:text-[color:var(--color-error)]`;

export const AppTitlebar = memo(function AppTitlebar({
    title,
    className,
}: AppTitlebarProps) {
    const [isMaximized, setIsMaximized] = useState(false);
    const [isMobileSearchOpen, setIsMobileSearchOpen] = useState(false);
    const [isQuickSyncing, setIsQuickSyncing] = useState(false);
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
    const showDesktopWindowControls = isTauriRuntime && !isMobileRuntime;
    const searchDomain = resolveSearchDomain({
        placement: "appTitlebar",
        route: currentRoute,
    });
    const isSearchVisible = hasSearchDomain(searchDomain);
    const searchPlaceholder = getSearchPlaceholder(searchDomain);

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
        setIsMobileSearchOpen(false);
    }, [currentRoute]);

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

        // Web (`read.fundaments.work`): run Cloud Sync directly if signed in & unlocked,
        // otherwise open Settings -> Cloud Sync.
        if (!isTauriRuntime) {
            setIsQuickSyncing(true);
            setDeviceSyncStatus("syncing", "Syncing Cloud library...");
            try {
                const { webFetchAccountStatus, webCloudSyncNow } = await import("../core/lib/web-cloud-sync");
                const status = await webFetchAccountStatus();
                if (!status.signedIn || !status.keyUnlocked) {
                    setDeviceSyncStatus("idle");
                    openDeviceSyncSettings();
                    return;
                }
                await webCloudSyncNow();
                setDeviceSyncStatus("synced", undefined, new Date().toISOString());
            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);
                setDeviceSyncStatus("error", message);
            } finally {
                setIsQuickSyncing(false);
            }
            return;
        }

        setIsQuickSyncing(true);

        try {
            const pairedDevices = await getPairedDevices();

            if (pairedDevices.length === 0) {
                openDeviceSyncSettings();
                return;
            }

            // Every paired device, one after another (was only the first).
            const { syncAllPairedDevices } = await import("../core/lib/sync-orchestrator");
            await syncAllPairedDevices(pairedDevices.map((d) => d.deviceId), true);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            setDeviceSyncStatus("error", message);
        } finally {
            setIsQuickSyncing(false);
        }
    };

    return (
        <header
            className={cn(
                "w-full z-50 select-none border-b border-[var(--color-border)] bg-[var(--color-surface)]",
                "px-4 pb-2 pt-[max(var(--safe-area-top),4px)] lg:py-0",
                showDesktopWindowControls ? "lg:pl-14 lg:pr-2" : "lg:px-14",
                className
            )}
            data-tauri-drag-region={showDesktopWindowControls ? "true" : undefined}
        >
            <div
                className="flex h-12 items-center justify-between gap-3 sm:gap-4 lg:h-11"
                data-tauri-drag-region={showDesktopWindowControls ? "true" : undefined}
            >
                
                {/* "deep": the title text drags too. Double-click maximizes through the drag
                    region itself; a React handler on top would toggle a second time. */}
                <div
                    className="flex items-center gap-2 shrink-0 min-w-0"
                    data-tauri-drag-region={showDesktopWindowControls ? "deep" : undefined}
                >

                    <button
                        onClick={() => {
                            if (currentRoute !== "library") {
                                setRoute("library");
                            }
                        }}
                        className="sm:hidden inline-flex items-center p-1 -ml-1"
                        aria-label="Go to Library"
                    >
                        <div>
                            <TheoremLogo size={24} />
                        </div>
                    </button>

                    {/* Visually hidden on phones (the logo takes the space) while pages render their own h1 headings. */}
                    <span className="sr-only sm:not-sr-only sm:block font-sans text-sm text-[color:var(--color-text-primary)] truncate">
                        {getPageTitle()}
                    </span>
                </div>

                {isSearchVisible && (
                    <div
                        className="hidden sm:flex flex-1 max-w-[32rem] lg:max-w-[36rem] xl:max-w-[42rem] mx-2 sm:mx-4 lg:mx-6 min-w-[14rem]"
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
                                    "w-full h-9 pl-8 text-xs sm:text-sm bg-[var(--color-surface)] border border-[var(--color-border)] text-[color:var(--color-text-primary)] placeholder:text-[color:var(--color-text-muted)] hover:border-[var(--color-border-strong)] focus:border-[var(--color-accent)] focus:outline-hidden transition-colors shadow-xs",
                                    searchQuery ? "pr-8" : "pr-3"
                                )}
                            />
                            {searchQuery && (
                                <button
                                    type="button"
                                    onClick={() => useUIStore.getState().clearSearch()}
                                    className="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 flex items-center justify-center text-[color:var(--color-text-muted)] transition-colors hover:text-[color:var(--color-accent)] cursor-pointer"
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
                            onClick={() => setIsMobileSearchOpen((prev) => !prev)}
                            className={cn(
                                "sm:!hidden",
                                TITLEBAR_ICON_BUTTON
                            )}
                            aria-label={isMobileSearchOpen ? "Hide search" : "Search"}
                            data-active={isMobileSearchOpen ? "true" : undefined}
                            aria-pressed={isMobileSearchOpen}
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

                    <div className="flex items-center gap-1.5">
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
                                (deviceSyncStatus === "syncing" || isQuickSyncing) && "text-[color:var(--color-accent)]",
                                deviceSyncStatus === "error" && "text-[color:var(--color-error)]",
                            )}
                            title={
                                isQuickSyncing || deviceSyncStatus === "syncing"
                                    ? "Syncing devices..."
                                    : "Sync devices" + (lastSyncedLabel ? ` (${lastSyncedLabel})` : "")
                            }
                            data-active={
                                isQuickSyncing || deviceSyncStatus === "syncing"
                                    ? "true"
                                    : undefined
                            }
                            aria-pressed={isQuickSyncing || deviceSyncStatus === "syncing"}
                            aria-label="Sync devices"
                        >
                            <span className="relative inline-flex">
                                <RefreshCw
                                    className={cn(
                                        "w-[18px] h-[18px]",
                                        (deviceSyncStatus === "syncing" || isQuickSyncing) && "motion-safe:animate-spin",
                                    )}
                                />
                                <span
                                    className={cn(
                                        "absolute -bottom-px -right-px w-2.5 h-2.5 ring-2 ring-[var(--color-surface)] transition-colors duration-300",
                                        deviceSyncStatus === "idle" && "bg-[var(--color-text-muted)]",
                                        deviceSyncStatus === "syncing" && "bg-[var(--color-warning)] animate-pulse",
                                        deviceSyncStatus === "synced" && "bg-[var(--color-success)]",
                                        deviceSyncStatus === "error" && "bg-[var(--color-error)]",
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
                    </div>

                    {/* Phones: Statistics and Settings sit here, the bottom bar holds the five
                        destinations. Desktop has both at the foot of the rail. */}
                    <button
                        onClick={() => setRoute("statistics")}
                        className={cn("md:!hidden", TITLEBAR_ICON_BUTTON)}
                        aria-label="Statistics"
                        data-active={currentRoute === "statistics" ? "true" : undefined}
                        aria-pressed={currentRoute === "statistics"}
                    >
                        <BarChart3 className="w-5 h-5" />
                    </button>

                    <button
                        onClick={() => setRoute("settings")}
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
                                onClick={handleMinimize}
                                className={TITLEBAR_WINDOW_BUTTON}
                                title="Minimize"
                                aria-label="Minimize"
                            >
                                <Minus className="w-4 h-4" />
                            </button>
                            <button
                                onClick={handleMaximize}
                                className={TITLEBAR_WINDOW_BUTTON}
                                title={isMaximized ? "Restore" : "Maximize"}
                                aria-label={isMaximized ? "Restore" : "Maximize"}
                            >
                                <Maximize2 className="w-4 h-4" />
                            </button>
                            <button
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
                            className="w-full h-10 pl-9 pr-10 text-sm bg-[var(--color-surface)] border border-[var(--color-border)] text-[color:var(--color-text-primary)] placeholder:text-[color:var(--color-text-muted)] focus:border-[var(--color-accent)] focus:outline-hidden transition-colors shadow-xs"
                        />
                        <button
                            onClick={() => {
                                useUIStore.getState().clearSearch();
                                setIsMobileSearchOpen(false);
                            }}
                            className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-[color:var(--color-text-muted)] hover:text-[color:var(--color-text-primary)] transition-colors cursor-pointer"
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
