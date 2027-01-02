import { create } from "zustand";
import { persist } from "zustand/middleware";
import { deferredJsonStorage, memoizePartialize } from "../lib/persist-storage";
import {
    fetchAndParseFeed,
    materializeFeed,
    convertMarkdownToHtml,
} from "../services/RssService";
import { scheduleMutationSync } from "../lib/sync-orchestrator";
import type { RssFeed, RssArticle, DeletionTombstone } from "../types";
import { isTauri } from "../lib/env";
import { trackNativeLoad } from "../lib/native-hydration";
import { useLibraryStore } from "./libraryStore";
import { useUIStore } from "./uiStore";
import { useSettingsStore } from "./settingsStore";
import { mapSettledWithConcurrency } from "../lib/concurrency";
import { needsMarkdownRender, renderMarkdownBatch } from "../lib/article-markdown";
import {
    ARCHIVE_FEED_ID,
    canonicalArticleIdentity,
    deriveArticleId,
    normalizeFeedUrl,
} from "../lib/rss-identity";

const RSS_REFRESH_CONCURRENCY = 4;

type SqliteStorage = typeof import("../lib/sqlite-storage");
let sqliteModule: Promise<SqliteStorage> | null = null;
type RssWriteResult = Promise<unknown> | ReadonlyArray<Promise<unknown>> | void;

/**
 * Runs an RSS write against SQLite and reports every failure. The in-memory
 * state has already changed by the time this runs, so a failed write means
 * the change is lost on the next launch: it must be visible, never swallowed.
 * `op` may return one promise or several (one per article); each rejection
 * is reported on its own.
 */
function persistRss(label: string, op: (sqlite: SqliteStorage) => RssWriteResult): Promise<void> {
    const report = (err: unknown) => {
        console.error(`[RssStore] SQLite write failed (${label}):`, err);
    };
    // One shared import: a failed load is retried on the next write.
    sqliteModule ??= import("../lib/sqlite-storage").catch((err: unknown) => {
        sqliteModule = null;
        throw err;
    });
    return sqliteModule
        .then(async (sqlite) => {
            const result = op(sqlite);
            if (Array.isArray(result)) {
                const settled = await Promise.allSettled(result as ReadonlyArray<Promise<unknown>>);
                for (const outcome of settled) {
                    if (outcome.status === "rejected") report(outcome.reason);
                }
            } else {
                await result;
            }
        })
        .catch(report);
}

function rssArticleRow(a: RssArticle) {
    return {
        id: a.id,
        feedId: a.feedId,
        guid: a.guid,
        title: a.title,
        author: a.author,
        url: a.url,
        summary: a.summary,
        contentSource: a.contentSource,
        imageUrl: a.imageUrl,
        publishedAt: a.publishedAt ? new Date(a.publishedAt).getTime() : undefined,
        fetchedAt: a.fetchedAt ? new Date(a.fetchedAt).getTime() : undefined,
        isRead: a.isRead,
        isFavorite: a.isFavorite,
        isSaved: a.isSaved ?? false,
        progress: a.progress,
    };
}

/** Resolves once a store read its persisted copy. */
function hydrated(store: { persist: { hasHydrated(): boolean; onFinishHydration(done: () => void): () => void } }): Promise<void> {
    if (store.persist.hasHydrated()) return Promise.resolve();
    return new Promise((resolve) => {
        const stop = store.persist.onFinishHydration(() => {
            stop();
            resolve();
        });
    });
}

/** How many of the newest articles are loaded at startup. */
const STARTUP_ARTICLES = 1000;

/**
 * SQLite holds the feeds and articles; the persisted copy only fills the
 * screen until they are read. What it has and SQLite does not was deleted or
 * cleaned up, here or by a sync, and is dropped, except feeds an earlier
 * version received from another device and never stored: those are stored now.
 */
async function loadRssFromSqlite(): Promise<void> {
    const {
        sqliteCleanupOldRssArticles, sqliteGetRssArticle, sqliteGetRssArticles, sqliteGetRssFeeds, sqliteSaveRssFeed,
    } = await import("../lib/sqlite-storage");
    // Both say what may be loaded: how long to keep articles, and what was deleted.
    await Promise.all([hydrated(useSettingsStore), hydrated(useLibraryStore)]);
    const { settings } = useSettingsStore.getState();
    if (settings?.rssRetentionDays > 0) {
        // Before reading, or the articles it removes would be loaded again.
        await sqliteCleanupOldRssArticles(settings.rssRetentionDays, settings.rssKeepUnread).catch((err) => {
            console.error("[RssStore] Article retention cleanup failed:", err);
        });
    }

    const persisted = useRssStore.getState();
    const [dbFeeds, dbArticles] = await Promise.all([
        sqliteGetRssFeeds(),
        sqliteGetRssArticles(undefined, STARTUP_ARTICLES, 0),
    ]);
    const isDeleted = (type: "feed" | "rss_article", id: string, itemTimestampMs?: number) =>
        useLibraryStore.getState().deletionTombstones.some((t) => {
            const matchesType =
                type === "feed"
                    ? t.entityType === "feed" || (t.entityType as string) === "rss_feed"
                    : t.entityType === type;
            if (!matchesType || t.entityId !== id) return false;
            if (itemTimestampMs !== undefined && Number.isFinite(itemTimestampMs)) {
                const delMs = new Date(t.deletedAt).getTime();
                if (Number.isFinite(delMs) && itemTimestampMs > delMs) return false;
            }
            return true;
        });

    const storedFeedIds = new Set(dbFeeds.map((feed) => feed.id));
    for (const feed of persisted.feeds) {
        if (storedFeedIds.has(feed.id) || isDeleted("feed", feed.id)) continue;
        await sqliteSaveRssFeed({
            id: feed.id,
            title: feed.title,
            url: feed.url,
            siteUrl: feed.siteUrl,
            description: feed.description,
            iconUrl: feed.iconUrl,
            lastFetched: feed.lastFetched ? new Date(feed.lastFetched).getTime() : undefined,
            addedAt: feed.addedAt ? new Date(feed.addedAt).getTime() : Date.now(),
            errorMessage: feed.errorMessage,
            unreadCount: feed.unreadCount ?? 0,
        });
    }

    // An empty answer is also what a failed read gives: nothing is dropped then.
    const gone = new Set<string>();
    if (dbArticles.length > 0) {
        const loaded = new Set(dbArticles.map((article) => article.id));
        for (const article of persisted.articles) {
            if (loaded.has(article.id)) continue;
            // Older than what was loaded: ask for it.
            const exists = dbArticles.length >= STARTUP_ARTICLES && await sqliteGetRssArticle(article.id);
            if (!exists) gone.add(article.id);
        }
    }

    useRssStore.setState((current) => {
        const feeds = current.feeds.filter((feed) => storedFeedIds.has(feed.id) || !isDeleted("feed", feed.id));
        const feedIds = new Set(feeds.map((feed) => feed.id));
        for (const df of dbFeeds) {
            // Removed while this was loading.
            if (feedIds.has(df.id) || isDeleted("feed", df.id, df.addedAt)) continue;
            feeds.push({
                id: df.id,
                title: df.title,
                url: df.url,
                siteUrl: df.siteUrl,
                description: df.description,
                iconUrl: df.iconUrl,
                lastFetched: df.lastFetched ? new Date(df.lastFetched) : undefined,
                addedAt: df.addedAt ? new Date(df.addedAt) : new Date(),
                errorMessage: df.errorMessage,
                unreadCount: df.unreadCount,
            });
        }

        const activeFeedTimestamps = new Map(feeds.map((f) => [f.id, new Date(f.addedAt).getTime()]));
        const articleMap = new Map(
            current.articles.filter((article) => !gone.has(article.id)).map((article) => [article.id, article]),
        );
        for (const da of dbArticles) {
            const existing = articleMap.get(da.id);
            if (existing) {
                articleMap.set(da.id, {
                    ...existing,
                    ...(da.guid ? { guid: da.guid } : {}),
                    isRead: da.isRead,
                    isFavorite: da.isFavorite,
                    isSaved: da.isSaved,
                    ...(da.progress != null ? { progress: da.progress } : {}),
                });
                continue;
            }
            const feedAddedMs = activeFeedTimestamps.get(da.feedId);
            if (
                isDeleted("rss_article", da.id, da.fetchedAt) ||
                (da.feedId !== ARCHIVE_FEED_ID && isDeleted("feed", da.feedId, feedAddedMs))
            ) {
                continue;
            }
            articleMap.set(da.id, {
                id: da.id,
                feedId: da.feedId,
                guid: da.guid,
                title: da.title,
                author: da.author,
                url: da.url,
                content: "",
                summary: da.summary,
                contentSource: da.contentSource as 'feed' | 'extracted' | undefined,
                imageUrl: da.imageUrl,
                publishedAt: da.publishedAt ? new Date(da.publishedAt) : undefined,
                fetchedAt: da.fetchedAt ? new Date(da.fetchedAt) : new Date(),
                isRead: da.isRead,
                isFavorite: da.isFavorite,
                isSaved: da.isSaved,
                progress: da.progress,
            });
        }
        return { feeds, articles: [...articleMap.values()] };
    });
}

const rssArticleSortCache = new WeakMap<RssArticle[], {
    allSorted: RssArticle[];
    feedSorted: Map<string, RssArticle[]>;
}>();

const rssArticleIdMapCache = new WeakMap<RssArticle[], Map<string, RssArticle>>();

export function getRssArticleById(articles: RssArticle[], articleId: string): RssArticle | undefined {
    let map = rssArticleIdMapCache.get(articles);
    if (!map) {
        map = new Map();
        for (let i = 0; i < articles.length; i++) {
            map.set(articles[i].id, articles[i]);
        }
        rssArticleIdMapCache.set(articles, map);
    }
    return map.get(articleId);
}

const rssFeedIdMapCache = new WeakMap<RssFeed[], Map<string, RssFeed>>();

export function getRssFeedById(feeds: RssFeed[], feedId: string): RssFeed | undefined {
    let map = rssFeedIdMapCache.get(feeds);
    if (!map) {
        map = new Map();
        for (let i = 0; i < feeds.length; i++) {
            map.set(feeds[i].id, feeds[i]);
        }
        rssFeedIdMapCache.set(feeds, map);
    }
    return map.get(feedId);
}

const rssFeedByNormalizedUrlCache = new WeakMap<RssFeed[], Map<string, RssFeed>>();

export function getRssFeedByNormalizedUrl(feeds: RssFeed[], url: string): RssFeed | undefined {
    let map = rssFeedByNormalizedUrlCache.get(feeds);
    if (!map) {
        map = new Map();
        for (let i = 0; i < feeds.length; i++) {
            map.set(normalizeFeedUrl(feeds[i].url), feeds[i]);
        }
        rssFeedByNormalizedUrlCache.set(feeds, map);
    }
    return map.get(normalizeFeedUrl(url));
}

function getRssArticleTimestamp(article: RssArticle): number {
    const dateValue = article.publishedAt ?? article.fetchedAt;
    const timestamp = new Date(dateValue).getTime();
    return Number.isFinite(timestamp) ? timestamp : 0;
}

const PERSISTED_RSS_ARTICLE_LIMIT = 500;
const PERSISTED_RSS_ARTICLE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function rssArticleTimestamp(article: RssArticle): number {
    const published = new Date(article.publishedAt as unknown as string | Date).getTime();
    if (Number.isFinite(published)) return published;
    const fetched = new Date(article.fetchedAt as unknown as string | Date).getTime();
    return Number.isFinite(fetched) ? fetched : Number.NaN;
}

/**
 * Retention for the persisted article list. Favorites are the user's explicit
 * "keep this" and are never aged out or capped. Everything else keeps the
 * newest PERSISTED_RSS_ARTICLE_LIMIT articles from the last 30 days; an article
 * with no usable date is treated as new rather than silently dropped. The
 * original array order is preserved so the UI does not reshuffle.
 */
/**
 * Articles stored before feeds were converted in Rust may still hold raw
 * Markdown. Render those once (one batched IPC call) and return the patched
 * array, or `null` when nothing needed converting.
 */
export async function convertStoredMarkdownArticles(
    articles: RssArticle[],
    render: (items: string[]) => Promise<string[]> = renderMarkdownBatch,
): Promise<Map<string, Pick<RssArticle, "content" | "summary">> | null> {
    const jobs: Array<{ id: string; field: "content" | "summary" }> = [];
    const inputs: string[] = [];
    for (const article of articles) {
        for (const field of ["content", "summary"] as const) {
            const value = article[field];
            if (needsMarkdownRender(value)) {
                jobs.push({ id: article.id, field });
                inputs.push(value);
            }
        }
    }
    if (jobs.length === 0) return null;
    const rendered = await render(inputs);
    if (rendered.length !== inputs.length) return null;
    const patches = new Map<string, Pick<RssArticle, "content" | "summary">>();
    jobs.forEach((job, index) => {
        const patch = patches.get(job.id) ?? {} as Pick<RssArticle, "content" | "summary">;
        patch[job.field] = rendered[index];
        patches.set(job.id, patch);
    });
    return patches;
}

export function selectPersistedRssArticles(
    articles: RssArticle[],
    now: number,
    annotatedArticleIds?: ReadonlySet<string>,
): RssArticle[] {
    const cutoff = now - PERSISTED_RSS_ARTICLE_MAX_AGE_MS;
    const candidates: Array<{ index: number; time: number }> = [];
    for (let index = 0; index < articles.length; index++) {
        const article = articles[index];
        if (article.isFavorite || article.isSaved || (annotatedArticleIds && annotatedArticleIds.has(article.id))) continue;
        const time = rssArticleTimestamp(article);
        if (Number.isFinite(time) && time < cutoff) continue;
        candidates.push({ index, time: Number.isFinite(time) ? time : Number.POSITIVE_INFINITY });
    }
    candidates.sort((a, b) => b.time - a.time || a.index - b.index);
    const keep = new Set<number>();
    for (let i = 0; i < candidates.length && i < PERSISTED_RSS_ARTICLE_LIMIT; i++) {
        keep.add(candidates[i].index);
    }
    return articles.filter((article, index) =>
        article.isFavorite || article.isSaved || (annotatedArticleIds && annotatedArticleIds.has(article.id)) || keep.has(index)
    );
}

/**
 * Feeds with their unread counts recomputed from the articles that are saved.
 * The browser build keeps only recent articles, so a count taken before that
 * cut (100 for a feed with years of items) would otherwise survive the reload
 * while most of its articles do not.
 */
export function withPersistedUnreadCounts(feeds: RssFeed[], articles: RssArticle[]): RssFeed[] {
    const unread = new Map<string, number>();
    for (const article of articles) {
        if (!article.isRead) unread.set(article.feedId, (unread.get(article.feedId) ?? 0) + 1);
    }
    if (feeds.every((feed) => feed.unreadCount === (unread.get(feed.id) ?? 0))) return feeds;
    return feeds.map((feed) => {
        const count = unread.get(feed.id) ?? 0;
        return feed.unreadCount === count ? feed : { ...feed, unreadCount: count };
    });
}

function sortRssArticlesByDateDesc(articles: RssArticle[]): RssArticle[] {
    const sortable = articles.map((article, index) => ({
        article,
        timestamp: getRssArticleTimestamp(article),
        index,
    }));

    sortable.sort((left, right) => {
        if (right.timestamp !== left.timestamp) {
            return right.timestamp - left.timestamp;
        }
        return left.index - right.index;
    });

    return sortable.map((entry) => entry.article);
}

function getSortedRssArticleLookup(articles: RssArticle[]): {
    allSorted: RssArticle[];
    feedSorted: Map<string, RssArticle[]>;
} {
    const existingLookup = rssArticleSortCache.get(articles);
    if (existingLookup) {
        return existingLookup;
    }

    const allSorted = sortRssArticlesByDateDesc(articles);
    const nextLookup = {
        allSorted,
        feedSorted: new Map<string, RssArticle[]>(),
    };
    rssArticleSortCache.set(articles, nextLookup);
    return nextLookup;
}

function getSortedRssArticlesForFeed(articles: RssArticle[], feedId: string): RssArticle[] {
    const lookup = getSortedRssArticleLookup(articles);
    const existingFeedArticles = lookup.feedSorted.get(feedId);
    if (existingFeedArticles) {
        return existingFeedArticles;
    }

    const nextFeedArticles = lookup.allSorted.filter((article) => article.feedId === feedId);
    lookup.feedSorted.set(feedId, nextFeedArticles);
    return nextFeedArticles;
}

interface RssStore {
    feeds: RssFeed[];
    articles: RssArticle[];
    isLoading: boolean;
    error?: string;
    currentArticle: RssArticle | null;
    deletionTombstones: DeletionTombstone[];

    addFeed: (url: string) => Promise<RssFeed | null>;
    removeFeed: (feedId: string) => void;
    deleteArticle: (articleId: string) => void;
    clearCachedArticles: (options?: { includeSavedAndFavorites?: boolean; feedId?: string }) => Promise<number>;
    restoreArticle: (article: RssArticle) => void;
    refreshFeed: (feedId: string) => Promise<void>;
    refreshAll: () => Promise<void>;
    markArticleRead: (articleId: string) => void;
    toggleArticleRead: (articleId: string) => void;
    toggleArticleFavorite: (articleId: string) => void;
    toggleArticleSaved: (articleId: string) => void;
    markArticleSaved: (articleId: string, isSaved: boolean) => void;
    cleanupOldArticles: () => Promise<number>;
    getArticlesForFeed: (feedId: string) => RssArticle[];
    getAllArticles: () => RssArticle[];
    getArticle: (articleId: string) => RssArticle | undefined;
    loadArticle: (articleId: string) => Promise<RssArticle | undefined>;
    openArticleInReader: (article: RssArticle) => void;
    closeArticleViewer: () => void;
    setCurrentArticle: (article: RssArticle | null) => void;
    updateArticleContent: (articleId: string, fullContent: string) => void;
    updateArticleProgress: (articleId: string, progress: number) => void;
    fetchFullArticle: (articleId: string) => Promise<string | null>;
    setError: (error?: string) => void;
}

function findMatchingArticleIndex(
    articles: RssArticle[],
    feedId: string,
    candidate: { guid?: string; url?: string },
): number {
    const candidateGuid = candidate.guid?.trim();
    const candidateNormUrl = candidate.url ? normalizeFeedUrl(candidate.url) : "";
    return articles.findIndex((existing) => {
        if (existing.feedId !== feedId && existing.feedId !== ARCHIVE_FEED_ID) return false;
        if (candidateGuid && existing.guid?.trim() === candidateGuid) return true;
        if (candidateNormUrl && existing.url && normalizeFeedUrl(existing.url) === candidateNormUrl) {
            return true;
        }
        return false;
    });
}

function mergeArticleWithPreserved(existing: RssArticle, incoming: RssArticle): RssArticle {
    const preferredContent = existing.content.length > incoming.content.length
        ? existing.content
        : incoming.content;
    const preferredProgress = Math.max(existing.progress ?? 0, incoming.progress ?? 0);
    return {
        ...incoming,
        id: incoming.id,
        feedId: incoming.feedId,
        guid: incoming.guid || existing.guid,
        content: preferredContent,
        fullContent: existing.fullContent || incoming.fullContent,
        contentSource: existing.contentSource || incoming.contentSource,
        isRead: existing.isRead || incoming.isRead,
        isFavorite: existing.isFavorite || incoming.isFavorite,
        isSaved: existing.isSaved || incoming.isSaved,
        ...(preferredProgress > 0 ? { progress: preferredProgress } : {}),
    };
}

export const useRssStore = create<RssStore>()(
    persist(
        (set, get) => ({
            feeds: [],
            articles: [],
            isLoading: false,
            error: undefined,
            currentArticle: null,
            deletionTombstones: [],

            addFeed: async (url: string) => {
                set({ isLoading: true, error: undefined });
                try {
                    const parsed = await fetchAndParseFeed(url);
                    const { feed: baseFeed, articles } = await materializeFeed(url, parsed);

                    const existing =
                        getRssFeedById(get().feeds, baseFeed.id) ||
                        getRssFeedByNormalizedUrl(get().feeds, baseFeed.url) ||
                        getRssFeedByNormalizedUrl(get().feeds, url);
                    if (existing) {
                        set({ isLoading: false, error: 'This feed is already subscribed.' });
                        return null;
                    }

                    const now = new Date();
                    const relinkedIdMap = new Map<string, { newId: string; url: string; title: string }>();
                    const articlesByNormUrl = new Map<string, { newId: string; url: string; title: string }>();
                    const replacedLegacyIds: string[] = [];
                    const reclaimedOrNewArticles: RssArticle[] = [];
                    const restoredIds = new Set<string>();
                    const nextArticles = [...get().articles];

                    for (const incoming of articles) {
                        if (incoming.url) {
                            articlesByNormUrl.set(normalizeFeedUrl(incoming.url), {
                                newId: incoming.id,
                                url: incoming.url,
                                title: incoming.title,
                            });
                        }
                        const matchIdx = findMatchingArticleIndex(nextArticles, baseFeed.id, incoming);
                        if (matchIdx !== -1) {
                            const previous = nextArticles[matchIdx];
                            const merged = mergeArticleWithPreserved(previous, incoming);
                            if (previous.id !== incoming.id) {
                                relinkedIdMap.set(previous.id, {
                                    newId: incoming.id,
                                    url: merged.url,
                                    title: merged.title,
                                });
                                replacedLegacyIds.push(previous.id);
                            }
                            nextArticles[matchIdx] = merged;
                            reclaimedOrNewArticles.push(merged);
                            restoredIds.add(merged.id);
                            continue;
                        }
                        nextArticles.push(incoming);
                        reclaimedOrNewArticles.push(incoming);
                        restoredIds.add(incoming.id);
                    }

                    const unreadCount = nextArticles.filter(
                        (a) => a.feedId === baseFeed.id && !a.isRead,
                    ).length;
                    const feed: RssFeed = {
                        ...baseFeed,
                        addedAt: now,
                        unreadCount,
                    };

                    set({
                        feeds: [...get().feeds, feed],
                        articles: nextArticles,
                        isLoading: false,
                    });

                    // Relink any preserved annotations pointing at replaced/legacy RSS article IDs.
                    const existingArticleIds = new Set(nextArticles.map((a) => a.id));
                    const libState = useLibraryStore.getState();
                    let annotationsChanged = false;
                    const updatedBooksForSqlite = new Set<string>();
                    const updatedAnnotations = libState.annotations.map((ann) => {
                        if (!ann.bookId.startsWith("rss:")) return ann;
                        const oldArtId = ann.bookId.slice(4);
                        const relinkById = relinkedIdMap.get(oldArtId);
                        const normSrc = ann.sourceUrl ? normalizeFeedUrl(ann.sourceUrl) : "";
                        const relinkByUrl = !existingArticleIds.has(oldArtId) && normSrc
                            ? articlesByNormUrl.get(normSrc)
                            : undefined;
                        const target = relinkById ?? relinkByUrl;
                        if (!target) return ann;

                        annotationsChanged = true;
                        const targetBookId = `rss:${target.newId}`;
                        updatedBooksForSqlite.add(`rss:${oldArtId}`);
                        updatedBooksForSqlite.add(targetBookId);
                        return {
                            ...ann,
                            bookId: targetBookId,
                            referenceId: targetBookId,
                            sourceUrl: ann.sourceUrl || target.url,
                            sourceTitle: ann.sourceTitle || target.title,
                            updatedAt: now,
                        };
                    });

                    useLibraryStore.setState((state) => ({
                        ...(annotationsChanged ? { annotations: updatedAnnotations } : {}),
                        deletionTombstones: state.deletionTombstones.filter((t) => {
                            if (t.entityId === feed.id && (t.entityType === "feed" || (t.entityType as string) === "rss_feed")) {
                                return false;
                            }
                            if (t.entityType === "rss_article" && (restoredIds.has(t.entityId) || relinkedIdMap.has(t.entityId))) {
                                return false;
                            }
                            return true;
                        }),
                    }));

                    if (isTauri()) {
                        void persistRss("add feed", async ({ sqliteSaveRssFeed, sqliteSaveRssArticle, sqliteDeleteRssArticle }) => {
                            await sqliteSaveRssFeed({
                                id: feed.id,
                                title: feed.title,
                                url: feed.url,
                                siteUrl: feed.siteUrl,
                                description: feed.description,
                                iconUrl: feed.iconUrl,
                                lastFetched: feed.lastFetched ? new Date(feed.lastFetched).getTime() : undefined,
                                addedAt: now.getTime(),
                                errorMessage: feed.errorMessage,
                                unreadCount: feed.unreadCount,
                            });
                            for (const a of reclaimedOrNewArticles) {
                                await sqliteSaveRssArticle(rssArticleRow(a), a.content, a.fullContent);
                            }
                            for (const oldId of replacedLegacyIds) {
                                await sqliteDeleteRssArticle(oldId);
                            }
                        });
                        if (annotationsChanged && updatedBooksForSqlite.size > 0) {
                            void import("../lib/sqlite-storage").then(async ({ sqliteSaveBookAnnotations }) => {
                                for (const bId of updatedBooksForSqlite) {
                                    const anns = updatedAnnotations
                                        .filter((a) => a.bookId === bId)
                                        .map((a) => JSON.stringify(a));
                                    await sqliteSaveBookAnnotations(bId, anns);
                                }
                            }).catch((err) => {
                                console.error("[RssStore] Failed to relink RSS annotations in SQLite:", err);
                            });
                        }
                    }

                    scheduleMutationSync();
                    return feed;
                } catch (err) {
                    const message = err instanceof Error ? err.message : 'Failed to add feed';
                    set({ isLoading: false, error: message });
                    return null;
                }
            },

            removeFeed: (feedId: string) => {
                const now = new Date().toISOString();
                const annotations = useLibraryStore.getState().annotations;
                const annotatedArticleIds = new Set<string>();
                for (const ann of annotations) {
                    annotatedArticleIds.add(
                        ann.bookId.startsWith("rss:") ? ann.bookId.slice(4) : ann.bookId,
                    );
                }
                const feedArticles = get().articles.filter((a) => a.feedId === feedId);
                const preserved = feedArticles.filter(
                    (a) => a.isSaved || a.isFavorite || annotatedArticleIds.has(a.id),
                );
                const preservedIds = new Set(preserved.map((a) => a.id));
                const archivedArticles = preserved.map((a) => ({
                    ...a,
                    feedId: ARCHIVE_FEED_ID,
                }));

                set((state) => ({
                    feeds: state.feeds.filter((f) => f.id !== feedId),
                    articles: state.articles.flatMap((a) => {
                        if (a.feedId !== feedId) return [a];
                        return preservedIds.has(a.id)
                            ? [{ ...a, feedId: ARCHIVE_FEED_ID }]
                            : [];
                    }),
                    currentArticle:
                        state.currentArticle && state.currentArticle.feedId === feedId
                            ? (preservedIds.has(state.currentArticle.id)
                                ? { ...state.currentArticle, feedId: ARCHIVE_FEED_ID }
                                : null)
                            : state.currentArticle,
                }));
                if (isTauri()) {
                    void persistRss("remove feed", async ({ sqliteSaveRssArticle, sqliteDeleteRssFeed }) => {
                        for (const archived of archivedArticles) {
                            await sqliteSaveRssArticle(rssArticleRow(archived), archived.content, archived.fullContent);
                        }
                        await sqliteDeleteRssFeed(feedId);
                    });
                }
                useLibraryStore.setState((state) => ({
                    deletionTombstones: [
                        ...state.deletionTombstones.filter(
                            (t) =>
                                !(
                                    t.entityId === feedId &&
                                    (t.entityType === "feed" || (t.entityType as string) === "rss_feed")
                                ),
                        ),
                        { entityId: feedId, entityType: "feed", deletedAt: now },
                    ],
                }));
                scheduleMutationSync();
            },

            deleteArticle: (articleId: string) => {
                const now = new Date().toISOString();
                set(state => ({
                    articles: state.articles.filter(a => a.id !== articleId),
                }));
                if (isTauri()) {
                    void persistRss("delete article", ({ sqliteDeleteRssArticle }) => sqliteDeleteRssArticle(articleId));
                }
                useLibraryStore.setState(state => ({
                    deletionTombstones: [
                        ...state.deletionTombstones,
                        { entityId: articleId, entityType: "rss_article", deletedAt: now },
                    ],
                }));
                scheduleMutationSync();
            },

            clearCachedArticles: async (options) => {
                const includeSavedAndFavorites = options?.includeSavedAndFavorites ?? false;
                const feedId = options?.feedId;
                const current = get().articles;
                const toRemove = current.filter((a) => {
                    if (feedId && a.feedId !== feedId) return false;
                    if (!includeSavedAndFavorites && (a.isSaved || a.isFavorite)) return false;
                    return true;
                });
                if (toRemove.length === 0) return 0;

                const removeIds = new Set(toRemove.map((a) => a.id));
                const now = new Date().toISOString();
                set((state) => ({
                    articles: state.articles.filter((a) => !removeIds.has(a.id)),
                    currentArticle:
                        state.currentArticle && removeIds.has(state.currentArticle.id)
                            ? null
                            : state.currentArticle,
                }));

                useLibraryStore.setState((state) => {
                    const existingIds = new Set(
                        state.deletionTombstones
                            .filter((t) => t.entityType === "rss_article")
                            .map((t) => t.entityId),
                    );
                    const added = toRemove
                        .filter((a) => !existingIds.has(a.id))
                        .map((a) => ({
                            entityId: a.id,
                            entityType: "rss_article" as const,
                            deletedAt: now,
                        }));
                    return added.length > 0
                        ? { deletionTombstones: [...state.deletionTombstones, ...added] }
                        : state;
                });
                scheduleMutationSync();

                if (isTauri()) {
                    await persistRss("clear cached articles", async ({ sqliteDeleteRssArticle }) => {
                        for (const a of toRemove) {
                            await sqliteDeleteRssArticle(a.id);
                        }
                    });
                }

                return toRemove.length;
            },

            restoreArticle: (article: RssArticle) => {
                set(state => {
                    if (state.articles.some(a => a.id === article.id)) return state;
                    return { articles: [article, ...state.articles] };
                });
                if (isTauri()) {
                    void persistRss("restore article", ({ sqliteSaveRssArticle }) =>
                        sqliteSaveRssArticle(rssArticleRow(article), article.content, article.fullContent)
                    );
                }
                useLibraryStore.setState(state => ({
                    deletionTombstones: state.deletionTombstones.filter(t => t.entityId !== article.id),
                }));
                scheduleMutationSync();
            },

            refreshFeed: async (feedId: string) => {
                const feed = getRssFeedById(get().feeds, feedId);
                if (!feed) return;

                try {
                    const parsed = await fetchAndParseFeed(feed.url);
                    const now = new Date();

                    const currentArticles = get().articles;
                    const existingKeys = new Set<string>();
                    for (const a of currentArticles) {
                        if (a.feedId !== feedId) continue;
                        existingKeys.add(canonicalArticleIdentity(a));
                        if (a.url) existingKeys.add(`url:${normalizeFeedUrl(a.url)}`);
                    }

                    const seenBatchKeys = new Set<string>();
                    const incomingCandidates = parsed.articles.filter((a) => {
                        const canonKey = canonicalArticleIdentity(a);
                        const urlKey = a.url ? `url:${normalizeFeedUrl(a.url)}` : "";
                        if (existingKeys.has(canonKey) || (urlKey && existingKeys.has(urlKey))) {
                            return false;
                        }
                        if (seenBatchKeys.has(canonKey)) return false;
                        seenBatchKeys.add(canonKey);
                        return true;
                    });

                    const newArticles: RssArticle[] = await Promise.all(
                        incomingCandidates.map(async (a) => ({
                            id: await deriveArticleId(feedId, a),
                            feedId,
                            guid: a.guid,
                            title: a.title,
                            author: a.author,
                            url: a.url,
                            content: await convertMarkdownToHtml(a.content),
                            summary: await convertMarkdownToHtml(a.summary ?? ""),
                            imageUrl: a.imageUrl,
                            publishedAt: a.publishedAt,
                            fetchedAt: now,
                            isRead: false,
                            isFavorite: false,
                            isSaved: false,
                        })),
                    );

                    const archivedReclaims = new Map<string, RssArticle>();
                    const freshOnly: RssArticle[] = [];
                    for (const incoming of newArticles) {
                        const archIdx = findMatchingArticleIndex(currentArticles, ARCHIVE_FEED_ID, incoming);
                        if (archIdx !== -1 && currentArticles[archIdx].feedId === ARCHIVE_FEED_ID) {
                            const archived = currentArticles[archIdx];
                            archivedReclaims.set(archived.id, mergeArticleWithPreserved(archived, incoming));
                        } else {
                            freshOnly.push(incoming);
                        }
                    }

                    const changedArticles = [...archivedReclaims.values(), ...freshOnly];

                    set(state => {
                        const updatedArticles = archivedReclaims.size > 0
                            ? state.articles.map((a) => archivedReclaims.get(a.id) ?? a)
                            : state.articles;
                        const combinedArticles = [...freshOnly, ...updatedArticles];
                        const unreadCount = combinedArticles.filter(
                            (a) => a.feedId === feedId && !a.isRead,
                        ).length;
                        return {
                            articles: combinedArticles,
                            feeds: state.feeds.map(f =>
                                f.id === feedId
                                    ? { ...f, lastFetched: now, errorMessage: undefined, unreadCount, title: parsed.feed.title || f.title }
                                    : f,
                            ),
                        };
                    });

                    if (isTauri()) {
                        void persistRss("refresh feed", ({ sqliteSaveRssFeed, sqliteSaveRssArticle }) => {
                            const writes: Promise<unknown>[] = [];
                            const updatedFeed = getRssFeedById(get().feeds, feedId);
                            if (updatedFeed) {
                                writes.push(sqliteSaveRssFeed({
                                    id: updatedFeed.id,
                                    title: updatedFeed.title,
                                    url: updatedFeed.url,
                                    siteUrl: updatedFeed.siteUrl,
                                    description: updatedFeed.description,
                                    iconUrl: updatedFeed.iconUrl,
                                    lastFetched: now.getTime(),
                                    errorMessage: undefined,
                                    unreadCount: updatedFeed.unreadCount,
                                }));
                            }
                            for (const a of changedArticles) {
                                writes.push(sqliteSaveRssArticle(rssArticleRow(a), a.content, a.fullContent));
                            }
                            return writes;
                        });
                    }

                    scheduleMutationSync();
                } catch (err) {
                    const message = err instanceof Error ? err.message : 'Refresh failed';
                    set(state => ({
                        feeds: state.feeds.map(f =>
                            f.id === feedId ? { ...f, errorMessage: message } : f,
                        ),
                    }));
                }
            },

            refreshAll: async () => {
                set({ isLoading: true });
                const feeds = get().feeds;
                // Bounded: all feeds at once meant N parallel fetches + parses + markdown
                // conversions competing with the UI.
                await mapSettledWithConcurrency(feeds, RSS_REFRESH_CONCURRENCY, (f) => get().refreshFeed(f.id));
                set({ isLoading: false });
            },

            markArticleRead: (articleId: string) => {
                set(state => {
                    const article = getRssArticleById(state.articles, articleId);
                    if (!article) return state;
                    const wasRead = article.isRead;
                    return {
                        articles: state.articles.map(a =>
                            a.id === articleId ? { ...a, isRead: true } : a,
                        ),
                        feeds: wasRead ? state.feeds : state.feeds.map(f =>
                            f.id === article.feedId
                                ? { ...f, unreadCount: Math.max(0, f.unreadCount - 1) }
                                : f,
                        ),
                    };
                });
                if (isTauri()) {
                    void persistRss("mark read", ({ sqliteMarkArticleRead }) => sqliteMarkArticleRead(articleId, true));
                }
                scheduleMutationSync();
            },

            toggleArticleRead: (articleId: string) => {
                let nextRead = false;
                set(state => {
                    const article = getRssArticleById(state.articles, articleId);
                    if (!article) return state;
                    const newRead = !article.isRead;
                    nextRead = newRead;
                    return {
                        articles: state.articles.map(a =>
                            a.id === articleId ? { ...a, isRead: newRead } : a,
                        ),
                        feeds: state.feeds.map(f =>
                            f.id === article.feedId
                                ? { ...f, unreadCount: newRead
                                    ? Math.max(0, f.unreadCount - 1)
                                    : f.unreadCount + 1
                                }
                                : f,
                        ),
                    };
                });
                if (isTauri()) {
                    void persistRss("toggle read", ({ sqliteMarkArticleRead }) => sqliteMarkArticleRead(articleId, nextRead));
                }
                scheduleMutationSync();
            },

            toggleArticleFavorite: (articleId: string) => {
                let nextFav = false;
                set(state => {
                    const article = getRssArticleById(state.articles, articleId);
                    nextFav = article ? !article.isFavorite : false;
                    return {
                        articles: state.articles.map(a =>
                            a.id === articleId ? { ...a, isFavorite: !a.isFavorite } : a,
                        ),
                        currentArticle: state.currentArticle?.id === articleId
                            ? { ...state.currentArticle, isFavorite: !state.currentArticle.isFavorite }
                            : state.currentArticle,
                    };
                });
                if (isTauri()) {
                    void persistRss("toggle favorite", ({ sqliteMarkArticleFavorite }) => sqliteMarkArticleFavorite(articleId, nextFav));
                }
                scheduleMutationSync();
            },

            toggleArticleSaved: (articleId: string) => {
                let nextSaved = false;
                set(state => {
                    const article = getRssArticleById(state.articles, articleId);
                    nextSaved = article ? !article.isSaved : false;
                    return {
                        articles: state.articles.map(a =>
                            a.id === articleId ? { ...a, isSaved: !a.isSaved } : a,
                        ),
                        currentArticle: state.currentArticle?.id === articleId
                            ? { ...state.currentArticle, isSaved: !state.currentArticle.isSaved }
                            : state.currentArticle,
                    };
                });
                if (isTauri()) {
                    void persistRss("toggle saved", ({ sqliteMarkArticleSaved, sqliteSaveRssArticle }) => {
                        const writes: Promise<unknown>[] = [sqliteMarkArticleSaved(articleId, nextSaved)];
                        if (nextSaved) {
                            const article = getRssArticleById(get().articles, articleId) || get().currentArticle;
                            if (article && (article.content || article.fullContent)) {
                                writes.push(sqliteSaveRssArticle(
                                    { ...rssArticleRow(article), isSaved: true },
                                    article.content,
                                    article.fullContent,
                                ));
                            }
                        }
                        return writes;
                    });
                }
                scheduleMutationSync();
            },

            markArticleSaved: (articleId: string, isSaved: boolean) => {
                set(state => ({
                    articles: state.articles.map(a =>
                        a.id === articleId ? { ...a, isSaved } : a,
                    ),
                    currentArticle: state.currentArticle?.id === articleId
                        ? { ...state.currentArticle, isSaved }
                        : state.currentArticle,
                }));
                if (isTauri()) {
                    void persistRss("mark saved", ({ sqliteMarkArticleSaved }) => sqliteMarkArticleSaved(articleId, isSaved));
                }
                scheduleMutationSync();
            },

            cleanupOldArticles: async () => {
                if (!isTauri()) return 0;
                try {
                    const { sqliteCleanupOldRssArticles, sqliteGetRssArticles } = await import("../lib/sqlite-storage");
                    const settings = useSettingsStore.getState().settings;
                    const cleanedCount = await sqliteCleanupOldRssArticles(
                        settings.rssRetentionDays,
                        settings.rssKeepUnread,
                    );
                    if (cleanedCount > 0) {
                        const dbArticles = await sqliteGetRssArticles(undefined, 1000, 0);
                        const articleMap = new Map(dbArticles.map(a => [a.id, a]));
                        set(state => ({
                            articles: state.articles.filter(a => articleMap.has(a.id)),
                        }));
                    }
                    return cleanedCount;
                } catch (err) {
                    console.error("[RssStore] Article retention cleanup failed:", err);
                    return 0;
                }
            },

            getArticlesForFeed: (feedId: string) => {
                return getSortedRssArticlesForFeed(get().articles, feedId);
            },

            getAllArticles: () => {
                return getSortedRssArticleLookup(get().articles).allSorted;
            },

            getArticle: (articleId: string) => {
                return getRssArticleById(get().articles, articleId);
            },

            loadArticle: async (articleId: string) => {
                const existing = getRssArticleById(get().articles, articleId);
                if (existing) return existing;

                if (isTauri()) {
                    try {
                        const { sqliteGetRssArticle, sqliteGetRssArticleContent } = await import("../lib/sqlite-storage");
                        const row = await sqliteGetRssArticle(articleId);
                        if (row) {
                            const contentRow = await sqliteGetRssArticleContent(articleId);
                            const article: RssArticle = {
                                id: row.id,
                                feedId: row.feedId,
                                title: row.title,
                                author: row.author,
                                url: row.url,
                                summary: row.summary,
                                contentSource: row.contentSource as 'feed' | 'extracted' | undefined,
                                imageUrl: row.imageUrl,
                                publishedAt: row.publishedAt ? new Date(row.publishedAt) : undefined,
                                fetchedAt: row.fetchedAt ? new Date(row.fetchedAt) : new Date(),
                                isRead: row.isRead,
                                isFavorite: row.isFavorite,
                                isSaved: row.isSaved,
                                progress: row.progress,
                                content: contentRow?.content || row.summary || "",
                                fullContent: contentRow?.fullContent,
                            };
                            set((state) => ({
                                articles: state.articles.some((a) => a.id === article.id)
                                    ? state.articles
                                    : [article, ...state.articles],
                            }));
                            return article;
                        }
                    } catch (err) {
                        console.error("[RssStore] Failed to load article from SQLite:", err);
                    }
                }
                return undefined;
            },

            openArticleInReader: (article: RssArticle) => {
                let fresh = getRssArticleById(get().articles, article.id) || article;
                if (isTauri()) {
                    void persistRss("open article", ({ sqliteGetRssArticleContent, sqliteSaveRssArticle }) =>
                        sqliteGetRssArticleContent(fresh.id).then((cached) => {
                            if (cached && (cached.content || cached.fullContent)) {
                                set(state => ({
                                    articles: state.articles.map(a =>
                                        a.id === fresh.id
                                            ? { ...a, content: cached.content || a.content, fullContent: cached.fullContent || a.fullContent }
                                            : a
                                    ),
                                    currentArticle: state.currentArticle?.id === fresh.id
                                        ? { ...state.currentArticle, content: cached.content || state.currentArticle.content, fullContent: cached.fullContent || state.currentArticle.fullContent }
                                        : state.currentArticle,
                                }));
                            } else if (fresh.content || fresh.fullContent) {
                                // Save opened article content cleanly into SQLite
                                return sqliteSaveRssArticle(rssArticleRow(fresh), fresh.content, fresh.fullContent);
                            }
                            return undefined;
                        }));
                }
                set({ currentArticle: fresh });
                useUIStore.getState().setRoute('reader');
            },

            closeArticleViewer: () => {
                set({
                    currentArticle: null,
                });

                const ui = useUIStore.getState();
                if (ui.currentRoute === 'reader') {
                    ui.setRoute('feeds');
                }
            },

            setCurrentArticle: (article: RssArticle | null) => {
                set({ currentArticle: article });
            },

            updateArticleContent: (articleId: string, fullContent: string) => {
                set(state => ({
                    articles: state.articles.map(a =>
                        a.id === articleId
                            ? { ...a, fullContent, contentSource: 'extracted' }
                            : a
                    ),
                    currentArticle: state.currentArticle?.id === articleId
                        ? { ...state.currentArticle, fullContent, contentSource: 'extracted' }
                        : state.currentArticle,
                }));
                if (isTauri()) {
                    void persistRss("save extracted content", ({ sqliteSaveRssArticle }) => {
                        const a = getRssArticleById(get().articles, articleId);
                        if (!a) return undefined;
                        return sqliteSaveRssArticle(
                            { ...rssArticleRow(a), contentSource: 'extracted' },
                            a.content,
                            fullContent,
                        );
                    });
                }
                scheduleMutationSync();
            },

            updateArticleProgress: (articleId: string, progress: number) => {
                const safeProgress = Math.max(0, Math.min(1, progress));
                const isCompleted = safeProgress >= 0.95;
                set(state => ({
                    articles: state.articles.map(a =>
                        a.id === articleId
                            ? {
                                ...a,
                                progress: safeProgress,
                                isRead: isCompleted ? true : a.isRead,
                            }
                            : a
                    ),
                    currentArticle: state.currentArticle?.id === articleId
                        ? {
                            ...state.currentArticle,
                            progress: safeProgress,
                            isRead: isCompleted ? true : state.currentArticle.isRead,
                        }
                        : state.currentArticle,
                }));

                if (isTauri()) {
                    void persistRss("save progress", ({ sqliteMarkArticleRead, sqliteSaveRssArticle }) => {
                        const writes: Promise<unknown>[] = [];
                        if (isCompleted) {
                            writes.push(sqliteMarkArticleRead(articleId, true));
                        }
                        const a = getRssArticleById(get().articles, articleId) || get().currentArticle;
                        if (a) {
                            writes.push(sqliteSaveRssArticle(
                                {
                                    ...rssArticleRow(a),
                                    isRead: isCompleted ? true : a.isRead,
                                    progress: safeProgress,
                                },
                                a.content,
                                a.fullContent,
                            ));
                        }
                        return writes;
                    });
                }

                scheduleMutationSync();
            },

            fetchFullArticle: async (articleId: string) => {
                const state = get();
                const article = getRssArticleById(state.articles, articleId) || state.currentArticle;
                if (!article || !article.url) {
                    return null;
                }

                if (article.fullContent) {
                    return article.fullContent;
                }

                try {
                    const { ArticleExtractorService } = await import("../services/ArticleExtractorService");
                    const extracted = await ArticleExtractorService.extractFromUrl(article.url);
                    if (extracted && extracted.content) {
                        get().updateArticleContent(articleId, extracted.content);
                        return extracted.content;
                    }
                } catch (err) {
                    console.error("[RssStore] Failed to fetch full article:", err);
                }
                return null;
            },

            setError: (error?: string) => {
                set({ error });
            },
        }),
        {
            name: 'theorem-rss',
            version: 1,
            storage: deferredJsonStorage,
            onRehydrateStorage: () => () => {
                if (isTauri()) trackNativeLoad("feeds", loadRssFromSqlite());
            },
            partialize: memoizePartialize((state) => [state.feeds, state.articles], (state) => {
                const annotations = useLibraryStore.getState?.()?.annotations;
                const annotatedArticleIds = new Set<string>();
                if (annotations) {
                    for (const ann of annotations) {
                        if (ann.bookId.startsWith("rss:")) {
                            annotatedArticleIds.add(ann.bookId.slice(4));
                        } else {
                            annotatedArticleIds.add(ann.bookId);
                        }
                    }
                }

                if (isTauri()) {
                    // On Tauri, full content resides in SQLite (rss_articles + rss_article_content).
                    // We only serialize feeds and lightweight metadata so theorem-rss KV store is under 15KB.
                    const priorityArticles = state.articles.filter(
                        (a) => a.isFavorite || a.isSaved || annotatedArticleIds.has(a.id),
                    );
                    const recentArticles = state.articles.slice(0, 300);
                    const combined = Array.from(new Set([...priorityArticles, ...recentArticles]));
                    const metadataOnlyArticles = combined.map(article => ({
                        id: article.id,
                        feedId: article.feedId,
                        guid: article.guid,
                        title: article.title,
                        author: article.author,
                        url: article.url,
                        summary: article.summary,
                        imageUrl: article.imageUrl,
                        publishedAt: article.publishedAt,
                        fetchedAt: article.fetchedAt,
                        isRead: article.isRead,
                        isFavorite: article.isFavorite,
                        isSaved: article.isSaved,
                        progress: article.progress,
                        content: "",
                    }));

                    return {
                        feeds: state.feeds,
                        articles: metadataOnlyArticles,
                    };
                }

                const filteredArticles = selectPersistedRssArticles(state.articles, Date.now(), annotatedArticleIds);

                // Decouple full HTML to keep theorem-rss KV store under 50KB instead of 25MB+
                const truncatedArticles = filteredArticles.map(article => ({
                    ...article,
                    fullContent: undefined,
                    content: article.summary
                        ? (article.content.length > 500 ? article.content.slice(0, 500) + '...' : article.content)
                        : (article.content.length > 1000 ? article.content.slice(0, 1000) + '...' : article.content),
                }));

                return {
                    feeds: withPersistedUnreadCounts(state.feeds, filteredArticles),
                    articles: truncatedArticles,
                };
            }),
        },
    ),
);
