import { NAV_CONTROL_ICON } from "../../ui/toolbar-styles";
import { type ReactNode, memo } from "react";
import { BarChart3, Flame, Settings } from "lucide-react";
import { cn } from "../../core/lib/utils";
import { useUIStore } from "../../core/store";
import { useSettingsStore } from "../../core/store";
import type { AppRoute } from "../../core/types";
import { TheoremLogo } from "../TheoremLogo";
import { MomoIcon } from "../../ui/MomoIcon";
import { useSupportPrompt } from "../../core/lib/support-prompt";
import { isNavItemActive } from "./nav-items";
import { usePrimaryDestinations } from "./use-primary-destinations";

export const Sidebar = memo(function Sidebar() {
    const destinations = usePrimaryDestinations();
    const currentRoute = useUIStore((state) => state.currentRoute);
    const setRoute = useUIStore((state) => state.setRoute);
    const currentStreak = useSettingsStore((state) => state.stats.currentStreak);
    const { isEligible: showSupport, openSupport: handleSupportClick } = useSupportPrompt();

    const displayStreak = currentStreak > 0;

    const select = (id: AppRoute) => {
        if (currentRoute !== id) {
            setRoute(id);
            if (id !== "library") {
                sessionStorage.removeItem("theorem-selected-shelf");
            }
        }
    };

    // Same rule as the Fundaments.work activity bar: the open item is marked by a
    // lime edge, hover is the signal colour and never a background.
    const railButton = (id: AppRoute, label: string, icon: ReactNode, onClick: () => void, alsoActiveOn?: ReadonlyArray<AppRoute>) => {
        const isActive = isNavItemActive({ id, alsoActiveOn }, currentRoute);
        return (
            <button
                key={id}
                type="button"
                onClick={onClick}
                className={cn(
                    "group relative flex h-12 w-12 shrink-0 items-center justify-center",
                    isActive ? "text-[color:var(--color-accent)]" : "text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-accent)]",
                )}
                aria-label={label}
                aria-current={isActive ? "page" : undefined}
            >
                {isActive && <span className="absolute inset-y-0 left-0 w-0.5 bg-[color:var(--color-accent)]" aria-hidden="true" />}
                {icon}
                <span
                    className="pointer-events-none absolute left-full top-1/2 z-[var(--z-tooltip)] ml-1 hidden -translate-y-1/2 whitespace-nowrap border border-[var(--color-border)] bg-[var(--color-surface-elevated)] px-2 py-1 text-xs text-[color:var(--color-text-primary)] group-hover:flex group-focus-visible:flex"
                    aria-hidden="true"
                >
                    {label}
                </span>
            </button>
        );
    };

    return (
        <aside
            aria-label="Application sidebar"
            className="relative z-[var(--z-nav)] flex h-full w-[var(--layout-sidebar-width)] shrink-0 flex-col border-r border-[var(--color-border)] bg-[var(--color-background)]"
        >
            <div className="flex h-[var(--layout-sidebar-header-height)] items-center justify-center border-b border-[var(--color-border)]">
                <TheoremLogo size={24} className="shrink-0" />
            </div>
            <nav aria-label="Main navigation" className="flex flex-1 flex-col min-h-0">
                {destinations.map((item) =>
                    railButton(item.id, item.label, <item.Icon aria-hidden="true" className={NAV_CONTROL_ICON} />, () => select(item.id), item.alsoActiveOn),
                )}
            </nav>
            <div className="mt-auto flex flex-col">
                {displayStreak && (
                    <div className="flex flex-col items-center gap-0.5 py-2" aria-label={`${currentStreak} day streak`} title={`${currentStreak} day streak`}>
                        <Flame className={cn(NAV_CONTROL_ICON, "text-[color:var(--color-accent)]")} aria-hidden="true" />
                        <span className="font-mono text-[length:var(--font-size-2xs)] text-[color:var(--color-text-primary)]">
                            {currentStreak}
                            <span className="sr-only"> day streak</span>
                        </span>
                    </div>
                )}
                {showSupport && (
                    <button
                        type="button"
                        onClick={() => void handleSupportClick()}
                        className="group relative flex h-12 w-12 items-center justify-center text-[color:var(--color-text-secondary)] ui-signal-hover"
                        aria-label="Support Theorem on Buy Me Momo"
                    >
                        <MomoIcon className={NAV_CONTROL_ICON} />
                        <span
                            className="pointer-events-none absolute left-full top-1/2 z-[var(--z-tooltip)] ml-1 hidden -translate-y-1/2 whitespace-nowrap border border-[var(--color-border)] bg-[var(--color-surface-elevated)] px-2 py-1 text-xs text-[color:var(--color-text-primary)] group-hover:flex group-focus-visible:flex"
                            aria-hidden="true"
                        >
                            Support Theorem on Buy Me Momo
                        </span>
                    </button>
                )}
                {/* Utilities, apart from the destinations: the same pair phones keep in the top bar. */}
                {railButton("statistics", "Statistics", <BarChart3 className={NAV_CONTROL_ICON} />, () => select("statistics"))}
                {railButton("settings", "Settings", <Settings className={NAV_CONTROL_ICON} />, () => select("settings"))}
            </div>
        </aside>
    );
});
