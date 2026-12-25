import { memo } from "react";
import { useUIStore } from "../../core/store";
import { isNavItemActive } from "./nav-items";
import { usePrimaryDestinations } from "./use-primary-destinations";

export { isNavItemActive };

// The same visible destinations, in the same order, as the desktop rail.
// Settings and Statistics live in the top bar on phones; Bookmarks is a tab inside Workbench.
export const BottomNav = memo(function BottomNav() {
    const destinations = usePrimaryDestinations();
    const currentRoute = useUIStore((state) => state.currentRoute);
    const setRoute = useUIStore((state) => state.setRoute);
    return (
        <nav aria-label="Primary navigation" className="ui-bottom-nav fixed bottom-0 left-0 right-0 z-[var(--z-nav)] pb-[var(--safe-area-bottom)] pl-[var(--safe-area-left)] pr-[var(--safe-area-right)] md:hidden">
            <ul className="ui-bottom-nav-list px-1 sm:px-2">
                {destinations.map((item) => {
                    const isActive = isNavItemActive(item, currentRoute);
                    return (
                        <li key={item.id} className="flex-1 min-w-0">
                            <button
                                type="button"
                                onClick={() => {
                                    if (!isActive) {
                                        setRoute(item.id);
                                        if (item.id !== "library") {
                                            sessionStorage.removeItem("theorem-selected-shelf");
                                        }
                                    }
                                }}
                                className="ui-bottom-nav-btn"
                                data-active={isActive ? "true" : undefined}
                                aria-current={isActive ? "page" : undefined}
                            >
                                <span className="ui-bottom-nav-pill">
                                    <item.Icon aria-hidden="true" className="h-[var(--icon-size-lg)] w-[var(--icon-size-lg)]" />
                                </span>
                                <span className="ui-bottom-nav-label max-w-full truncate px-1">{item.label}</span>
                            </button>
                        </li>
                    );
                })}
            </ul>
        </nav>
    );
});
