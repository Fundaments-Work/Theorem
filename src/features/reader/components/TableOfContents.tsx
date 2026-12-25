
import { useState, useCallback, useMemo, useRef, useEffect, memo } from "react";
import { ChevronDown, ChevronRight, X, List } from "lucide-react";
import { cn } from "../../../core/lib/utils";
import { useAndroidBackButton } from "../../../core/lib/env";
import type { TocItem } from "../../../core/types";
import { Backdrop } from "../../../ui";
import { PdfPageGrid } from "./PdfPageGrid";

interface TableOfContentsProps {
    toc: TocItem[];
    visible: boolean;
    onClose: () => void;
    onNavigate: (href: string) => void;
    currentHref?: string;
    isPdf?: boolean;
    pdfHasOutline?: boolean;
    /** PDF only: enables the Pages (thumbnail) tab. */
    pdfPages?: {
        totalPages: number;
        currentPage: number;
        renderThumbnail: (pageNumber: number, cssWidth: number, signal: AbortSignal) => Promise<Blob | null>;
        getPageLabel?: (pageNumber: number) => string | undefined;
        onNavigatePage: (pageNumber: number) => void;
    };
    className?: string;
}

interface TocItemComponentProps {
    item: TocItem;
    depth: number;
    onNavigate: (href: string) => void;
    currentHref?: string;
    totalItems: number;
}

const TocItemComponent = memo(function TocItemComponent({ item, depth, onNavigate, currentHref, totalItems }: TocItemComponentProps) {
    const [isExpanded, setIsExpanded] = useState(true);
    const hasChildren = item.subitems && item.subitems.length > 0;
    const isActive = currentHref === item.href;
    const itemRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (isActive && itemRef.current) {
            const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
            itemRef.current.scrollIntoView({ behavior, block: "center" });
        }
    }, [isActive]);

    const handleToggle = useCallback((e: React.MouseEvent) => {
        e.stopPropagation();
        setIsExpanded((prev) => !prev);
    }, []);

    const indentSize = depth * 24; 

    return (
        <div ref={itemRef} className="group/item">
            <div
                className={cn(
                    "relative flex items-center py-3 px-4",
                    "transition-colors duration-200 ease-out",
                    "hover:bg-[var(--color-surface-muted)]",
                    isActive && "bg-[var(--color-accent-light)]"
                )}
                data-active={isActive}
            >
                <div
                    className={cn(
                        "absolute left-0 top-0 bottom-0 w-0.5 transition-colors duration-200",
                        isActive
                            ? "bg-[var(--color-accent)]"
                            : "bg-transparent group-hover/item:bg-[var(--color-border)]"
                    )}
                />

                <div style={{ width: indentSize }} className="shrink-0" />

                {hasChildren ? (
                    <button
                        type="button"
                        onClick={handleToggle}
                        aria-label={isExpanded ? `Collapse ${item.label}` : `Expand ${item.label}`}
                        aria-expanded={isExpanded}
                        className={cn(
                            "shrink-0 mr-3 p-1",
                            "hover:bg-[var(--color-surface)]",
                            "transition-colors duration-150"
                        )}
                    >
                        {isExpanded ? (
                            <ChevronDown className="w-4 h-4 text-[var(--color-text-muted)]" />
                        ) : (
                            <ChevronRight className="w-4 h-4 text-[var(--color-text-muted)]" />
                        )}
                    </button>
                ) : (
                    <div className="shrink-0 mr-3 w-6 flex items-center justify-center">
                        <div
                            className={cn(
                                "w-1.5 h-1.5 transition-colors duration-200",
                                isActive
                                    ? "bg-[var(--color-accent)] scale-125"
                                    : "bg-[var(--color-text-muted)] opacity-40 group-hover/item:opacity-70"
                            )}
                        />
                    </div>
                )}

                <button
                    type="button"
                    onClick={() => onNavigate(item.href)}
                    className={cn(
                        "flex-1 min-w-0 truncate text-left text-sm leading-relaxed cursor-pointer",
                        depth === 0 && "text-[var(--color-text-primary)]",
                        depth === 1 && "text-[var(--color-text-primary)]",
                        depth >= 2 && "text-[var(--color-text-secondary)] text-xs",
                        isActive && "text-[var(--color-accent)]"
                    )}
                >
                    {item.label}
                </button>
            </div>

            {hasChildren && isExpanded && (
                <div>
                    {item.subitems!.map((child: TocItem, index: number) => (
                        <TocItemComponent
                            key={`${item.href}-${index}`}
                            item={child}
                            depth={depth + 1}
                            onNavigate={onNavigate}
                            currentHref={currentHref}
                            totalItems={totalItems}
                        />
                    ))}
                </div>
            )}
        </div>
    );
});

export function TableOfContents({
    toc,
    visible,
    onClose,
    onNavigate,
    currentHref,
    isPdf = false,
    pdfHasOutline = false,
    pdfPages,
    className,
}: TableOfContentsProps) {
    const [tab, setTab] = useState<"outline" | "pages">("outline");
    // A PDF without an outline opens on its pages.
    const showPages = Boolean(pdfPages) && (tab === "pages" || !(Array.isArray(toc) && toc.length > 0));
    const tocItems = useMemo(
        () => (Array.isArray(toc) ? toc : []),
        [toc],
    );

    const handleNavigate = useCallback((href: string) => {
        onNavigate(href);
        onClose();
    }, [onNavigate, onClose]);

    const totalItems = useMemo(() => {
        const countItems = (items: TocItem[]): number => {
            return items.reduce((acc, item) => {
                acc += 1;
                if (item.subitems) {
                    acc += countItems(item.subitems);
                }
                return acc;
            }, 0);
        };
        return countItems(tocItems);
    }, [tocItems]);

    useAndroidBackButton(
        useCallback(() => {
            if (visible) {
                onClose();
                return true;
            }
            return false;
        }, [visible, onClose])
    );

    useEffect(() => {
        if (!visible) return;
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation();
                onClose();
            }
        };
        document.addEventListener("keydown", onKeyDown);
        return () => document.removeEventListener("keydown", onKeyDown);
    }, [visible, onClose]);

    return (
        <>
            <Backdrop visible={visible} onClick={onClose} className="z-[var(--z-backdrop)]" />

            <div
                role="dialog"
                aria-modal={visible || undefined}
                aria-label="Table of contents"
                className={cn(
                    "fixed inset-x-0 bottom-0 z-[var(--z-reader-overlay)]",
                    "h-[70dvh] max-h-[70dvh]",
                    "pb-[var(--safe-area-bottom)] pl-[var(--safe-area-left)] pr-[var(--safe-area-right)]",
                    "sm:inset-y-0 sm:left-0 sm:right-auto sm:top-0 sm:bottom-0",
                    "sm:h-[100dvh] sm:max-h-[100dvh] sm:pt-[var(--safe-area-top)]",
                    "sm:w-[360px] sm:max-w-[min(360px,75vw)]",
                    "flex flex-col overflow-hidden",
                    "bg-[var(--color-surface)]",
                    "border-r border-[var(--color-border)]",
                    visible ? "flex" : "hidden",
                    className,
                )}
            >
                
                <header className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-surface)]">
                    <div className="flex items-center justify-between px-5 py-4">
                        
                        <div className="flex items-center gap-4">
                            <div className="flex h-10 w-10 items-center justify-center">
                                <List className="w-5 h-5 text-[var(--color-text-primary)]" />
                            </div>
                            <div>
                                <h2 className="text-sm text-[var(--color-text-primary)]">
                                    {isPdf ? "Navigation" : "Contents"}
                                </h2>
                                <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                                    {totalItems} {totalItems === 1 ? 'item' : 'items'}
                                </p>
                            </div>
                        </div>

                        <button
                            onClick={onClose}
                            className={cn(
                                "flex h-10 w-10 items-center justify-center",
                                "border border-[var(--color-border)]",
                                "text-[var(--color-text-secondary)]",
                                "transition-colors duration-200",
                                "hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]",
                                "focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)] focus:ring-offset-2"
                            )}
                            aria-label="Close table of contents"
                        >
                            <X className="w-5 h-5" />
                        </button>
                    </div>
                </header>

                {pdfPages && (
                    <div role="tablist" aria-label="Navigation view" className="shrink-0 grid grid-cols-2 border-b border-[var(--color-border)]">
                        {(["outline", "pages"] as const).map((id) => {
                            const selected = (id === "pages") === showPages;
                            return (
                                <button
                                    key={id}
                                    type="button"
                                    role="tab"
                                    aria-selected={selected}
                                    onClick={() => setTab(id)}
                                    className={cn(
                                        "py-2.5 text-xs transition-colors duration-200",
                                        selected
                                            ? "text-[var(--color-accent)] shadow-[inset_0_-2px_0_var(--color-accent)]"
                                            : "text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]",
                                    )}
                                >
                                    {id === "outline" ? "Outline" : "Pages"}
                                </button>
                            );
                        })}
                    </div>
                )}

                {pdfPages && showPages ? (
                    <div className="flex-1 min-h-0">
                        <PdfPageGrid
                            totalPages={pdfPages.totalPages}
                            currentPage={pdfPages.currentPage}
                            active={visible}
                            renderThumbnail={pdfPages.renderThumbnail}
                            getPageLabel={pdfPages.getPageLabel}
                            onNavigate={(page) => { pdfPages.onNavigatePage(page); onClose(); }}
                        />
                    </div>
                ) : (
                <div className="flex-1 overflow-y-auto overscroll-contain">
                    {tocItems.length === 0 ? (
                        <div className="flex h-full flex-col items-center justify-center px-8 py-16 text-center">
                            <div className="mb-6 flex h-20 w-20 items-center justify-center border-2 border-[var(--color-border)] bg-[var(--color-surface-muted)]">
                                <List className="w-8 h-8 text-[var(--color-text-muted)]" />
                            </div>
                            <h3 className="text-sm text-[var(--color-text-primary)] mb-2">
                                {isPdf ? "No Outline Available" : "No Contents"}
                            </h3>
                            <p className="text-xs text-[var(--color-text-muted)] max-w-[240px] leading-relaxed">
                                {isPdf && !pdfHasOutline 
                                    ? "This PDF does not contain an embedded outline or bookmarks." 
                                    : "This document does not have a table of contents."}
                            </p>
                        </div>
                    ) : (
                        <nav aria-label="Table of contents" className="py-2">
                            {tocItems.map((item, index) => (
                                <TocItemComponent
                                    key={`toc-${index}`}
                                    item={item}
                                    depth={0}
                                    onNavigate={handleNavigate}
                                    currentHref={currentHref}
                                    totalItems={totalItems}
                                />
                            ))}
                        </nav>
                    )}
                </div>
                )}

                <footer className="shrink-0 border-t border-[var(--color-border)] bg-[var(--color-surface-muted)] px-5 py-3">
                    <div className="flex items-center justify-between text-xs text-[var(--color-text-muted)]">
                        <span className="">
                            {isPdf ? "PDF Outline" : "Document Map"}
                        </span>
                        <span>
                            {currentHref 
                                ? `Current: ${tocItems.findIndex(item => item.href === currentHref) + 1 || '-'}/${tocItems.length}`
                                : `${tocItems.length} ${tocItems.length === 1 ? 'chapter' : 'chapters'}`}
                        </span>
                    </div>
                </footer>
            </div>
        </>
    );
}

export default TableOfContents;
