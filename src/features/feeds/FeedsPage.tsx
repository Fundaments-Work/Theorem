
import { useState, useCallback, useMemo, useEffect, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn, formatProgress } from "../../core/lib/utils";
import { openExternalUrl } from "../../core/lib/open-external-url";
import { useRssStore } from "../../core/store";
import type { RssFeed, RssArticle } from "../../core/types";
import {
    Rss, Newspaper, Plus, RefreshCw, Trash2, Loader2,
    AlertCircle,
    LayoutTemplate, ArrowLeft,
    ExternalLink, BookOpen, CheckCheck, EyeOff, Link2,
    Bookmark, Heart,
} from "lucide-react";
import { AddFeedModal } from "./AddFeedModal";
import { SwipeableArticleItem } from "./components/SwipeableArticleItem";
import { toast } from "sonner";
import { Button, ConfirmDialog, ContextMenu, IconButton } from "../../ui";
import type { ContextMenuItem } from "../../ui";
import {
    evaluateRssIntelligence,
    recordRssSignalFeedback,
    type RssArticleSignalInfo,
} from "../../core/lib/rss-intelligence";
import { sanitizeArticleHtml } from "../reader/article-reader/utils";
import { sanitizeHtmlForDisplay } from "../../core/lib/sanitize";
import { isSafeImageUrl } from "../../core/lib/url-safety";

export function deduplicateFeedTitle(title: string): string {
    const trimmed = title.trim();
    const half = trimmed.length / 2;
    if (trimmed.length >= 6 && Number.isInteger(half)) {
        const first = trimmed.slice(0, half);
        const second = trimmed.slice(half);
        if (first === second) {
            return first;
        }
    }
    return trimmed;
}

const FEEDS_SELECTED_FEED_STORAGE_KEY = "theorem-feeds:selected-feed-id";
const FEEDS_MOBILE_LIST_STORAGE_KEY = "theorem-feeds:show-mobile-list";

/** Started but not completed (completed at 95% or marked read). */
export function isArticleInProgress(article: RssArticle): boolean {
    const progress = article.progress ?? 0;
    return !article.isRead && progress > 0 && progress < 0.95;
}

function formatArticleDate(date: Date | string | undefined): string {
    if (!date) return "";
    const d = date instanceof Date ? date : new Date(date);
    if (isNaN(d.getTime())) return "";
    const now = new Date();
    const diff = now.getTime() - d.getTime();
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (minutes < 1) return "Just now";
    if (minutes < 60) return `${minutes}m ago`;
    if (hours < 24) return `${hours}h ago`;
    if (days < 7) return `${days}d ago`;
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function useTouchVisibleActions(): boolean {
    const [touchVisibleActions, setTouchVisibleActions] = useState(() => {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
            return false;
        }
        return window.matchMedia("(hover: none), (pointer: coarse)").matches;
    });

    useEffect(() => {
        if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
            return;
        }

        const mediaQuery = window.matchMedia("(hover: none), (pointer: coarse)");
        const handleChange = () => setTouchVisibleActions(mediaQuery.matches);
        handleChange();

        if (typeof mediaQuery.addEventListener === "function") {
            mediaQuery.addEventListener("change", handleChange);
            return () => mediaQuery.removeEventListener("change", handleChange);
        }

        mediaQuery.addListener(handleChange);
        return () => mediaQuery.removeListener(handleChange);
    }, []);

    return touchVisibleActions;
}

export function FeedListItem({
    feed,
    isSelected,
    onSelect,
    onDelete,
    onRefresh,
    isRefreshing,
    showTouchActions,
}: {
    feed: RssFeed;
    isSelected: boolean;
    onSelect: () => void;
    onDelete: () => void;
    onRefresh?: () => void;
    isRefreshing?: boolean;
    showTouchActions: boolean;
}) {
    
    return (
        <div
            className={cn(
                "group relative flex items-center gap-2.5 px-3 py-2 transition-colors",
                isSelected
                    ? "bg-[var(--color-accent)]/10 text-[color:var(--color-accent)] hover:bg-[var(--color-surface-muted)]"
                    : "hover:bg-[var(--color-surface-muted)] text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)]",
                "active:bg-[var(--color-surface-muted)]"
            )}
        >
            <button
                type="button"
                role="button"
                tabIndex={0}
                aria-pressed={isSelected}
                onClick={onSelect}
                onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onSelect();
                    }
                }}
                className="flex flex-1 min-w-0 items-center gap-2.5 text-left cursor-pointer"
            >
                <div className={cn(
                    "w-6 h-6 flex items-center justify-center flex-shrink-0 overlay",
                    isSelected
                        ? "text-[color:var(--color-accent)]"
                        : "text-[color:var(--color-text-muted)]",
                )}>
                    {feed.iconUrl && isSafeImageUrl(feed.iconUrl) ? (
                        <img
                            src={feed.iconUrl}
                            alt=""
                            className="w-4 h-4"
                            onError={(e) => {
                                (e.target as HTMLImageElement).style.display = 'none';
                            }}
                        />
                    ) : (
                        <Rss className="w-4 h-4" />
                    )}
                </div>

                <div className="flex-1 min-w-0">
                    <p className="text-sm truncate">
                        {deduplicateFeedTitle(feed.title)}
                    </p>
                </div>

                {feed.unreadCount > 0 && (
                    <span className={cn(
                        "text-[10px] px-1.5 py-0.5 flex-shrink-0",
                        isSelected
                            ? "ui-selected"
                            : "bg-[var(--color-surface-muted)] text-[color:var(--color-text-muted)]",
                    )}>
                        {feed.unreadCount}
                    </span>
                )}
            </button>

            {onRefresh && (
                <IconButton
                    onClick={onRefresh}
                    disabled={isRefreshing}
                    className={cn(
                        "flex-shrink-0",
                        // Hidden actions take no room, so the feed name is not cut short.
                        showTouchActions || isRefreshing
                            ? "flex"
                            : "hidden group-hover:flex group-focus-within:flex",
                    )}
                    title={`Refresh ${deduplicateFeedTitle(feed.title)}`}
                    label={`Refresh ${deduplicateFeedTitle(feed.title)}`}
                    icon={<RefreshCw className={cn("w-3.5 h-3.5", isRefreshing && "motion-safe:animate-spin")} />}
                />
            )}

            <IconButton
                onClick={(event) => {
                    event.stopPropagation();
                    onDelete();
                }}
                className={cn(
                    "flex-shrink-0 hover:text-[color:var(--color-error)]",
                    showTouchActions
                        ? "flex"
                        : "hidden group-hover:flex group-focus-within:flex",
                )}
                title="Remove feed"
                label={`Remove ${deduplicateFeedTitle(feed.title)}`}
                icon={<Trash2 className="w-3.5 h-3.5" />}
            />
        </div>
    );
}

function ArticleCard({
    article,
    feedTitle,
    signalInfo,
    duplicates,
    duplicateFeedTitles,
    onReadArticle,
    onRead,
    onDelete,
    onToggleRead,
    onToggleFavorite,
    onToggleSaved,
}: {
    article: RssArticle;
    feedTitle?: string;
    signalInfo?: RssArticleSignalInfo;
    duplicates?: RssArticle[];
    duplicateFeedTitles?: Map<string, string>;
    onReadArticle?: (target: RssArticle) => void;
    onRead: () => void;
    onDelete?: (articleId: string) => void;
    onToggleRead?: (articleId: string) => void;
    onToggleFavorite?: (articleId: string) => void;
    onToggleSaved?: (articleId: string) => void;
}) {
    const [showDuplicates, setShowDuplicates] = useState(false);
    const summaryHtml = useMemo(() => {
        const text = article.summary || article.content || article.fullContent;
        if (!text) return "";
        const html = sanitizeArticleHtml(text);
        return html;
    }, [article.summary, article.content, article.fullContent]);

    const dateStr = formatArticleDate(article.publishedAt ?? article.fetchedAt);

    const contextMenuItems: ContextMenuItem[] = [
        {
            id: "read",
            label: "Read Article",
            icon: <BookOpen className="w-4 h-4" />,
            onClick: onRead,
        },
        ...(onToggleSaved ? [{
            id: "toggle-saved",
            label: article.isSaved ? "Remove from Saved Offline" : "Save Offline",
            icon: <Bookmark className={cn("w-4 h-4", article.isSaved && "fill-current text-[color:var(--color-accent)]")} />,
            onClick: () => onToggleSaved(article.id),
        }] as ContextMenuItem[] : []),
        ...(onToggleFavorite ? [{
            id: "toggle-favorite",
            label: article.isFavorite ? "Remove from Favorites" : "Add to Favorites",
            icon: <Heart className={cn("w-4 h-4", article.isFavorite && "fill-current text-[color:var(--color-accent)]")} />,
            onClick: () => onToggleFavorite(article.id),
        }] as ContextMenuItem[] : []),
        ...(article.url ? [{
            id: "open-original",
            label: "Open Original",
            icon: <ExternalLink className="w-4 h-4" />,
            onClick: () => {
                void openExternalUrl(article.url);
            },
        }] as ContextMenuItem[] : []),
        {
            id: "copy-link",
            label: "Copy Link",
            icon: <Link2 className="w-4 h-4" />,
            onClick: () => {
                navigator.clipboard.writeText(article.url || "").catch(e => console.error("[catch]", e));
            },
        },
        ...(onToggleRead ? [{
            id: "toggle-read",
            label: article.isRead ? "Mark Unread" : "Mark Read",
            icon: article.isRead ? <EyeOff className="w-4 h-4" /> : <CheckCheck className="w-4 h-4" />,
            onClick: () => onToggleRead(article.id),
        }] as ContextMenuItem[] : []),
        ...(onDelete ? [{
            id: "separator",
            label: "",
            separator: true,
        }] as ContextMenuItem[] : []),
        ...(onDelete ? [{
            id: "delete",
            label: "Delete Article",
            icon: <Trash2 className="w-4 h-4" />,
            danger: true,
            onClick: () => onDelete(article.id),
        }] as ContextMenuItem[] : []),
    ];

    return (
        <ContextMenu items={contextMenuItems} drilldown={typeof window !== "undefined" && window.innerWidth < 768}>
            <article
                className={cn(
                    "group p-4 sm:p-5 border transition-colors duration-200",
                    article.isRead
                        ? "border-transparent bg-[var(--color-surface-muted)]/30 opacity-70 hover:opacity-100"
                        : "border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-accent)]/30",
                    "motion-safe:active:scale-[0.99]"
                )}
            >
                <div className="flex gap-4 sm:gap-5">
                    
                    <div className="flex-1 min-w-0">
                        <button
                            type="button"
                            onClick={onRead}
                            className="block w-full text-left cursor-pointer"
                        >
                        
                        <div className="flex items-center gap-2 mb-2 flex-wrap">
                            {feedTitle && (
                                <span className="text-[10px] text-[color:var(--color-accent)]">
                                    {feedTitle}
                                </span>
                            )}
                            {dateStr && (
                                <>
                                    <span className="text-[color:var(--color-text-muted)] text-[10px]">•</span>
                                    <span className="text-[10px] text-[color:var(--color-text-muted)] flex items-center gap-1">
                                        {dateStr}
                                    </span>
                                </>
                            )}
                            {signalInfo?.highSignal && (
                                <span
                                    data-testid="rss-high-signal-badge"
                                    className="text-[10px] border border-[var(--color-accent)] px-1.5 py-0.5 text-[color:var(--color-accent)]"
                                >
                                    High Signal
                                </span>
                            )}
                            {article.progress != null && article.progress > 0 && (
                                <>
                                    <span className="text-[color:var(--color-text-muted)] text-[10px]">•</span>
                                    <span className="text-[10px] font-mono text-[color:var(--color-accent)]">
                                        {formatProgress(article.progress)} read
                                    </span>
                                </>
                            )}
                            {article.isRead && (!article.progress || article.progress >= 0.95) && (
                                <>
                                    <span className="text-[color:var(--color-text-muted)] text-[10px]">•</span>
                                    <span className="text-[10px] text-[color:var(--color-text-muted)]">
                                        Read
                                    </span>
                                </>
                            )}
                        </div>

                        <h3 className={cn(
                            "text-base line-clamp-2 mb-2 leading-tight",
                            article.isRead
                                ? "text-[color:var(--color-text-secondary)]"
                                : "text-[color:var(--color-text-primary)]",
                        )}>
                            {article.title}
                        </h3>

                        {summaryHtml && (
                            <div
                                className="text-sm text-[color:var(--color-text-muted)] line-clamp-2 leading-relaxed [&_p]:inline [&_a]:text-[color:var(--color-accent)] [&_a]:underline [&_em]:italic [&_img]:hidden [&_figure]:hidden"
                                dangerouslySetInnerHTML={sanitizeHtmlForDisplay(summaryHtml)}
                            />
                        )}

                        {article.progress != null && article.progress > 0 && article.progress < 0.95 && (
                            <div className="w-full bg-[var(--color-surface-muted)] h-1 overflow-hidden mt-3 max-w-[20rem]">
                                <div
                                    className="bg-[var(--color-accent)] h-full transition-[width] duration-300"
                                    style={{ width: `${Math.round(article.progress * 100)}%` }}
                                />
                            </div>
                        )}
                        </button>

                        <div className="flex items-center gap-3.5 mt-3">
                            {article.url && (
                                <Button
                                    variant="ghost"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        void openExternalUrl(article.url);
                                    }}
                                    className="inline-flex h-auto min-h-0 items-center gap-1.5 border-0 px-0 py-1 text-xs text-[color:var(--color-text-muted)] hover:bg-transparent hover:text-[color:var(--color-text-primary)] transition-colors cursor-pointer"
                                    title="Open original website in browser"
                                >
                                    <ExternalLink className="w-3.5 h-3.5" />
                                    <span>View Original</span>
                                </Button>
                            )}

                            {onToggleSaved && (
                                <Button
                                    variant="ghost"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onToggleSaved(article.id);
                                    }}
                                    className={cn(
                                        "inline-flex h-auto min-h-0 items-center gap-1.5 border-0 px-0 py-1 text-xs hover:bg-transparent transition-colors cursor-pointer",
                                        article.isSaved
                                            ? "text-[color:var(--color-accent)]"
                                            : "text-[color:var(--color-text-muted)] hover:text-[color:var(--color-text-primary)]"
                                    )}
                                    title={article.isSaved ? "Saved for offline reading" : "Save for offline"}
                                >
                                    <Bookmark className={cn("w-3.5 h-3.5", article.isSaved && "fill-current")} />
                                    <span>{article.isSaved ? "Saved" : "Save"}</span>
                                </Button>
                            )}

                            {onToggleFavorite && (
                                <IconButton
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onToggleFavorite(article.id);
                                    }}
                                    className={cn(
                                        "text-xs transition-colors cursor-pointer",
                                        article.isFavorite
                                            ? "text-[color:var(--color-accent)]"
                                            : "text-[color:var(--color-text-muted)] hover:text-[color:var(--color-text-primary)]"
                                    )}
                                    title={article.isFavorite ? "Remove favorite" : "Add to favorites"}
                                    label={article.isFavorite ? "Remove favorite" : "Add to favorites"}
                                    icon={<Heart className={cn("w-3.5 h-3.5", article.isFavorite && "fill-current")} />}
                                />
                            )}

                            {duplicates && duplicates.length > 0 && (
                                <Button
                                    variant="ghost"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        setShowDuplicates((v) => !v);
                                    }}
                                    className="h-auto min-h-0 border-0 px-1.5 py-0.5 text-[11px] text-[color:var(--color-text-muted)] hover:bg-[var(--color-surface-muted)] hover:text-[color:var(--color-text-primary)]"
                                >
                                    {showDuplicates ? "Hide similar" : `+${duplicates.length} similar`}
                                </Button>
                            )}
                        </div>

                        {showDuplicates && duplicates && duplicates.length > 0 && (
                            <div
                                onClick={(e) => e.stopPropagation()}
                                className="mt-2.5 border-l-2 border-[var(--color-border)] pl-3 space-y-1.5"
                            >
                                {duplicates.map((dup) => (
                                    <div key={dup.id} className="flex items-center justify-between gap-2 text-xs">
                                        <Button
                                            variant="ghost"
                                            onClick={() => (onReadArticle ? onReadArticle(dup) : onRead())}
                                            className="h-auto min-h-0 border-0 px-0 py-0.5 text-left text-xs text-[color:var(--color-text-secondary)] hover:bg-transparent hover:text-[color:var(--color-accent)] truncate"
                                        >
                                            <span className="truncate">{dup.title}</span>
                                        </Button>
                                        {duplicateFeedTitles?.get(dup.feedId) && (
                                            <span className="shrink-0 text-[10px] text-[color:var(--color-text-muted)]">
                                                {duplicateFeedTitles.get(dup.feedId)}
                                            </span>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>

                    {article.imageUrl && isSafeImageUrl(article.imageUrl) && (
                        <div className="hidden sm:block w-24 h-24 flex-shrink-0 overflow-hidden bg-[var(--color-surface-muted)] border border-[var(--color-border)]">
                            <img
                                src={article.imageUrl}
                                alt=""
                                className="w-full h-full object-cover"
                                loading="lazy"
                                onError={(e) => {
                                    (e.target as HTMLImageElement).parentElement!.style.display = 'none';
                                }}
                            />
                        </div>
                    )}
                </div>
            </article>
        </ContextMenu>
    );
}

function EmptyFeeds({ onAddFeed }: { onAddFeed: () => void }) {
    return (
        <div className="mx-auto w-full max-w-[26rem] min-w-0 px-4 sm:px-6 flex flex-col items-center justify-center py-20 text-center animate-fade-in">
            <div className="mb-5 inline-flex h-16 w-16 items-center justify-center border border-[var(--color-border-subtle)] bg-[var(--color-surface-muted)] text-[color:var(--color-text-secondary)]">
                <Newspaper className="w-6 h-6" />
            </div>
            <h2 className="w-full break-words text-balance text-lg text-[color:var(--color-text-primary)] mb-2">
                Your Feed Reader
            </h2>
            <p className="mx-auto w-full max-w-[24rem] break-words text-[color:var(--color-text-muted)] mb-8 text-sm leading-relaxed">
                Subscribe to your favorite blogs, news sites, and newsletters to read them right here in Theorem.
            </p>
            <Button
                variant="primary"
                onClick={onAddFeed}
                className="min-w-[10.5rem] whitespace-nowrap px-6 py-2.5 text-sm"
            >
                <Plus className="w-4 h-4" />
                <span>Add First Feed</span>
            </Button>
        </div>
    );
}

const EMPTY_VIEW_COPY: Record<string, { title: string; description: string }> = {
    __unread__: { title: "All Caught Up", description: "No unread articles." },
    __reading__: { title: "Nothing in Progress", description: "Articles you open and have not finished appear here." },
    __read__: { title: "No Read Articles Yet", description: "Articles you finish or mark read appear here." },
    __favorites__: { title: "No Favorites Yet", description: "Star an article to keep it here." },
    __saved__: { title: "Nothing Saved Offline", description: "Save an article to keep its text on this device." },
};

function EmptyArticles({ feedTitle, view }: { feedTitle?: string; view?: string }) {
    const viewCopy = view ? EMPTY_VIEW_COPY[view] : undefined;
    const title = viewCopy?.title ?? "No Articles Yet";
    const description = viewCopy?.description
        ?? (feedTitle ? `We couldn't find any new articles for "${feedTitle}".` : "Select a feed from the sidebar to start reading.");
    return (
        <div className="mx-auto w-full max-w-[26rem] min-w-0 px-4 sm:px-6 flex flex-col items-center justify-center py-24 text-center animate-fade-in">
            <div className="mb-5 inline-flex h-16 w-16 items-center justify-center border border-[var(--color-border-subtle)] bg-[var(--color-surface-muted)] text-[color:var(--color-text-secondary)]">
                <LayoutTemplate className="w-6 h-6" />
            </div>
            <h3 className="w-full break-words text-balance text-lg text-[color:var(--color-text-primary)] mb-2">
                {title}
            </h3>
            <p className="mx-auto w-full max-w-[24rem] break-words text-[color:var(--color-text-muted)] text-sm leading-relaxed">
                {description}
            </p>
        </div>
    );
}

export function FeedsPage() {
    const feeds = useRssStore((s) => s.feeds);
    const articles = useRssStore((s) => s.articles);
    const isLoading = useRssStore((s) => s.isLoading);
    const error = useRssStore((s) => s.error);
    const addFeed = useRssStore((s) => s.addFeed);
    const removeFeed = useRssStore((s) => s.removeFeed);
    const deleteArticle = useRssStore((s) => s.deleteArticle);
    const clearCachedArticles = useRssStore((s) => s.clearCachedArticles);
    const restoreArticle = useRssStore((s) => s.restoreArticle);
    const toggleArticleRead = useRssStore((s) => s.toggleArticleRead);
    const toggleArticleFavorite = useRssStore((s) => s.toggleArticleFavorite);
    const toggleArticleSaved = useRssStore((s) => s.toggleArticleSaved);
    const refreshFeed = useRssStore((s) => s.refreshFeed);
    const refreshAll = useRssStore((s) => s.refreshAll);
    const getArticlesForFeed = useRssStore((s) => s.getArticlesForFeed);
    const getAllArticles = useRssStore((s) => s.getAllArticles);
    const openArticleInReader = useRssStore((s) => s.openArticleInReader);
    const setError = useRssStore((s) => s.setError);

    const [selectedFeedId, setSelectedFeedId] = useState<string | null>(() => {
        if (typeof window === "undefined") {
            return null;
        }
        const value = window.sessionStorage.getItem(FEEDS_SELECTED_FEED_STORAGE_KEY);
        return value && value.trim().length > 0 ? value : null;
    });
    const [isAddModalOpen, setIsAddModalOpen] = useState(false);
    const [refreshingFeedIds, setRefreshingFeedIds] = useState<Set<string>>(() => new Set());
    const [isRefreshingAll, setIsRefreshingAll] = useState(false);

    const [showMobileList, setShowMobileList] = useState(() => {
        if (typeof window === "undefined") {
            return true;
        }
        return window.sessionStorage.getItem(FEEDS_MOBILE_LIST_STORAGE_KEY) !== "false";
    });
    const showTouchActions = useTouchVisibleActions();
    const feedListScrollRef = useRef<HTMLDivElement | null>(null);
    const articleListScrollRef = useRef<HTMLDivElement | null>(null);

    const [sortMode, setSortMode] = useState<"recent" | "signal">("recent");
    const [readViewMode, setReadViewMode] = useState<"unread" | "read">("unread");
    const [signalMap, setSignalMap] = useState<Map<string, RssArticleSignalInfo>>(() => new Map());
    const [duplicatesByPrimary, setDuplicatesByPrimary] = useState<Map<string, RssArticle[]>>(() => new Map());
    const [hiddenDuplicateIds, setHiddenDuplicateIds] = useState<Set<string>>(() => new Set());
    const [signalFeedbackTick, setSignalFeedbackTick] = useState(0);
    const [confirmClearArticles, setConfirmClearArticles] = useState(false);

    const handleDeleteArticleWithUndo = useCallback((article: RssArticle) => {
        if (!article.isRead && !article.isFavorite && !article.isSaved) {
            void recordRssSignalFeedback(article, false).then(() => {
                setSignalFeedbackTick((t) => t + 1);
            });
        }
        deleteArticle(article.id);
        toast.success("Article deleted", {
            action: {
                label: "Undo",
                onClick: () => {
                    restoreArticle(article);
                    toast.info("Article restored");
                },
            },
        });
    }, [deleteArticle, restoreArticle]);

    const selectedFeed = selectedFeedId && !selectedFeedId.startsWith("__")
        ? feeds.find(f => f.id === selectedFeedId)
        : null;

    useEffect(() => {
        if (selectedFeedId && !selectedFeedId.startsWith("__") && !feeds.some((feed) => feed.id === selectedFeedId)) {
            setSelectedFeedId(null);
        }
    }, [feeds, selectedFeedId]);

    useEffect(() => {
        if (typeof window === "undefined") {
            return;
        }

        if (selectedFeedId) {
            window.sessionStorage.setItem(FEEDS_SELECTED_FEED_STORAGE_KEY, selectedFeedId);
            return;
        }

        window.sessionStorage.removeItem(FEEDS_SELECTED_FEED_STORAGE_KEY);
    }, [selectedFeedId]);

    useEffect(() => {
        if (typeof window === "undefined") {
            return;
        }
        window.sessionStorage.setItem(
            FEEDS_MOBILE_LIST_STORAGE_KEY,
            showMobileList ? "true" : "false",
        );
    }, [showMobileList]);

    const savedCount = useMemo(() => articles.filter(a => a.isSaved).length, [articles]);
    const favoriteCount = useMemo(() => articles.filter(a => a.isFavorite).length, [articles]);
    const unreadCount = useMemo(() => articles.filter(a => !a.isRead).length, [articles]);
    const readingCount = useMemo(() => articles.filter(isArticleInProgress).length, [articles]);
    const readCount = useMemo(() => articles.filter(a => a.isRead).length, [articles]);

    const baseArticles = useMemo(() => {
        if (!selectedFeedId) {
            return getAllArticles();
        }
        if (selectedFeedId === "__saved__") {
            return getAllArticles().filter(a => a.isSaved);
        }
        if (selectedFeedId === "__favorites__") {
            return getAllArticles().filter(a => a.isFavorite);
        }
        if (selectedFeedId === "__unread__") {
            return getAllArticles().filter(a => (readViewMode === "read" ? a.isRead : !a.isRead));
        }
        if (selectedFeedId === "__reading__") {
            return getAllArticles().filter(isArticleInProgress);
        }
        return getArticlesForFeed(selectedFeedId);
    }, [selectedFeedId, readViewMode, articles, getArticlesForFeed, getAllArticles]);

    const isMultiFeedView = !selectedFeedId || selectedFeedId.startsWith("__");

    useEffect(() => {
        let cancelled = false;
        if (baseArticles.length === 0) {
            setSignalMap(new Map());
            setDuplicatesByPrimary(new Map());
            setHiddenDuplicateIds(new Set());
            return;
        }
        void evaluateRssIntelligence(baseArticles).then((evalResult) => {
            if (cancelled) return;
            const nextSignal = new Map<string, RssArticleSignalInfo>();
            for (const item of evalResult.articles) nextSignal.set(item.id, item);

            const byId = new Map(baseArticles.map((a) => [a.id, a]));
            const nextDups = new Map<string, RssArticle[]>();
            const nextHidden = new Set<string>();
            if (isMultiFeedView) {
                for (const cluster of evalResult.clusters) {
                    const dups = cluster.duplicateIds
                        .map((id) => byId.get(id))
                        .filter((a): a is RssArticle => Boolean(a));
                    if (dups.length > 0) {
                        nextDups.set(cluster.primaryId, dups);
                        for (const d of dups) nextHidden.add(d.id);
                    }
                }
            }
            setSignalMap(nextSignal);
            setDuplicatesByPrimary(nextDups);
            setHiddenDuplicateIds(nextHidden);
        });
        return () => {
            cancelled = true;
        };
    }, [baseArticles, isMultiFeedView, signalFeedbackTick]);

    const displayedArticles = useMemo(() => {
        const deduped = isMultiFeedView && hiddenDuplicateIds.size > 0
            ? baseArticles.filter((a) => !hiddenDuplicateIds.has(a.id))
            : baseArticles;
        if (sortMode !== "signal") {
            return deduped;
        }
        return [...deduped].sort((a, b) => {
            const sa = signalMap.get(a.id)?.score ?? 0.5;
            const sb = signalMap.get(b.id)?.score ?? 0.5;
            return sb - sa;
        });
    }, [baseArticles, hiddenDuplicateIds, isMultiFeedView, signalMap, sortMode]);

    const headerTitle = useMemo(() => {
        if (!selectedFeedId) return "All Articles";
        if (selectedFeedId === "__saved__") return "Saved Offline";
        if (selectedFeedId === "__favorites__") return "Favorites";
        if (selectedFeedId === "__unread__") return readViewMode === "read" ? "Read Articles" : "Unread Articles";
        if (selectedFeedId === "__reading__") return "Currently Reading";
        return selectedFeed ? deduplicateFeedTitle(selectedFeed.title) : "All Articles";
    }, [selectedFeedId, readViewMode, selectedFeed]);

    const feedListRows = useMemo(
        () => [
            { kind: "views-header" as const },
            { kind: "all" as const },
            { kind: "unread" as const, count: unreadCount },
            { kind: "reading" as const, count: readingCount },
            { kind: "favorites" as const, count: favoriteCount },
            { kind: "saved" as const, count: savedCount },
            { kind: "subscriptions-header" as const },
            ...feeds.map((feed) => ({ kind: "feed" as const, feed })),
        ],
        [feeds, savedCount, favoriteCount, unreadCount, readingCount],
    );

    const feedVirtualizer = useVirtualizer({
        count: feedListRows.length,
        getScrollElement: () => feedListScrollRef.current,
        estimateSize: (index) => {
            const row = feedListRows[index];
            if (!row) return 40;
            if (row.kind === "views-header") return 30;
            if (row.kind === "subscriptions-header") return 46;
            if (row.kind === "feed") return 44;
            return 38;
        },
        overscan: 10,
        getItemKey: (index) => {
            const row = feedListRows[index];
            if (!row) return String(index);
            if (row.kind === "feed") return row.feed.id;
            return row.kind;
        },
    });

    const articleVirtualItemCount = displayedArticles.length > 0
        ? displayedArticles.length + 1
        : 0;
    const articleVirtualizer = useVirtualizer({
        count: articleVirtualItemCount,
        getScrollElement: () => articleListScrollRef.current,
        estimateSize: () => 212,
        overscan: 6,
        getItemKey: (index) => (
            index === displayedArticles.length
                ? "end-of-list"
                : displayedArticles[index]?.id ?? String(index)
        ),
        measureElement: (element) => element?.getBoundingClientRect().height ?? 212,
    });

    useEffect(() => {
        feedVirtualizer.measure();
    }, [feedVirtualizer, feedListRows.length, showMobileList]);

    useEffect(() => {
        articleVirtualizer.measure();
    }, [articleVirtualizer, displayedArticles.length, selectedFeedId, showMobileList]);

    // A different feed (or ordering) starts at its beginning, not where the
    // previous feed happened to be scrolled to.
    useEffect(() => {
        if (articleListScrollRef.current) articleListScrollRef.current.scrollTop = 0;
        articleVirtualizer.scrollToOffset(0);
    }, [articleVirtualizer, selectedFeedId, sortMode, readViewMode]);

    const feedTitleById = useMemo(() => {
        const map = new Map<string, string>();
        for (const feed of feeds) {
            map.set(feed.id, deduplicateFeedTitle(feed.title));
        }
        return map;
    }, [feeds]);

    const handleAddFeed = useCallback(async (url: string) => {
        try {
            const result = await addFeed(url);
            if (result) {
                setIsAddModalOpen(false);
                setSelectedFeedId(result.id);
                setShowMobileList(false); 
            }
        } catch (e) {
            
        }
    }, [addFeed]);

    const handleSelectFeed = useCallback((id: string | null) => {
        setSelectedFeedId(id);
        if (id === "__unread__") setReadViewMode("unread");
        setShowMobileList(false);
        if (articleListScrollRef.current) articleListScrollRef.current.scrollTop = 0;
    }, []);

    const handleRefreshFeed = useCallback(async (feedId: string) => {
        setRefreshingFeedIds((prev) => {
            const next = new Set(prev);
            next.add(feedId);
            return next;
        });
        try {
            await refreshFeed(feedId);
        } finally {
            setRefreshingFeedIds((prev) => {
                const next = new Set(prev);
                next.delete(feedId);
                return next;
            });
        }
    }, [refreshFeed]);

    const handleRefreshHeader = useCallback(async () => {
        if (selectedFeedId && !selectedFeedId.startsWith("__")) {
            await handleRefreshFeed(selectedFeedId);
        } else {
            setIsRefreshingAll(true);
            try {
                await refreshAll();
            } finally {
                setIsRefreshingAll(false);
            }
        }
    }, [selectedFeedId, handleRefreshFeed, refreshAll]);

    const [deleteFeedId, setDeleteFeedId] = useState<string | null>(null);

    const handleDeleteFeed = useCallback((feedId: string) => {
        setDeleteFeedId(feedId);
    }, []);

    const handleConfirmDeleteFeed = useCallback(() => {
        if (!deleteFeedId) return;
        if (selectedFeedId === deleteFeedId) {
            setSelectedFeedId(null);
            setShowMobileList(true); 
        }
        removeFeed(deleteFeedId);
        setDeleteFeedId(null);
    }, [deleteFeedId, removeFeed, selectedFeedId]);

    const handleBackToFeeds = () => {
        setShowMobileList(true);
    };

    const isRefreshingCurrent = selectedFeedId && !selectedFeedId.startsWith("__")
        ? refreshingFeedIds.has(selectedFeedId)
        : isRefreshingAll;

    const showEmptyFeeds = feeds.length === 0 && !isLoading;

    return (
        <>
        {showEmptyFeeds ? (
            <div className="mx-auto w-full max-w-[var(--layout-content-max-width)] px-4 py-6 sm:px-6 md:pb-0 lg:px-8 lg:py-8 animate-fade-in">
                <EmptyFeeds onAddFeed={() => setIsAddModalOpen(true)} />
            </div>
        ) : (
        <div className="h-full w-full flex overflow-hidden bg-[var(--color-background)]">
            
            <div className={cn(
                "flex-col border-r border-[var(--color-border)] bg-[var(--color-background)]",
                "h-full flex-shrink-0 transition-colors duration-300",
                
                showMobileList ? "flex w-full" : "hidden",
                
                "md:flex md:w-64"
            )}>
                
                <div ref={feedListScrollRef} className="flex-1 overflow-y-auto scrollbar-solid [content-visibility:auto] overscroll-contain pb-4 md:pb-0">
                    <div className="p-2 pt-4">
                        <div
                            className="relative w-full"
                            style={{ height: `${feedVirtualizer.getTotalSize()}px` }}
                        >
                            {feedVirtualizer.getVirtualItems().map((virtualRow) => {
                                const row = feedListRows[virtualRow.index];
                                if (!row) {
                                    return null;
                                }

                                return (
                                    <div
                                        key={virtualRow.key}
                                        ref={feedVirtualizer.measureElement}
                                        data-index={virtualRow.index}
                                        className="absolute left-0 top-0 w-full pb-1"
                                        style={{
                                            transform: `translateY(${virtualRow.start}px)`,
                                        }}
                                    >
                                        {row.kind === "views-header" ? (
                                            <div className="px-3 pt-1 pb-1 flex items-center justify-between select-none">
                                                <h2 className="text-[11px] uppercase tracking-wider text-[color:var(--color-text-muted)]">
                                                    Views
                                                </h2>
                                            </div>
                                        ) : row.kind === "all" ? (
                                            <button
                                                type="button"
                                                onClick={() => handleSelectFeed(null)}
                                                className={cn(
                                                    "w-full flex items-center justify-between px-3 py-2 cursor-pointer transition-colors text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)] hover:bg-[var(--color-surface-muted)]",
                                                    selectedFeedId === null && "bg-[var(--color-accent)]/10 text-[color:var(--color-accent)]",
                                                )}
                                            >
                                                <div className="flex items-center gap-3">
                                                    <div className={cn(
                                                        "w-5 h-5 flex items-center justify-center transition-colors",
                                                        selectedFeedId === null
                                                            ? "text-[color:var(--color-accent)]"
                                                            : "text-[color:var(--color-text-muted)]",
                                                    )}>
                                                        <LayoutTemplate className="w-4 h-4" />
                                                    </div>
                                                    <span className="text-sm">All Articles</span>
                                                </div>
                                                <span className="text-[10px] font-mono px-1.5 py-0.5 bg-[var(--color-surface-muted)] text-[color:var(--color-text-muted)]">{articles.length}</span>
                                            </button>
                                        ) : row.kind === "unread" ? (
                                            <button
                                                type="button"
                                                onClick={() => handleSelectFeed("__unread__")}
                                                className={cn(
                                                    "w-full flex items-center justify-between px-3 py-2 cursor-pointer transition-colors text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)] hover:bg-[var(--color-surface-muted)]",
                                                    selectedFeedId === "__unread__" && "bg-[var(--color-accent)]/10 text-[color:var(--color-accent)]",
                                                )}
                                            >
                                                <div className="flex items-center gap-3">
                                                    <div className="w-5 h-5 flex items-center justify-center">
                                                        <EyeOff className={cn("w-4 h-4 text-[color:var(--color-text-muted)]", selectedFeedId === "__unread__" && "text-[color:var(--color-accent)]")} />
                                                    </div>
                                                    <span className="text-sm">Unread / Read</span>
                                                </div>
                                                {(unreadCount > 0 || readCount > 0) && (
                                                    <span
                                                        title={`${unreadCount} unread, ${readCount} read`}
                                                        className="text-[10px] font-mono px-1.5 py-0.5 bg-[var(--color-surface-muted)] text-[color:var(--color-text-muted)]"
                                                    >
                                                        {unreadCount}/{readCount}
                                                    </span>
                                                )}
                                            </button>
                                        ) : row.kind === "reading" ? (
                                            <button
                                                type="button"
                                                onClick={() => handleSelectFeed("__reading__")}
                                                className={cn(
                                                    "w-full flex items-center justify-between px-3 py-2 cursor-pointer transition-colors text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)] hover:bg-[var(--color-surface-muted)]",
                                                    selectedFeedId === "__reading__" && "bg-[var(--color-accent)]/10 text-[color:var(--color-accent)]",
                                                )}
                                            >
                                                <div className="flex items-center gap-3">
                                                    <div className="w-5 h-5 flex items-center justify-center">
                                                        <BookOpen className={cn("w-4 h-4 text-[color:var(--color-text-muted)]", selectedFeedId === "__reading__" && "text-[color:var(--color-accent)]")} />
                                                    </div>
                                                    <span className="text-sm">Currently Reading</span>
                                                </div>
                                                {row.count > 0 && (
                                                    <span className="text-[10px] font-mono px-1.5 py-0.5 bg-[var(--color-accent)]/15 text-[color:var(--color-accent)]">
                                                        {row.count}
                                                    </span>
                                                )}
                                            </button>
                                        ) : row.kind === "favorites" ? (
                                            <button
                                                type="button"
                                                onClick={() => handleSelectFeed("__favorites__")}
                                                className={cn(
                                                    "w-full flex items-center justify-between px-3 py-2 cursor-pointer transition-colors text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)] hover:bg-[var(--color-surface-muted)]",
                                                    selectedFeedId === "__favorites__" && "bg-[var(--color-accent)]/10 text-[color:var(--color-accent)]",
                                                )}
                                            >
                                                <div className="flex items-center gap-3">
                                                    <div className="w-5 h-5 flex items-center justify-center">
                                                        <Heart className={cn("w-4 h-4 text-[color:var(--color-text-muted)]", selectedFeedId === "__favorites__" && "text-[color:var(--color-accent)] fill-current")} />
                                                    </div>
                                                    <span className="text-sm">Favorites</span>
                                                </div>
                                                {row.count > 0 && (
                                                    <span className="text-[10px] font-mono px-1.5 py-0.5 bg-[var(--color-surface-muted)] text-[color:var(--color-text-muted)]">
                                                        {row.count}
                                                    </span>
                                                )}
                                            </button>
                                        ) : row.kind === "saved" ? (
                                            <button
                                                type="button"
                                                onClick={() => handleSelectFeed("__saved__")}
                                                className={cn(
                                                    "w-full flex items-center justify-between px-3 py-2 cursor-pointer transition-colors text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)] hover:bg-[var(--color-surface-muted)]",
                                                    selectedFeedId === "__saved__" && "bg-[var(--color-accent)]/10 text-[color:var(--color-accent)]",
                                                )}
                                            >
                                                <div className="flex items-center gap-3">
                                                    <div className="w-5 h-5 flex items-center justify-center">
                                                        <Bookmark className={cn("w-4 h-4 text-[color:var(--color-text-muted)]", selectedFeedId === "__saved__" && "fill-current text-[color:var(--color-accent)]")} />
                                                    </div>
                                                    <span className="text-sm">Saved Offline</span>
                                                </div>
                                                {row.count > 0 && (
                                                    <span className="text-[10px] font-mono px-1.5 py-0.5 bg-[var(--color-surface-muted)] text-[color:var(--color-text-muted)]">
                                                        {row.count}
                                                    </span>
                                                )}
                                            </button>
                                        ) : row.kind === "subscriptions-header" ? (
                                            <div className="pt-2 pb-1 select-none">
                                                <div className="mx-2 mb-2.5 border-t border-[var(--color-border)]" />
                                                <div className="px-3 flex items-center justify-between">
                                                    <h2 className="text-[11px] uppercase tracking-wider text-[color:var(--color-text-muted)]">
                                                        Subscriptions
                                                    </h2>
                                                    <IconButton
                                                        onClick={() => setIsAddModalOpen(true)}
                                                        className="-mr-1 h-7 w-7 min-h-0 min-w-0 p-1 text-[color:var(--color-text-secondary)] transition-colors hover:text-[color:var(--color-accent)] hover:bg-[var(--color-surface-muted)] cursor-pointer"
                                                        title="Add Feed"
                                                        label="Add Feed"
                                                        icon={<Plus className="w-4 h-4" />}
                                                    />
                                                </div>
                                            </div>
                                        ) : (
                                            <FeedListItem
                                                feed={row.feed}
                                                isSelected={selectedFeedId === row.feed.id}
                                                onSelect={() => handleSelectFeed(row.feed.id)}
                                                onDelete={() => handleDeleteFeed(row.feed.id)}
                                                onRefresh={() => handleRefreshFeed(row.feed.id)}
                                                isRefreshing={refreshingFeedIds.has(row.feed.id)}
                                                showTouchActions={showTouchActions}
                                            />
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                </div>
            </div>

            <div className={cn(
                "flex-col min-w-0 bg-[var(--color-background)]",
                "h-full flex-1 transition-colors duration-300",
                
                !showMobileList ? "flex" : "hidden",
                
                "md:flex"
            )}>
                
                <header className="shrink-0 px-4 sm:px-6 pt-8 pb-4 flex items-center justify-between gap-4">
                    <div className="flex items-center gap-2 sm:gap-3 min-w-0">
                        
                        <IconButton
                            onClick={handleBackToFeeds}
                            label="Back to feeds"
                            title="Back to feeds"
                            className="md:hidden -ml-2 h-8 w-8 min-h-0 min-w-0 p-1.5 shrink-0 text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-accent)]"
                            icon={<ArrowLeft className="w-5 h-5" />}
                        />

                        <div className="min-w-0">
                            <h1 className="m-0 font-sans text-xl sm:text-[1.45rem] md:text-[1.6rem] leading-[1.1] text-[color:var(--color-text-primary)] truncate">
                                {headerTitle}
                            </h1>
                            <p className="mt-1 text-sm leading-relaxed text-[color:var(--color-text-secondary)] truncate">
                                {displayedArticles.length} {displayedArticles.length === 1 ? "article" : "articles"}
                            </p>
                        </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                        {selectedFeedId === "__unread__" && (
                            <div className="flex h-8 items-center border border-[var(--color-border)]" role="group" aria-label="Read status">
                                {(["unread", "read"] as const).map((mode) => (
                                    <button
                                        key={mode}
                                        type="button"
                                        aria-pressed={readViewMode === mode}
                                        onClick={() => setReadViewMode(mode)}
                                        className={cn(
                                            "inline-flex h-full items-center px-2.5 text-xs cursor-pointer transition-colors",
                                            readViewMode === mode
                                                ? "bg-[var(--color-accent)]/10 text-[color:var(--color-accent)]"
                                                : "text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)]",
                                        )}
                                    >
                                        {mode === "unread" ? "Unread" : "Read"}
                                        <span className="ml-1.5 font-mono text-[10px] opacity-70">
                                            {mode === "unread" ? unreadCount : readCount}
                                        </span>
                                    </button>
                                ))}
                            </div>
                        )}
                        <button
                            type="button"
                            onClick={() => setSortMode((m) => (m === "recent" ? "signal" : "recent"))}
                            className={cn(
                                "inline-flex h-8 items-center border px-2.5 text-xs cursor-pointer transition-colors",
                                sortMode === "signal"
                                    ? "border-[var(--color-accent)] text-[color:var(--color-accent)]"
                                    : "border-[var(--color-border)] text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)]",
                            )}
                            title={sortMode === "signal" ? "Sorting by on-device signal" : "Switch to signal-ranked order"}
                        >
                            {sortMode === "signal" ? "Signal" : "Recent"}
                        </button>
                        {displayedArticles.length > 0 && (
                            confirmClearArticles ? (
                                <div className="flex items-center gap-1">
                                    <Button
                                        variant="danger"
                                        onClick={async () => {
                                            setConfirmClearArticles(false);
                                            const removed = await clearCachedArticles({
                                                feedId: selectedFeed?.id,
                                                includeSavedAndFavorites: false,
                                            });
                                            if (removed > 0) {
                                                toast.success(`Cleared ${removed} cached ${removed === 1 ? "article" : "articles"}`);
                                            } else {
                                                toast.info("Only saved or favorite articles remain");
                                            }
                                        }}
                                        className="h-8 min-h-0 px-2.5 text-xs"
                                    >
                                        Clear
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        onClick={() => setConfirmClearArticles(false)}
                                        className="h-8 min-h-0 px-2 text-xs"
                                    >
                                        Cancel
                                    </Button>
                                </div>
                            ) : (
                                <IconButton
                                    onClick={() => setConfirmClearArticles(true)}
                                    className="h-9 w-9 min-h-0 min-w-0 shrink-0 text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-error)] transition-colors touch-manipulation cursor-pointer"
                                    title={selectedFeed ? `Clear cached articles in ${selectedFeed.title}` : "Clear cached articles (keeps saved & favorites)"}
                                    label="Clear cached articles"
                                    icon={<Trash2 className="w-4 h-4" />}
                                />
                            )
                        )}
                        <IconButton
                            onClick={handleRefreshHeader}
                            disabled={isRefreshingCurrent || isLoading}
                            className="h-9 w-9 min-h-0 min-w-0 shrink-0 text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-accent)] transition-colors disabled:opacity-50 touch-manipulation cursor-pointer"
                            title={selectedFeed ? `Refresh ${selectedFeed.title}` : "Refresh all feeds"}
                            label={selectedFeed ? `Refresh ${selectedFeed.title}` : "Refresh all feeds"}
                            icon={<RefreshCw className={cn("w-4 h-4", (isRefreshingCurrent || isLoading) && "motion-safe:animate-spin")} />}
                        />
                    </div>
                </header>

                <div ref={articleListScrollRef} className="flex-1 overflow-y-auto scrollbar-solid [content-visibility:auto] overscroll-contain pb-4 md:pb-0">
                    {isLoading && feeds.length === 0 ? (
                        <div className="flex items-center justify-center h-full">
                            <Loader2 className="w-6 h-6 motion-safe:animate-spin text-[color:var(--color-text-muted)]" />
                        </div>
                    ) : displayedArticles.length === 0 ? (
                        <EmptyArticles
                            feedTitle={selectedFeed?.title}
                            view={selectedFeedId === "__unread__"
                                ? (readViewMode === "read" ? "__read__" : "__unread__")
                                : (selectedFeedId?.startsWith("__") ? selectedFeedId : undefined)}
                        />
                    ) : (
                        <div className="p-4 sm:p-6">
                            <div className="mx-auto max-w-[var(--container-width-xl)]">
                                <div
                                    className="relative w-full"
                                    style={{ height: `${articleVirtualizer.getTotalSize()}px` }}
                                >
                                    {articleVirtualizer.getVirtualItems().map((virtualRow) => {
                                        const article = displayedArticles[virtualRow.index];
                                        const style = { transform: `translateY(${virtualRow.start}px)` };

                                        if (!article) {
                                            return (
                                                <div
                                                    key={virtualRow.key}
                                                    ref={articleVirtualizer.measureElement}
                                                    data-index={virtualRow.index}
                                                    className="absolute left-0 top-0 w-full py-8 text-center text-sm text-[color:var(--color-text-muted)]"
                                                    style={style}
                                                >
                                                    You've reached the end of the list.
                                                </div>
                                            );
                                        }

                                        return (
                                            <div
                                                key={article.id}
                                                ref={articleVirtualizer.measureElement}
                                                data-index={virtualRow.index}
                                                className="absolute left-0 top-0 w-full pb-4"
                                                style={style}
                                            >
                                                <SwipeableArticleItem
                                                    onSwipeRight={() => toggleArticleRead(article.id)}
                                                    rightLabel={article.isRead ? "Mark Unread" : "Mark Read"}
                                                    rightIcon={article.isRead ? <EyeOff className="w-4 h-4" /> : <CheckCheck className="w-4 h-4" />}
                                                    onSwipeLeft={() => handleDeleteArticleWithUndo(article)}
                                                    leftLabel="Delete"
                                                    leftIcon={<Trash2 className="w-4 h-4" />}
                                                >
                                                    <ArticleCard
                                                        article={article}
                                                        feedTitle={!selectedFeedId || selectedFeedId.startsWith("__") ? feedTitleById.get(article.feedId) : undefined}
                                                        signalInfo={signalMap.get(article.id)}
                                                        duplicates={duplicatesByPrimary.get(article.id)}
                                                        duplicateFeedTitles={feedTitleById}
                                                        onReadArticle={(target) => {
                                                            void recordRssSignalFeedback(target, true).then(() => setSignalFeedbackTick((t) => t + 1));
                                                            openArticleInReader(target);
                                                        }}
                                                        onRead={() => {
                                                            void recordRssSignalFeedback(article, true).then(() => setSignalFeedbackTick((t) => t + 1));
                                                            openArticleInReader(article);
                                                        }}
                                                        onDelete={() => handleDeleteArticleWithUndo(article)}
                                                        onToggleRead={toggleArticleRead}
                                                        onToggleFavorite={(id) => {
                                                            toggleArticleFavorite(id);
                                                            setSignalFeedbackTick((t) => t + 1);
                                                        }}
                                                        onToggleSaved={(id) => {
                                                            toggleArticleSaved(id);
                                                            setSignalFeedbackTick((t) => t + 1);
                                                        }}
                                                    />
                                                </SwipeableArticleItem>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {/* Error Toast */}
            {error && !isAddModalOpen && (
                <div
                    role="alert"
                    className="fixed bottom-[calc(var(--layout-bottom-nav-height)+var(--safe-area-bottom)+var(--spacing-md))] md:bottom-6 left-1/2 -translate-x-1/2 z-[var(--z-popover)] flex items-center gap-2 px-4 py-3 bg-[var(--color-error)] text-[color:var(--color-text-inverse)] text-sm animate-fade-in-up"
                >
                    <AlertCircle className="w-4 h-4 flex-shrink-0" />
                    <span>{error}</span>
                    <IconButton
                        onClick={() => setError(undefined)}
                        label="Dismiss error"
                        className="ml-2 text-[color:var(--color-text-inverse)] hover:text-[color:var(--color-accent)]"
                        icon={<>✕</>}
                    />
                </div>
            )}
        </div>
        )}

            <AddFeedModal
                isOpen={isAddModalOpen}
                onClose={() => { setIsAddModalOpen(false); setError(undefined); }}
                onSubmit={handleAddFeed}
                isLoading={isLoading}
                error={error}
            />

            <ConfirmDialog
                isOpen={!!deleteFeedId}
                title="Remove Feed"
                message="Are you sure you want to remove this feed and its unread articles?"
                confirmLabel="Remove"
                cancelLabel="Cancel"
                variant="danger"
                onConfirm={handleConfirmDeleteFeed}
                onCancel={() => setDeleteFeedId(null)}
            />
        </>
    );
}
