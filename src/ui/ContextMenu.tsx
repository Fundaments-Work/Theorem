import * as React from "react";
import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";
import { ChevronLeft, ChevronRight } from "lucide-react";

export interface ContextMenuItem {
    id: string;
    label: string;
    icon?: React.ReactNode;
    shortcut?: string;
    onClick?: () => void;
    disabled?: boolean;
    separator?: boolean;
    danger?: boolean;
    /** Renders this entry as a submenu of `items` instead of a leaf action. */
    items?: ContextMenuItem[];
}

export interface ContextMenuProps {
    items: ContextMenuItem[];
    children: React.ReactNode;
    className?: string;
    /**
     * Render nested `items` in place — the same panel swaps to the group and
     * offers a Back row — instead of opening a flyout submenu.
     *
     * Required on viewports too narrow for a flyout: a submenu needs its own
     * width beside the parent (180-280px each), which overflows a phone. This
     * keeps the context-menu surface and position, so it still reads as the
     * menu you long-pressed rather than a separate dialog.
     */
    drilldown?: boolean;
}

const CONTENT_CLASS =
    "min-w-[var(--layout-dropdown-menu-min-width)] max-w-[var(--layout-dropdown-menu-max-width)] border border-[var(--color-border)] bg-[var(--color-surface)] py-1";

/**
 * Deliberately no `max-h-[var(--radix-*-content-available-height)]` here.
 *
 * That variable resolves to `--radix-popper-available-height`, which floating-ui
 * measures from the anchor's position in the placement direction. For a
 * `side="right"` submenu anchored to a row near the bottom of the screen, that
 * is only the space *below* the anchor — so clamping to it squashed the submenu
 * to a fraction of its height and left it scrolling ("broken half"), instead of
 * letting Radix shift the whole thing up into view.
 *
 * Overflow is prevented structurally instead: Radix flips and shifts content to
 * stay inside the viewport, and the library menu is a fixed eight rows, so it
 * never grows tall enough to need a cap.
 */
const ITEM_CLASS =
    "flex w-full items-center gap-2 px-4 py-2.5 min-h-11 sm:min-h-0 sm:py-2 text-left text-xs text-[color:var(--color-text-primary)] outline-none cursor-pointer data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50 data-[highlighted]:bg-[var(--color-surface-muted)] aria-[current]:bg-[var(--color-surface-muted)]";

/**
 * Portalled context menu.
 *
 * `depth` marks whether this is the root menu or a nested submenu; Radix requires
 * each nested level to portal into its own wrapper so it can position against the
 * viewport independently.
 */
const BACK_ID = "__context_menu_back__";

type InternalItem = ContextMenuItem & { __back?: boolean };

function MenuItems({
    items,
    depth,
    onBack,
}: {
    items: InternalItem[];
    depth: number;
    /** Present only in drilldown mode, where nested groups open in place. */
    onBack?: (group: ContextMenuItem) => void;
}) {
    return (
        <>
            {items.map((item) => {
                if (item.__back) {
                    return (
                        <ContextMenuPrimitive.Item
                            key={BACK_ID}
                            // Radix dismisses the menu on select by default; Back and
                            // group entries must keep it open.
                            onSelect={(event) => {
                                event.preventDefault();
                                onBack?.(item);
                            }}
                            className={ITEM_CLASS}
                        >
                            <span className="flex-shrink-0 w-4 h-4">
                                <ChevronLeft className="w-4 h-4" />
                            </span>
                            <span className="flex-1">{item.label}</span>
                        </ContextMenuPrimitive.Item>
                    );
                }
                if (item.separator) {
                    return (
                        <ContextMenuPrimitive.Separator
                            key={item.id}
                            className="mx-3 my-1 h-px bg-[var(--color-border)]"
                        />
                    );
                }

                const body = (
                    <>
                        {item.icon && <span className="flex-shrink-0 w-4 h-4">{item.icon}</span>}
                        <span className="flex-1">{item.label}</span>
                        {item.shortcut && (
                            <span className="ml-auto text-[0.6875rem] text-[color:var(--color-text-muted)]">
                                {item.shortcut}
                            </span>
                        )}
                        {item.items?.length && (
                            <ChevronRight className="w-3.5 h-3.5 shrink-0 text-[color:var(--color-text-muted)]" />
                        )}
                    </>
                );

                const shared = {
                    disabled: item.disabled,
                    className: item.danger
                        ? `${ITEM_CLASS} text-[color:var(--color-error)]`
                        : ITEM_CLASS,
                };

                if (item.items?.length) {
                    // Drilldown: swap this panel's contents instead of opening a
                    // second floating element beside it.
                    if (onBack) {
                        return (
                            <ContextMenuPrimitive.Item
                                key={item.id}
                                disabled={item.disabled}
                                onSelect={(event) => {
                                    // Keep the menu mounted so the panel can swap in
                                    // place rather than being dismissed.
                                    event.preventDefault();
                                    onBack(item);
                                }}
                                className={ITEM_CLASS}
                            >
                                {body}
                            </ContextMenuPrimitive.Item>
                        );
                    }

                    return (
                        <ContextMenuPrimitive.Sub key={item.id}>
                            <ContextMenuPrimitive.SubTrigger {...shared}>
                                {body}
                            </ContextMenuPrimitive.SubTrigger>
                            <ContextMenuPrimitive.Portal>
                                <ContextMenuPrimitive.SubContent
                                    className={`${CONTENT_CLASS} ${depth > 0 ? "z-[calc(var(--z-popover)+1)]" : "z-[var(--z-popover)]"}`}
                                    sideOffset={4}
                                    // Radix omits `side`/`align` from these props on
                                    // purpose (sub-content already opens right-aligned
                                    // to its trigger); `collisionPadding` keeps it off
                                    // the viewport edge and the notch on every side.
                                    collisionPadding={12}
                                >
                                    <MenuItems items={item.items} depth={depth + 1} onBack={onBack} />
                                </ContextMenuPrimitive.SubContent>
                            </ContextMenuPrimitive.Portal>
                        </ContextMenuPrimitive.Sub>
                    );
                }

                return (
                    <ContextMenuPrimitive.Item
                        key={item.id}
                        onSelect={item.onClick}
                        {...shared}
                    >
                        {body}
                    </ContextMenuPrimitive.Item>
                );
            })}
        </>
    );
}

export function ContextMenu({ items, children, className, drilldown }: ContextMenuProps) {
    // The group currently open in drilldown mode, so the panel can swap back.
    const [openGroup, setOpenGroup] = React.useState<ContextMenuItem | null>(null);

    const visibleItems: InternalItem[] =
        drilldown && openGroup?.items
            ? [
                // Radix's default align is "start", so the Back row sits where the
                // group entry was, keeping the panel the same size and position.
                { id: BACK_ID, label: openGroup.label, __back: true },
                ...openGroup.items,
            ]
            : items;

    return (
        <ContextMenuPrimitive.Root>
            <ContextMenuPrimitive.Trigger asChild>
                <div className={className}>{children}</div>
            </ContextMenuPrimitive.Trigger>

            <ContextMenuPrimitive.Portal>
                {/* Portalled to <body>, so this must clear every piece of page chrome.
                    It was on --z-dropdown (50) + 1 = 51 while the mobile bottom nav sits
                    at --z-nav (110), so long-pressing a library row opened the menu
                    underneath the bottom bar. --z-popover is the token that means
                    "floats above the page"; modals sit lower but cannot be open at the
                    same time (Radix traps focus). */}
                <ContextMenuPrimitive.Content
                    className={`${CONTENT_CLASS} z-[var(--z-popover)]`}
                    collisionPadding={12}
                    onCloseAutoFocus={() => setOpenGroup(null)}
                >
                    <MenuItems
                        items={visibleItems}
                        depth={0}
                        onBack={drilldown ? (group) => {
                            if (group.id === BACK_ID) setOpenGroup(null);
                            else setOpenGroup(group);
                        } : undefined}
                    />
                </ContextMenuPrimitive.Content>
            </ContextMenuPrimitive.Portal>
        </ContextMenuPrimitive.Root>
    );
}