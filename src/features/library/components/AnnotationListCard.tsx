import { memo, useEffect, useRef } from "react";
import type { CSSProperties, ReactNode } from "react";
import { MoreVertical } from "lucide-react";
import { cn } from "../../../core/lib/utils";
import { HighlightMatch } from "../../../ui";
import {
    annotationCardHeight,
    NOTE_LINE_PX,
    QUOTE_LINE_PX,
    type AnnotationCardBlocks,
    type CardLayout,
} from "./annotation-card-layout";

export interface AnnotationListCardMenuItem {
    label: string;
    onSelect: () => void;
    danger?: boolean;
}

interface AnnotationListCardProps extends AnnotationCardBlocks {
    id: string;
    typeLabel: string;
    dateLabel: string;
    sourceTitle: string;
    sourceAuthor: string;
    accentColor?: string;
    searchQuery?: string;
    /** From `computeCardLayout`; the same value sizes the virtual row. */
    layout: CardLayout;
    onToggleExpanded: (id: string) => void;
    menuItems: AnnotationListCardMenuItem[];
    menuOpen: boolean;
    onMenuOpenChange: (id: string | null) => void;
    /** Extra popover anchored under the menu button (e.g. the share menu). */
    popover?: ReactNode;
    onPopoverClose?: () => void;
    onOpen: () => void;
    openTitle: string;
}

/**
 * The card shared by the Workbench and Bookmarks lists. Renders at exactly
 * `annotationCardHeight(layout)`: text is clamped to the computed line counts,
 * and text past the collapsed cap is behind "Show more". The row hosting it must raise its z-index while `menuOpen` or the
 * popover is shown: virtual rows are transformed, so each is its own stacking
 * context and later rows would otherwise paint over the menu.
 */
function clampStyle(lines: number, lineHeightPx: number): CSSProperties {
    return {
        height: lines * lineHeightPx,
        display: "-webkit-box",
        WebkitBoxOrient: "vertical",
        WebkitLineClamp: lines,
    };
}

export const AnnotationListCard = memo(function AnnotationListCard({
    id,
    typeLabel: _typeLabel,
    dateLabel,
    sourceTitle,
    sourceAuthor,
    accentColor,
    quote,
    note,
    meta,
    searchQuery,
    layout,
    onToggleExpanded,
    menuItems,
    menuOpen,
    onMenuOpenChange,
    popover,
    onPopoverClose,
    onOpen,
    openTitle,
}: AnnotationListCardProps) {
    const pointerInsideRef = useRef(false);
    const popoverOpen = popover != null;
    const anyOpen = menuOpen || popoverOpen;

    // Outside-click / Escape close. A `fixed inset-0` backdrop cannot be used:
    // inside a transformed row `fixed` becomes row-relative and would only
    // cover this card. Inside-clicks are flagged by a React capture handler
    // rather than DOM `contains()`, so clicks inside portalled content (the
    // share studio modal) still count as inside.
    useEffect(() => {
        if (!anyOpen) return;
        const close = () => {
            if (menuOpen) onMenuOpenChange(null);
            if (popoverOpen) onPopoverClose?.();
        };
        const handlePointerDown = () => {
            const inside = pointerInsideRef.current;
            pointerInsideRef.current = false;
            if (!inside) close();
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") close();
        };
        document.addEventListener("pointerdown", handlePointerDown);
        document.addEventListener("keydown", handleKeyDown);
        return () => {
            document.removeEventListener("pointerdown", handlePointerDown);
            document.removeEventListener("keydown", handleKeyDown);
        };
    }, [anyOpen, menuOpen, popoverOpen, onMenuOpenChange, onPopoverClose]);

    return (
        <div
            className="group border border-[var(--color-border)] bg-[var(--color-surface)] p-5 transition-colors hover:border-[var(--color-accent)]"
            style={{
                borderLeft: `3px solid ${accentColor ?? "var(--color-border)"}`,
                height: annotationCardHeight(layout),
            }}
        >
            <div className="flex h-[44px] items-start justify-between mb-4">
                <div className="min-w-0 flex flex-col justify-center">
                    <button
                        type="button"
                        onClick={onOpen}
                        className="font-sans text-xs text-left text-[color:var(--color-text-primary)] truncate cursor-pointer hover:underline"
                        title={openTitle}
                    >
                        <HighlightMatch text={sourceTitle} query={searchQuery} />
                        {sourceAuthor && (
                            <>
                                <span className="text-[color:var(--color-text-muted)] font-normal mx-1.5 select-none">·</span>
                                <span className="text-[color:var(--color-text-secondary)] font-normal">
                                    <HighlightMatch text={sourceAuthor} query={searchQuery} />
                                </span>
                            </>
                        )}
                    </button>
                    <div className="mt-1 flex items-center gap-2 font-mono text-[10px] text-[color:var(--color-text-muted)]">
                        <span>{dateLabel}</span>
                    </div>
                </div>
                <div
                    className="relative"
                    onPointerDownCapture={() => {
                        pointerInsideRef.current = true;
                    }}
                >
                    <button
                        type="button"
                        onClick={() => onMenuOpenChange(menuOpen ? null : id)}
                        aria-label="Actions"
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        className="inline-flex min-h-11 min-w-11 sm:min-h-8 sm:min-w-8 items-center justify-center text-[color:var(--color-text-muted)] transition-opacity hover:text-[color:var(--color-text-primary)]"
                    >
                        <MoreVertical className="w-4 h-4" />
                    </button>
                    {menuOpen && (
                        <div role="menu" className="absolute right-0 top-full z-[var(--z-dropdown)] mt-1 w-40 border border-[var(--color-border)] bg-[var(--color-surface)] py-1">
                            {menuItems.map((item) => (
                                <button
                                    key={item.label}
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                        onMenuOpenChange(null);
                                        item.onSelect();
                                    }}
                                    className={cn(
                                        "w-full min-h-10 sm:min-h-0 whitespace-nowrap px-3 py-2 text-left font-sans text-[11px] hover:bg-[var(--color-surface-muted)]",
                                        item.danger
                                            ? "text-[color:var(--color-error)]"
                                            : "text-[color:var(--color-text-primary)]",
                                    )}
                                >
                                    {item.label}
                                </button>
                            ))}
                        </div>
                    )}
                    {popover}
                </div>
            </div>

            <button
                type="button"
                className="block w-full space-y-3 text-left cursor-pointer"
                onClick={onOpen}
                title={openTitle}
            >
                {quote && layout.quoteLines > 0 && (
                    <blockquote
                        className="overflow-hidden break-words pl-3 font-serif text-[17px] leading-[28px] text-[color:var(--color-text-primary)] hover:opacity-85 transition-opacity"
                        style={clampStyle(layout.quoteLines, QUOTE_LINE_PX)}
                    >
                        <HighlightMatch text={quote} query={searchQuery} />
                    </blockquote>
                )}
                {note && layout.noteLines > 0 && (
                    <p
                        className="overflow-hidden break-words font-serif text-[16px] leading-[26px] text-[color:var(--color-text-primary)] whitespace-pre-wrap hover:opacity-85 transition-opacity"
                        style={clampStyle(layout.noteLines, NOTE_LINE_PX)}
                    >
                        <HighlightMatch text={note} query={searchQuery} />
                    </p>
                )}
                {meta && (
                    <p className="h-[20px] truncate font-sans text-[11px] leading-[20px] text-[color:var(--color-text-muted)]">
                        {meta}
                    </p>
                )}
            </button>
            {layout.expandable && (
                <button
                    type="button"
                    onClick={() => onToggleExpanded(id)}
                    aria-expanded={layout.expanded}
                    className="mt-3 h-[20px] font-sans text-[11px] leading-[20px] text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)] hover:underline"
                >
                    {layout.expanded ? "Show less" : "Show more"}
                </button>
            )}
        </div>
    );
});
