import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    ARCHIVE_FEED_ID,
    deriveArticleId,
    deriveFeedId,
    normalizeFeedUrl,
} from "../src/core/lib/rss-identity";
import { resolveAnnotationSource } from "../src/core/lib/annotation-source";
import { mergeRssArticles, mergeRssFeeds } from "../src/core/lib/sync-import";
import type { Annotation, DeletionTombstone, RssArticle, RssFeed } from "../src/core/types";

const mockFetchAndParseFeed = vi.fn();

vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => false,
}));

vi.mock("../src/core/lib/sync-orchestrator", () => ({
    scheduleMutationSync: vi.fn(),
}));

vi.mock("../src/core/services/RssService", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/core/services/RssService")>();
    return {
        ...actual,
        fetchAndParseFeed: (...args: unknown[]) => mockFetchAndParseFeed(...args),
    };
});

describe("RSS deterministic identity & highlight survival", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("normalizes tracking params, trailing slashes, and ports consistently while preserving non-URL GUIDs", async () => {
        expect(
            normalizeFeedUrl("HTTPS://Example.COM:443//blog/feed/?utm_source=x&b=2&a=1#top"),
        ).toBe("https://example.com/blog/feed?a=1&b=2");

        const feedIdA = await deriveFeedId("https://example.com/rss/");
        const feedIdB = await deriveFeedId("HTTPS://EXAMPLE.COM/rss");
        expect(feedIdA).toBe(feedIdB);
        expect(feedIdA).toMatch(/^[0-9a-f]{32}$/);

        const artA = await deriveArticleId(feedIdA, {
            guid: "urn:uuid:Article-ABC",
            url: "https://example.com/p/1?utm_medium=rss",
        });
        const artB = await deriveArticleId(feedIdB, {
            guid: "urn:uuid:Article-ABC",
            url: "https://example.com/p/1",
        });
        const artLowerGuid = await deriveArticleId(feedIdB, {
            guid: "urn:uuid:article-abc",
            url: "https://example.com/p/1",
        });
        expect(artA).toBe(artB);
        expect(artA).not.toBe(artLowerGuid);
    });

    it("preserves annotated, saved, and favorited articles across removeFeed -> re-addFeed and clears stale feed tombstones", async () => {
        const { useRssStore } = await import("../src/core/store/rssStore");
        const { useLibraryStore } = await import("../src/core/store/libraryStore");

        useRssStore.setState({ feeds: [], articles: [], currentArticle: null, error: undefined });
        useLibraryStore.setState({ annotations: [], deletionTombstones: [] });

        const feedUrl = "https://blog.example.com/feed.xml";
        mockFetchAndParseFeed.mockResolvedValue({
            resolvedUrl: feedUrl,
            feed: { title: "Example Blog", siteUrl: "https://blog.example.com" },
            articles: [
                {
                    guid: "post-1",
                    title: "Post With Highlight",
                    url: "https://blog.example.com/posts/1",
                    content: "<p>Body 1</p>",
                    publishedAt: new Date("2026-01-01T00:00:00Z"),
                },
                {
                    guid: "post-2",
                    title: "Ephemeral Post",
                    url: "https://blog.example.com/posts/2",
                    content: "<p>Body 2</p>",
                    publishedAt: new Date("2026-01-02T00:00:00Z"),
                },
            ],
        });

        const addedFeed = await useRssStore.getState().addFeed(feedUrl);
        expect(addedFeed).not.toBeNull();
        const post1 = useRssStore.getState().articles.find((a) => a.title === "Post With Highlight")!;
        expect(post1).toBeDefined();

        useRssStore.setState({
            articles: useRssStore.getState().articles.map((a) =>
                a.id === post1.id
                    ? { ...a, isRead: true, isFavorite: true, progress: 0.75, fullContent: "<p>Extracted 1</p>" }
                    : a,
            ),
        });

        const highlight: Annotation = {
            id: "hl-1",
            bookId: `rss:${post1.id}`,
            referenceId: `rss:${post1.id}`,
            type: "highlight",
            location: "epubcfi(/6/2!/4/2)",
            selectedText: "important insight",
            color: "yellow",
            createdAt: new Date("2026-01-03T00:00:00Z"),
            sourceUrl: post1.url,
            sourceTitle: post1.title,
        };
        useLibraryStore.getState().addAnnotation(highlight);

        useRssStore.getState().removeFeed(addedFeed!.id);

        // Unannotated plain post-2 disappears; highlighted post-1 moves into ARCHIVE_FEED_ID.
        expect(useRssStore.getState().feeds).toHaveLength(0);
        const remaining = useRssStore.getState().articles;
        expect(remaining).toHaveLength(1);
        expect(remaining[0].id).toBe(post1.id);
        expect(remaining[0].feedId).toBe(ARCHIVE_FEED_ID);

        const feedTombstone = useLibraryStore
            .getState()
            .deletionTombstones.find((t) => t.entityId === addedFeed!.id);
        expect(feedTombstone).toBeDefined();

        // Re-adding the same feed reclaims post-1, clears the stale tombstone, preserves state, and keeps highlight linked.
        const readdedFeed = await useRssStore.getState().addFeed(feedUrl);
        expect(readdedFeed).not.toBeNull();
        expect(readdedFeed!.id).toBe(addedFeed!.id);
        expect(readdedFeed!.unreadCount).toBe(1); // Only post-2 is unread; post-1 kept isRead: true

        const restoredPost1 = useRssStore.getState().articles.find((a) => a.id === post1.id);
        expect(restoredPost1?.feedId).toBe(addedFeed!.id);
        expect(restoredPost1?.isRead).toBe(true);
        expect(restoredPost1?.isFavorite).toBe(true);
        expect(restoredPost1?.progress).toBe(0.75);
        expect(restoredPost1?.fullContent).toBe("<p>Extracted 1</p>");

        expect(
            useLibraryStore.getState().deletionTombstones.some((t) => t.entityId === addedFeed!.id),
        ).toBe(false);

        const resolved = resolveAnnotationSource(
            highlight.bookId,
            () => undefined,
            useRssStore.getState().articles,
            useRssStore.getState().feeds,
        );
        expect(resolved?.title).toBe("Post With Highlight");
        expect(resolved?.source).toBe("Example Blog");
    });

    it("relinks legacy random-UUID annotations via article URL when re-adding a feed", async () => {
        const { useRssStore } = await import("../src/core/store/rssStore");
        const { useLibraryStore } = await import("../src/core/store/libraryStore");

        useRssStore.setState({ feeds: [], articles: [], currentArticle: null, error: undefined });
        useLibraryStore.setState({
            annotations: [
                {
                    id: "hl-legacy",
                    bookId: "rss:legacy-uuid-999",
                    referenceId: "rss:legacy-uuid-999",
                    type: "highlight",
                    location: "loc-1",
                    selectedText: "legacy note",
                    createdAt: new Date("2025-12-01T00:00:00Z"),
                    sourceUrl: "https://legacy.example/post?utm_source=feed",
                    sourceTitle: "Legacy Title",
                },
            ],
            deletionTombstones: [],
        });

        mockFetchAndParseFeed.mockResolvedValue({
            resolvedUrl: "https://legacy.example/rss.xml",
            feed: { title: "Legacy Feed" },
            articles: [
                {
                    guid: "legacy-guid-1",
                    title: "Legacy Title",
                    url: "https://legacy.example/post",
                    content: "<p>Content</p>",
                },
            ],
        });

        const feed = await useRssStore.getState().addFeed("https://legacy.example/rss.xml");
        expect(feed).not.toBeNull();
        const art = useRssStore.getState().articles[0];
        const updatedAnn = useLibraryStore.getState().annotations[0];
        expect(updatedAnn.bookId).toBe(`rss:${art.id}`);
        expect(updatedAnn.referenceId).toBe(`rss:${art.id}`);
    });

    it("sync merge revives a feed re-added after deletion and coalesces legacy vs deterministic article IDs", () => {
        const deletedAt = "2026-06-01T00:00:00.000Z";
        const tombstones: DeletionTombstone[] = [
            { entityId: "feed-det-1", entityType: "feed", deletedAt },
        ];
        const revivedFeed: RssFeed = {
            id: "feed-det-1",
            title: "Re-added Feed",
            url: "https://news.example/rss",
            addedAt: new Date("2026-06-02T00:00:00.000Z"),
            unreadCount: 0,
        };
        const { feeds } = mergeRssFeeds([revivedFeed], [], tombstones);
        expect(feeds).toHaveLength(1);

        const localLegacy: RssArticle = {
            id: "legacy-art-uuid",
            feedId: "feed-det-1",
            title: "Same Story",
            url: "https://news.example/story?utm_source=app",
            content: "<p>Full</p>",
            fetchedAt: new Date("2026-06-02T00:00:00.000Z"),
            isRead: true,
            isFavorite: false,
            isSaved: false,
        };
        const incomingDet: RssArticle = {
            id: "det-art-hash",
            feedId: "feed-det-1",
            guid: "story-guid-1",
            title: "Same Story",
            url: "https://news.example/story",
            content: "<p>Short</p>",
            fetchedAt: new Date("2026-06-02T01:00:00.000Z"),
            isRead: false,
            isFavorite: true,
            isSaved: true,
        };
        const merged = mergeRssArticles([incomingDet], [localLegacy]);
        expect(merged).toHaveLength(1);
        expect(merged[0].isRead).toBe(true);
        expect(merged[0].isFavorite).toBe(true);
        expect(merged[0].isSaved).toBe(true);
        expect(merged[0].guid).toBe("story-guid-1");
    });
});
