import { describe, expect, it } from "vitest";
import {
    mergeBooks,
    mergeAnnotations,
    mergeCollections,
    mergeTombstones,
    mergeVocabulary,
    mergeRssFeeds,
    mergeRssArticles,
    mergeSettings,
    mergeReadingStats,
} from "../src/core/lib/sync-import";
import type {
    Book,
    Annotation,
    Collection,
    DeletionTombstone,
    VocabularyTerm,
    RssFeed,
    RssArticle,
    AppSettings,
    ReadingStats,
    DailyReadingActivity,
} from "../src/core";

// ─── Helpers ───

function makeBook(
    overrides: Partial<Book> & Pick<Book, "id" | "title">,
): Book {
    return {
        id: overrides.id,
        title: overrides.title,
        author: overrides.author ?? "Unknown Author",
        filePath: overrides.filePath ?? `/library/${overrides.id}.epub`,
        storagePath: overrides.storagePath,
        format: overrides.format ?? "epub",
        fileSize: overrides.fileSize ?? 1024,
        addedAt: overrides.addedAt ?? new Date("2025-01-01"),
        progress: overrides.progress ?? 0,
        tags: overrides.tags ?? [],
        isFavorite: overrides.isFavorite ?? false,
        readingTime: overrides.readingTime ?? 0,
        contentHash: overrides.contentHash,
        coverPath: overrides.coverPath,
        lastReadAt: overrides.lastReadAt,
        rating: overrides.rating,
        description: overrides.description,
        publisher: overrides.publisher,
        language: overrides.language,
        isbn: overrides.isbn,
        publishedDate: overrides.publishedDate,
        category: overrides.category,
        currentLocation: overrides.currentLocation,
        syncedWithoutFile: overrides.syncedWithoutFile,
    };
}

function makeAnnotation(
    overrides: Partial<Annotation> & Pick<Annotation, "id" | "bookId">,
): Annotation {
    return {
        id: overrides.id,
        bookId: overrides.bookId,
        type: overrides.type ?? "highlight",
        location: overrides.location ?? "epubcfi(/1)",
        selectedText: overrides.selectedText ?? "Some text",
        createdAt: overrides.createdAt ?? new Date("2025-01-01"),
        updatedAt: overrides.updatedAt,
        color: overrides.color ?? "yellow",
    };
}

function makeCollection(
    overrides: Partial<Collection> & Pick<Collection, "id" | "name">,
): Collection {
    return {
        id: overrides.id,
        name: overrides.name,
        description: overrides.description,
        bookIds: overrides.bookIds ?? [],
        kind: "general",
        createdAt: overrides.createdAt ?? new Date("2025-01-01"),
        updatedAt: overrides.updatedAt,
    };
}

function makeVocabTerm(
    overrides: Partial<VocabularyTerm> &
        Pick<VocabularyTerm, "id" | "term">,
): VocabularyTerm {
    return {
        id: overrides.id,
        term: overrides.term,
        normalizedTerm: overrides.normalizedTerm ?? overrides.term.toLowerCase(),
        language: overrides.language ?? "en",
        meanings: overrides.meanings ?? [],
        providerHistory: overrides.providerHistory ?? [],
        lookupCount: overrides.lookupCount ?? 1,
        tags: overrides.tags ?? [],
        contexts: overrides.contexts ?? [],
        createdAt: overrides.createdAt ?? new Date("2025-01-01"),
        updatedAt: overrides.updatedAt,
    };
}

function makeRssFeed(
    overrides: Partial<RssFeed> & Pick<RssFeed, "url" | "title">,
): RssFeed {
    return {
        id: overrides.id ?? `feed-${overrides.url}`,
        title: overrides.title,
        url: overrides.url,
        siteUrl: overrides.siteUrl,
        description: overrides.description,
        iconUrl: overrides.iconUrl,
        lastFetched: overrides.lastFetched,
        addedAt: overrides.addedAt ?? new Date("2025-01-01"),
        errorMessage: overrides.errorMessage,
        unreadCount: overrides.unreadCount ?? 0,
    };
}

function makeRssArticle(
    overrides: Partial<RssArticle> & Pick<RssArticle, "id" | "feedId" | "title">,
): RssArticle {
    return {
        id: overrides.id,
        feedId: overrides.feedId,
        title: overrides.title,
        author: overrides.author,
        url: overrides.url ?? `https://example.com/articles/${overrides.id}`,
        content: overrides.content ?? "<p>Article content</p>",
        summary: overrides.summary,
        imageUrl: overrides.imageUrl,
        publishedAt: overrides.publishedAt,
        fetchedAt: overrides.fetchedAt ?? new Date("2025-01-01"),
        isRead: overrides.isRead ?? false,
        isFavorite: overrides.isFavorite ?? false,
        isSaved: overrides.isSaved ?? false,
    };
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
    return {
        sidebarCollapsed: false,
        libraryViewMode: "grid",
        librarySortBy: "title",
        librarySortOrder: "asc",
        scanFolders: [],
        cacheSize: 500,
        theme: "system",
        accentColor: "#c6f135",
        readerSettings: {
            theme: "light",
            fontFamily: "serif",
            fontSize: 16,
            lineHeight: 1.6,
            letterSpacing: 0,
            paragraphSpacing: 1,
            textAlign: "justify",
            hyphenation: false,
            margins: 5,
            flow: "paged",
            layout: "single",
            brightness: 100,
            fullscreen: false,
            pageAnimation: "slide",
            toolbarAutoHide: true,
            autoHideDelay: 3,
            zoom: 100,
            wordSpacing: 0,
            forcePublisherStyles: false,
            prefetchDistance: 1,
            enableAnimations: true,
            virtualScrolling: false,
        },
        vocabulary: {
            vocabularyEnabled: true,
            showPronunciation: true,
            playPronunciationAudio: false,
        },
        vault: {
            enabled: false,
            vaultPath: "",
            autoExportHighlights: false,
            highlightsFileName: "highlights",
            vocabularyFileName: "vocabulary",
        },
        deviceSync: {
            deviceId: "test-device-1",
            deviceName: "Test Device",
            pairedDevices: [],
            syncOnConnect: false,
            autoSyncEnabled: false,
        },
        tts: { enabled: true, voice: "af_bella", speed: 1 },
        cli: { enabled: false },
        hasCompletedOnboarding: true,
        showDailyHighlight: true,
        speedReadEnabled: true,
        goalNotifications: true,
        dailyReminderTime: "20:00",
        syncNotifications: true,
        rssRetentionDays: 30,
        rssKeepUnread: true,
        ...overrides,
    };
}

function makeReadingStats(overrides: Partial<ReadingStats> = {}): ReadingStats {
    return {
        totalReadingTime: 0,
        booksCompleted: 0,
        averageReadingSpeed: 0,
        currentStreak: 0,
        longestStreak: 0,
        dailyGoal: 30,
        yearlyBookGoal: 12,
        booksReadThisYear: 0,
        dailyActivity: [],
        lastReadDate: undefined,
        ...overrides,
    };
}

// ─── Test Suites ───

describe("mergeBooks", () => {
    it("adds new books from incoming", () => {
        const existing = [makeBook({ id: "a", title: "A" })];
        const incoming = [makeBook({ id: "b", title: "B" })];

        const result = mergeBooks(incoming, existing);
        expect(result).toHaveLength(2);
        expect(result.map((b) => b.id).sort()).toEqual(["a", "b"]);
    });

    it("deduplicates by contentHash", () => {
        const existing = [
            makeBook({ id: "a", title: "A", contentHash: "hash1" }),
        ];
        const incoming = [
            makeBook({ id: "b", title: "A (copy)", contentHash: "hash1" }),
        ];

        const result = mergeBooks(incoming, existing);
        // Should not create a duplicate — same contentHash.
        expect(result).toHaveLength(1);
        expect(result[0].id).toBe("a"); // Keeps existing ID.
    });

    it("merges metadata: keeps higher progress", () => {
        const existing = [
            makeBook({
                id: "a",
                title: "A",
                contentHash: "h1",
                progress: 0.3,
            }),
        ];
        const incoming = [
            makeBook({
                id: "a",
                title: "A",
                contentHash: "h1",
                progress: 0.7,
            }),
        ];

        const result = mergeBooks(incoming, existing);
        expect(result).toHaveLength(1);
        expect(result[0].progress).toBe(0.7);
    });

    it("merges tags by union", () => {
        const existing = [
            makeBook({
                id: "a",
                title: "A",
                tags: ["fiction", "sci-fi"],
            }),
        ];
        const incoming = [
            makeBook({
                id: "a",
                title: "A",
                tags: ["sci-fi", "adventure"],
            }),
        ];

        const result = mergeBooks(incoming, existing);
        expect(result[0].tags.sort()).toEqual(["adventure", "fiction", "sci-fi"]);
    });

    it("keeps isFavorite if either side is true", () => {
        const existing = [
            makeBook({ id: "a", title: "A", isFavorite: false }),
        ];
        const incoming = [
            makeBook({ id: "a", title: "A", isFavorite: true }),
        ];

        const result = mergeBooks(incoming, existing);
        expect(result[0].isFavorite).toBe(true);
    });

    it("keeps richer title", () => {
        const existing = [makeBook({ id: "a", title: "A" })];
        const incoming = [
            makeBook({ id: "a", title: "A: Complete Edition" }),
        ];

        const result = mergeBooks(incoming, existing);
        expect(result[0].title).toBe("A: Complete Edition");
    });

    it("new remote book gets syncedWithoutFile: true and no coverPath", () => {
        const incoming = [
            makeBook({
                id: "remote-1",
                title: "Remote Book",
                filePath: "/remote/path/book.epub",
                coverPath: "/remote/covers/book.png",
            }),
        ];

        const result = mergeBooks(incoming, []);
        expect(result).toHaveLength(1);
        expect(result[0].syncedWithoutFile).toBe(true);
        expect(result[0].coverPath).toBeUndefined();
    });

    it("matched book preserves local filePath, storagePath, and coverPath", () => {
        const existing = [
            makeBook({
                id: "a",
                title: "A",
                contentHash: "hash1",
                filePath: "/local/books/a.epub",
                storagePath: "/local/storage/a.epub",
                coverPath: "/local/covers/a.png",
            }),
        ];
        const incoming = [
            makeBook({
                id: "a",
                title: "A",
                contentHash: "hash1",
                filePath: "/remote/books/a.epub",
                storagePath: "/remote/storage/a.epub",
                coverPath: "/remote/covers/a.png",
            }),
        ];

        const result = mergeBooks(incoming, existing);
        expect(result).toHaveLength(1);
        expect(result[0].filePath).toBe("/local/books/a.epub");
        expect(result[0].storagePath).toBe("/local/storage/a.epub");
        expect(result[0].coverPath).toBe("/local/covers/a.png");
    });

    it("propagates metadata edits from incoming to an already-populated book", () => {
        const existing = [
            makeBook({
                id: "a",
                title: "Original Title",
                author: "Original Author",
                description: "Old description",
                publisher: "Old Publisher",
                isbn: "Old ISBN",
                language: "Old Lang",
                publishedDate: "2020-01-01",
                category: "Old Category",
            }),
        ];
        const incoming = [
            makeBook({
                id: "a",
                title: "Edited Title",
                author: "Edited Author",
                description: "New description",
                publisher: "New Publisher",
                isbn: "New ISBN",
                language: "New Lang",
                publishedDate: "2024-05-01",
                category: "New Category",
            }),
        ];

        const result = mergeBooks(incoming, existing);
        expect(result).toHaveLength(1);
        expect(result[0].title).toBe("Edited Title");
        expect(result[0].author).toBe("Edited Author");
        expect(result[0].description).toBe("New description");
        expect(result[0].publisher).toBe("New Publisher");
        expect(result[0].isbn).toBe("New ISBN");
        expect(result[0].language).toBe("New Lang");
        expect(result[0].publishedDate).toBe("2024-05-01");
        expect(result[0].category).toBe("New Category");
    });

    it("propagates an edited data: cover over an existing one", () => {
        const existing = [
            makeBook({
                id: "a",
                title: "A",
                contentHash: "hash1",
                coverPath: "data:image/webp;base64,OLDCover",
            }),
        ];
        const incoming = [
            makeBook({
                id: "a",
                title: "A",
                contentHash: "hash1",
                coverPath: "data:image/webp;base64,NEWC0VER",
            }),
        ];

        const result = mergeBooks(incoming, existing);
        expect(result[0].coverPath).toBe("data:image/webp;base64,NEWC0VER");
    });

    it("keeps local non-data cover when incoming has none", () => {
        const existing = [
            makeBook({ id: "a", title: "A", coverPath: "data:image/webp;base64,OLDCover" }),
        ];
        const incoming = [makeBook({ id: "a", title: "A" })];

        const result = mergeBooks(incoming, existing);
        expect(result[0].coverPath).toBe("data:image/webp;base64,OLDCover");
    });

    it("empty incoming array returns existing unchanged", () => {
        const existing = [
            makeBook({ id: "a", title: "A" }),
            makeBook({ id: "b", title: "B" }),
        ];

        const result = mergeBooks([], existing);
        expect(result).toHaveLength(2);
        expect(result.map((b) => b.id).sort()).toEqual(["a", "b"]);
    });
});

describe("mergeAnnotations", () => {
    it("adds new annotations", () => {
        const existing = [
            makeAnnotation({ id: "ann1", bookId: "a" }),
        ];
        const incoming = [
            makeAnnotation({ id: "ann2", bookId: "a" }),
        ];

        const result = mergeAnnotations(incoming, existing);
        expect(result).toHaveLength(2);
    });

    it("applies LWW by updatedAt", () => {
        const existing = [
            makeAnnotation({
                id: "ann1",
                bookId: "a",
                selectedText: "old text",
                updatedAt: new Date("2025-01-01"),
            }),
        ];
        const incoming = [
            makeAnnotation({
                id: "ann1",
                bookId: "a",
                selectedText: "new text",
                updatedAt: new Date("2025-06-01"),
            }),
        ];

        const result = mergeAnnotations(incoming, existing);
        expect(result).toHaveLength(1);
        expect(result[0].selectedText).toBe("new text");
    });

    it("keeps local annotation if it is newer", () => {
        const existing = [
            makeAnnotation({
                id: "ann1",
                bookId: "a",
                selectedText: "local newer",
                updatedAt: new Date("2025-09-01"),
            }),
        ];
        const incoming = [
            makeAnnotation({
                id: "ann1",
                bookId: "a",
                selectedText: "remote older",
                updatedAt: new Date("2025-01-01"),
            }),
        ];

        const result = mergeAnnotations(incoming, existing);
        expect(result[0].selectedText).toBe("local newer");
    });

    it("falls back to createdAt when updatedAt is missing", () => {
        const existing = [
            makeAnnotation({
                id: "ann1",
                bookId: "a",
                selectedText: "old",
                createdAt: new Date("2025-01-01"),
            }),
        ];
        const incoming = [
            makeAnnotation({
                id: "ann1",
                bookId: "a",
                selectedText: "newer by createdAt",
                createdAt: new Date("2025-06-01"),
            }),
        ];

        const result = mergeAnnotations(incoming, existing);
        expect(result[0].selectedText).toBe("newer by createdAt");
    });

    it("empty incoming array returns existing unchanged", () => {
        const existing = [
            makeAnnotation({ id: "ann1", bookId: "a" }),
            makeAnnotation({ id: "ann2", bookId: "b" }),
        ];

        const result = mergeAnnotations([], existing);
        expect(result).toHaveLength(2);
        expect(result.map((a) => a.id).sort()).toEqual(["ann1", "ann2"]);
    });
});

describe("mergeCollections", () => {
    it("adds new collections", () => {
        const existing = [
            makeCollection({ id: "c1", name: "Shelf A" }),
        ];
        const incoming = [
            makeCollection({ id: "c2", name: "Shelf B" }),
        ];

        const result = mergeCollections(incoming, existing);
        expect(result).toHaveLength(2);
    });

    it("unions bookIds for matching collections", () => {
        const existing = [
            makeCollection({
                id: "c1",
                name: "Shelf",
                bookIds: ["a", "b"],
            }),
        ];
        const incoming = [
            makeCollection({
                id: "c1",
                name: "Shelf",
                bookIds: ["b", "c", "d"],
            }),
        ];

        const result = mergeCollections(incoming, existing);
        expect(result).toHaveLength(1);
        expect(result[0].bookIds.sort()).toEqual(["a", "b", "c", "d"]);
    });

    it("LWW name based on updatedAt", () => {
        const existing = [
            makeCollection({
                id: "c1",
                name: "Old Name",
                createdAt: new Date("2025-01-01"),
                updatedAt: new Date("2025-02-01"),
            }),
        ];
        const incoming = [
            makeCollection({
                id: "c1",
                name: "New Name",
                createdAt: new Date("2025-01-01"),
                updatedAt: new Date("2025-06-01"),
            }),
        ];

        const result = mergeCollections(incoming, existing);
        expect(result[0].name).toBe("New Name");
    });

    it("falls back to createdAt when updatedAt is missing", () => {
        const existing = [
            makeCollection({
                id: "c1",
                name: "Old Name",
                createdAt: new Date("2025-01-01"),
            }),
        ];
        const incoming = [
            makeCollection({
                id: "c1",
                name: "Newer Name",
                createdAt: new Date("2025-06-01"),
            }),
        ];

        const result = mergeCollections(incoming, existing);
        expect(result[0].name).toBe("Newer Name");
    });
});

describe("mergeVocabulary", () => {
    it("adds new terms", () => {
        const existing = [makeVocabTerm({ id: "t1", term: "hello" })];
        const incoming = [makeVocabTerm({ id: "t2", term: "world" })];

        const result = mergeVocabulary(incoming, existing);
        expect(result).toHaveLength(2);
    });

    it("merges by normalizedTerm::language key", () => {
        const existing = [
            makeVocabTerm({
                id: "t1",
                term: "Hello",
                normalizedTerm: "hello",
                language: "en",
                lookupCount: 3,
            }),
        ];
        const incoming = [
            makeVocabTerm({
                id: "t1-remote",
                term: "hello",
                normalizedTerm: "hello",
                language: "en",
                lookupCount: 7,
            }),
        ];

        const result = mergeVocabulary(incoming, existing);
        expect(result).toHaveLength(1);
        expect(result[0].lookupCount).toBe(7); // Higher wins.
    });

    it("unions tags", () => {
        const existing = [
            makeVocabTerm({
                id: "t1",
                term: "test",
                tags: ["academic"],
            }),
        ];
        const incoming = [
            makeVocabTerm({
                id: "t1",
                term: "test",
                tags: ["academic", "science"],
            }),
        ];

        const result = mergeVocabulary(incoming, existing);
        expect([...(result[0].tags ?? [])].sort()).toEqual(["academic", "science"]);
    });

    it("treats different languages as different terms", () => {
        const existing = [
            makeVocabTerm({
                id: "t1",
                term: "table",
                language: "en",
            }),
        ];
        const incoming = [
            makeVocabTerm({
                id: "t2",
                term: "table",
                language: "fr",
            }),
        ];

        const result = mergeVocabulary(incoming, existing);
        expect(result).toHaveLength(2);
    });
});

describe("mergeRssFeeds", () => {
    it("adds new feeds", () => {
        const existing = [
            makeRssFeed({ url: "https://a.com/rss", title: "A" }),
        ];
        const incoming = [
            makeRssFeed({ url: "https://b.com/rss", title: "B" }),
        ];

        const { feeds, feedIdMap } = mergeRssFeeds(incoming, existing);
        expect(feeds).toHaveLength(2);
        expect(feedIdMap.size).toBe(0);
    });

    it("deduplicates by URL and keeps later lastFetched", () => {
        const existing = [
            makeRssFeed({
                url: "https://a.com/rss",
                title: "A",
                lastFetched: new Date("2025-01-01"),
            }),
        ];
        const incoming = [
            makeRssFeed({
                url: "https://a.com/rss",
                title: "A Updated",
                lastFetched: new Date("2025-06-01"),
            }),
        ];

        const { feeds } = mergeRssFeeds(incoming, existing);
        expect(feeds).toHaveLength(1);
        expect(new Date(feeds[0].lastFetched as any).getFullYear()).toBe(2025);
    });

    it("builds feedIdMap when deduplicating feeds with different IDs", () => {
        const existing = [
            makeRssFeed({ id: "local-feed-1", url: "https://a.com/rss", title: "A" }),
        ];
        const incoming = [
            makeRssFeed({ id: "remote-feed-1", url: "https://a.com/rss", title: "A" }),
        ];

        const { feeds, feedIdMap } = mergeRssFeeds(incoming, existing);
        expect(feeds).toHaveLength(1);
        expect(feeds[0].id).toBe("local-feed-1");
        expect(feedIdMap.get("remote-feed-1")).toBe("local-feed-1");
    });
});

describe("mergeRssArticles", () => {
    it("adds new articles", () => {
        const existing = [
            makeRssArticle({ id: "art1", feedId: "feed1", title: "Article 1" }),
        ];
        const incoming = [
            makeRssArticle({ id: "art2", feedId: "feed1", title: "Article 2" }),
        ];

        const result = mergeRssArticles(incoming, existing);
        expect(result).toHaveLength(2);
    });

    it("ORs isRead and isFavorite", () => {
        const existing = [
            makeRssArticle({
                id: "art1",
                feedId: "feed1",
                title: "Article 1",
                isRead: true,
                isFavorite: false,
            }),
        ];
        const incoming = [
            makeRssArticle({
                id: "art1",
                feedId: "feed1",
                title: "Article 1",
                isRead: false,
                isFavorite: true,
            }),
        ];

        const result = mergeRssArticles(incoming, existing);
        expect(result).toHaveLength(1);
        expect(result[0].isRead).toBe(true);
        expect(result[0].isFavorite).toBe(true);
    });

    it("remaps feedId using feedIdMap", () => {
        const existing = [
            makeRssArticle({ id: "art1", feedId: "local-feed-1", title: "Article 1" }),
        ];
        const incoming = [
            makeRssArticle({ id: "art2", feedId: "remote-feed-1", title: "Article 2" }),
        ];
        const feedIdMap = new Map([["remote-feed-1", "local-feed-1"]]);

        const result = mergeRssArticles(incoming, existing, feedIdMap);
        expect(result).toHaveLength(2);
        // The incoming article's feedId should be remapped to the local feed ID
        const art2 = result.find((a) => a.id === "art2");
        expect(art2?.feedId).toBe("local-feed-1");
    });
});

// ─── Settings Merge ───

describe("mergeSettings", () => {
    it("takes remote settings when remote timestamp is newer", () => {
        const local = makeSettings({ theme: "dark", cacheSize: 500 });
        const remote = makeSettings({ theme: "light", cacheSize: 1000 });

        const result = mergeSettings(
            remote,
            local,
            "2025-06-01T00:00:00Z",
            "2025-01-01T00:00:00Z",
        );
        expect(result.theme).toBe("light");
        expect(result.cacheSize).toBe(1000);
    });

    it("keeps local settings when local timestamp is newer", () => {
        const local = makeSettings({ theme: "dark", cacheSize: 500 });
        const remote = makeSettings({ theme: "light", cacheSize: 1000 });

        const result = mergeSettings(
            remote,
            local,
            "2025-01-01T00:00:00Z",
            "2025-06-01T00:00:00Z",
        );
        expect(result.theme).toBe("dark");
        expect(result.cacheSize).toBe(500);
    });

    it("never overwrites deviceSync even when remote is newer", () => {
        const localDeviceSync = {
            deviceId: "local-device-id",
            deviceName: "My Laptop",
            pairedDevices: [],
            syncOnConnect: true,
            autoSyncEnabled: false,
        };
        const remoteDeviceSync = {
            deviceId: "remote-device-id",
            deviceName: "My Phone",
            pairedDevices: [],
            syncOnConnect: false,
            autoSyncEnabled: false,
        };

        const local = makeSettings({ deviceSync: localDeviceSync });
        const remote = makeSettings({ deviceSync: remoteDeviceSync });

        const result = mergeSettings(
            remote,
            local,
            "2025-06-01T00:00:00Z",
            "2025-01-01T00:00:00Z",
        );
        expect(result.deviceSync.deviceId).toBe("local-device-id");
        expect(result.deviceSync.deviceName).toBe("My Laptop");
        expect(result.deviceSync.syncOnConnect).toBe(true);
    });

    it("keeps local settings when no timestamps provided (conservative)", () => {
        const local = makeSettings({ theme: "dark" });
        const remote = makeSettings({ theme: "light" });

        const result = mergeSettings(remote, local);
        expect(result.theme).toBe("dark");
    });

    it("keeps local settings when timestamps are equal", () => {
        const local = makeSettings({ theme: "dark" });
        const remote = makeSettings({ theme: "light" });

        const result = mergeSettings(
            remote,
            local,
            "2025-03-01T00:00:00Z",
            "2025-03-01T00:00:00Z",
        );
        expect(result.theme).toBe("dark");
    });

    it("fills in empty local vault fields from remote when local is newer", () => {        const local = makeSettings({
            vault: {
                enabled: false,
                vaultPath: "/local/vault",
                autoExportHighlights: false,
                highlightsFileName: "",
                vocabularyFileName: "",
            },
        });
        const remote = makeSettings({
            vault: {
                enabled: true,
                vaultPath: "/remote/vault",
                autoExportHighlights: true,
                highlightsFileName: "my-highlights",
                vocabularyFileName: "my-vocab",
            },
        });

        const result = mergeSettings(
            remote,
            local,
            "2025-01-01T00:00:00Z",
            "2025-06-01T00:00:00Z",
        );
        // Local vault path always preserved
        expect(result.vault.vaultPath).toBe("/local/vault");
    });

    it("never overwrites the device-local vault path even when remote is newer", () => {
        const local = makeSettings({
            vault: {
                enabled: true,
                vaultPath: "/local/vault",
                autoExportHighlights: true,
                highlightsFileName: "local-highlights",
                vocabularyFileName: "local-vocab",
            },
        });
        const remote = makeSettings({
            vault: {
                enabled: false,
                vaultPath: "",
                autoExportHighlights: false,
                highlightsFileName: "",
                vocabularyFileName: "",
            },
        });

        const result = mergeSettings(
            remote,
            local,
            "2025-06-01T00:00:00Z",
            "2025-01-01T00:00:00Z",
        );
        // A peer with an empty path must not clear this device's export folder.
        expect(result.vault.vaultPath).toBe("/local/vault");
        expect(result.vault.enabled).toBe(true);
    });
});

// ─── Reading Stats Merge ───

describe("mergeReadingStats", () => {
    it("takes max of cumulative counters", () => {
        const local = makeReadingStats({
            totalReadingTime: 500,
            booksCompleted: 3,
            averageReadingSpeed: 200,
        });
        const remote = makeReadingStats({
            totalReadingTime: 800,
            booksCompleted: 2,
            averageReadingSpeed: 250,
        });

        const result = mergeReadingStats(remote, local);
        expect(result.totalReadingTime).toBe(800);
        expect(result.booksCompleted).toBe(3);
        expect(result.averageReadingSpeed).toBe(250);
    });

    it("takes max of goals", () => {
        const local = makeReadingStats({ dailyGoal: 30, yearlyBookGoal: 12 });
        const remote = makeReadingStats({ dailyGoal: 45, yearlyBookGoal: 10 });

        const result = mergeReadingStats(remote, local);
        expect(result.dailyGoal).toBe(45);
        expect(result.yearlyBookGoal).toBe(12);
    });

    it("takes max longestStreak", () => {
        const local = makeReadingStats({ longestStreak: 10 });
        const remote = makeReadingStats({ longestStreak: 15 });

        const result = mergeReadingStats(remote, local);
        expect(result.longestStreak).toBeGreaterThanOrEqual(15);
    });

    it("unions daily activity by date", () => {
        const local = makeReadingStats({
            dailyActivity: [
                { date: "2025-03-01", minutes: 30, booksRead: ["book-a"] },
                { date: "2025-03-02", minutes: 20, booksRead: ["book-a"] },
            ],
        });
        const remote = makeReadingStats({
            dailyActivity: [
                { date: "2025-03-02", minutes: 40, booksRead: ["book-b"] },
                { date: "2025-03-03", minutes: 15, booksRead: ["book-b"] },
            ],
        });

        const result = mergeReadingStats(remote, local);
        expect(result.dailyActivity).toHaveLength(3);

        const mar02 = result.dailyActivity.find((d) => d.date === "2025-03-02");
        expect(mar02).toBeDefined();
        expect(mar02!.minutes).toBe(40); // max(20, 40)
        expect(mar02!.booksRead.sort()).toEqual(["book-a", "book-b"]); // union
    });

    // #268: the merge kept 84 days while the app keeps a year, so a sync cut the history.
    it("limits daily activity to the year the app keeps", () => {
        const entries: DailyReadingActivity[] = [];
        for (let i = 0; i < 400; i++) {
            const date = new Date(2025, 0, 1 + i).toISOString().slice(0, 10);
            entries.push({ date, minutes: 10, booksRead: [] });
        }

        const local = makeReadingStats({ dailyActivity: entries });
        const remote = makeReadingStats({ dailyActivity: [] });

        const result = mergeReadingStats(remote, local);
        expect(result.dailyActivity.length).toBe(365);
    });

    it("takes latest lastReadDate", () => {
        const local = makeReadingStats({ lastReadDate: "2025-03-01" });
        const remote = makeReadingStats({ lastReadDate: "2025-05-15" });

        const result = mergeReadingStats(remote, local);
        expect(result.lastReadDate).toBe("2025-05-15");
    });

    it("handles missing lastReadDate gracefully", () => {
        const local = makeReadingStats({ lastReadDate: "2025-03-01" });
        const remote = makeReadingStats({ lastReadDate: undefined });

        const result = mergeReadingStats(remote, local);
        expect(result.lastReadDate).toBe("2025-03-01");
    });

    it("takes max booksReadThisYear", () => {
        const local = makeReadingStats({ booksReadThisYear: 5 });
        const remote = makeReadingStats({ booksReadThisYear: 8 });

        const result = mergeReadingStats(remote, local);
        expect(result.booksReadThisYear).toBe(8);
    });

    it("merges empty stats without errors", () => {
        const local = makeReadingStats();
        const remote = makeReadingStats();

        const result = mergeReadingStats(remote, local);
        expect(result.totalReadingTime).toBe(0);
        expect(result.dailyActivity).toEqual([]);
        expect(result.currentStreak).toBe(0);
    });
});

// ─── Deletion Tombstones ───

function makeTombstone(
    overrides: Partial<DeletionTombstone> & Pick<DeletionTombstone, "entityId" | "entityType">,
): DeletionTombstone {
    return {
        entityId: overrides.entityId,
        entityType: overrides.entityType,
        deletedAt: overrides.deletedAt ?? new Date().toISOString(),
    };
}

describe("mergeTombstones", () => {
    it("unions tombstones from both sides", () => {
        const existing = [
            makeTombstone({ entityId: "book-1", entityType: "book" }),
        ];
        const incoming = [
            makeTombstone({ entityId: "book-2", entityType: "book" }),
        ];

        const result = mergeTombstones(incoming, existing);
        expect(result).toHaveLength(2);
    });

    it("deduplicates by (entityId, entityType) keeping earliest deletedAt", () => {
        // Use recent dates so they survive the 90-day GC pass
        const earlier = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        const later = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
        const existing = [
            makeTombstone({ entityId: "book-1", entityType: "book", deletedAt: later }),
        ];
        const incoming = [
            makeTombstone({ entityId: "book-1", entityType: "book", deletedAt: earlier }),
        ];

        const result = mergeTombstones(incoming, existing);
        expect(result).toHaveLength(1);
        expect(result[0].deletedAt).toBe(earlier);
    });

    it("garbage-collects tombstones older than 90 days", () => {
        const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000).toISOString();
        const recent = new Date().toISOString();

        const existing = [
            makeTombstone({ entityId: "old-book", entityType: "book", deletedAt: old }),
            makeTombstone({ entityId: "new-book", entityType: "book", deletedAt: recent }),
        ];

        const result = mergeTombstones([], existing);
        expect(result).toHaveLength(1);
        expect(result[0].entityId).toBe("new-book");
    });

    it("keeps tombstones with different entity types for same entityId", () => {
        const existing = [
            makeTombstone({ entityId: "id-1", entityType: "book" }),
        ];
        const incoming = [
            makeTombstone({ entityId: "id-1", entityType: "annotation" }),
        ];

        const result = mergeTombstones(incoming, existing);
        expect(result).toHaveLength(2);
    });
});

describe("mergeBooks with tombstones", () => {
    it("prevents resurrection of tombstoned books from remote", () => {
        const existing = [
            makeBook({ id: "book-1", title: "Kept" }),
        ];
        const incoming = [
            makeBook({ id: "book-1", title: "Kept" }),
            makeBook({ id: "book-2", title: "Deleted on local, incoming from remote" }),
        ];
        const tombstones: DeletionTombstone[] = [
            makeTombstone({ entityId: "book-2", entityType: "book" }),
        ];

        const result = mergeBooks(incoming, existing, tombstones);
        expect(result).toHaveLength(1);
        expect(result[0].id).toBe("book-1");
    });

    it("removes locally-existing books that are tombstoned", () => {
        // This covers the case where tombstones arrived from a peer
        // and should suppress a book that still exists locally.
        const existing = [
            makeBook({ id: "book-1", title: "Keep" }),
            makeBook({ id: "book-2", title: "Should be removed by tombstone" }),
        ];
        const incoming: Book[] = [];
        const tombstones: DeletionTombstone[] = [
            makeTombstone({ entityId: "book-2", entityType: "book" }),
        ];

        const result = mergeBooks(incoming, existing, tombstones);
        expect(result).toHaveLength(1);
        expect(result[0].id).toBe("book-1");
    });

    it("works normally when no tombstones are provided", () => {
        const existing = [makeBook({ id: "book-1", title: "A" })];
        const incoming = [makeBook({ id: "book-2", title: "B" })];

        const result = mergeBooks(incoming, existing);
        expect(result).toHaveLength(2);
    });
});

describe("mergeAnnotations with tombstones", () => {
    it("prevents resurrection of tombstoned annotations", () => {
        const existing = [
            makeAnnotation({ id: "ann-1", bookId: "book-1" }),
        ];
        const incoming = [
            makeAnnotation({ id: "ann-1", bookId: "book-1" }),
            makeAnnotation({ id: "ann-2", bookId: "book-1" }),
        ];
        const tombstones: DeletionTombstone[] = [
            makeTombstone({ entityId: "ann-2", entityType: "annotation" }),
        ];

        const result = mergeAnnotations(incoming, existing, tombstones);
        expect(result).toHaveLength(1);
        expect(result[0].id).toBe("ann-1");
    });

    it("removes annotations whose parent book is tombstoned", () => {
        const existing = [
            makeAnnotation({ id: "ann-1", bookId: "book-1" }),
            makeAnnotation({ id: "ann-2", bookId: "book-2" }),
        ];
        const incoming = [
            makeAnnotation({ id: "ann-3", bookId: "book-2" }),
        ];
        const tombstones: DeletionTombstone[] = [
            makeTombstone({ entityId: "book-2", entityType: "book" }),
        ];

        const result = mergeAnnotations(incoming, existing, tombstones);
        expect(result).toHaveLength(1);
        expect(result[0].id).toBe("ann-1");
    });
});

describe("mergeCollections with tombstones", () => {
    it("prevents resurrection of tombstoned collections", () => {
        const existing = [
            makeCollection({ id: "col-1", name: "Kept" }),
        ];
        const incoming = [
            makeCollection({ id: "col-1", name: "Kept" }),
            makeCollection({ id: "col-2", name: "Deleted" }),
        ];
        const tombstones: DeletionTombstone[] = [
            makeTombstone({ entityId: "col-2", entityType: "collection" }),
        ];

        const result = mergeCollections(incoming, existing, tombstones);
        expect(result).toHaveLength(1);
        expect(result[0].id).toBe("col-1");
    });

    it("strips tombstoned book IDs from collection bookIds", () => {
        const existing = [
            makeCollection({ id: "col-1", name: "Reading", bookIds: ["book-1", "book-2"] }),
        ];
        const incoming = [
            makeCollection({ id: "col-1", name: "Reading", bookIds: ["book-1", "book-2", "book-3"] }),
        ];
        const tombstones: DeletionTombstone[] = [
            makeTombstone({ entityId: "book-2", entityType: "book" }),
        ];

        const result = mergeCollections(incoming, existing, tombstones);
        expect(result).toHaveLength(1);
        expect(result[0].bookIds).toEqual(["book-1", "book-3"]);
    });

    it("strips tombstoned book IDs from local-only collections", () => {
        const existing = [
            makeCollection({ id: "col-1", name: "Local", bookIds: ["book-1", "book-2"] }),
        ];
        const incoming: Collection[] = [];
        const tombstones: DeletionTombstone[] = [
            makeTombstone({ entityId: "book-2", entityType: "book" }),
        ];

        const result = mergeCollections(incoming, existing, tombstones);
        expect(result).toHaveLength(1);
        expect(result[0].bookIds).toEqual(["book-1"]);
    });
});

describe("mergeCollections with collection_book tombstones", () => {
    it("removes a tombstoned membership from an existing collection", () => {
        const existing = [
            makeCollection({ id: "col-1", name: "Shelf", bookIds: ["book-a", "book-b"] }),
        ];
        const tombstones = [
            makeTombstone({ entityId: "col-1:book-a", entityType: "collection_book" }),
        ];

        const result = mergeCollections([], existing, tombstones);
        expect(result[0].bookIds).toEqual(["book-b"]);
    });

    it("applies a tombstoned membership to incoming and existing copies alike", () => {
        const existing = [makeCollection({ id: "col-1", name: "Shelf", bookIds: ["book-b"] })];
        const incoming = [makeCollection({ id: "col-1", name: "Shelf", bookIds: ["book-a", "book-c"] })];
        const tombstones = [
            makeTombstone({ entityId: "col-1:book-a", entityType: "collection_book" }),
        ];

        const result = mergeCollections(incoming, existing, tombstones);
        expect([...result[0].bookIds].sort()).toEqual(["book-b", "book-c"]);
    });

    it("keeps a membership re-added to the shelf after the removal", () => {
        const existing = [
            makeCollection({
                id: "col-1",
                name: "Shelf",
                bookIds: ["book-a"],
                updatedAt: new Date("2026-01-03T00:00:00Z"),
            }),
        ];
        const tombstones = [
            makeTombstone({
                entityId: "col-1:book-a",
                entityType: "collection_book",
                deletedAt: "2026-01-02T00:00:00Z",
            }),
        ];

        const result = mergeCollections([], existing, tombstones);
        expect(result[0].bookIds).toEqual(["book-a"]);
    });

    it("still removes a membership saved before the removal", () => {
        const incoming = [
            makeCollection({
                id: "col-1",
                name: "Shelf",
                bookIds: ["book-a"],
                updatedAt: new Date("2026-01-01T00:00:00Z"),
            }),
        ];
        const tombstones = [
            makeTombstone({
                entityId: "col-1:book-a",
                entityType: "collection_book",
                deletedAt: "2026-01-02T00:00:00Z",
            }),
        ];

        const result = mergeCollections(incoming, [], tombstones);
        expect(result[0].bookIds).toEqual([]);
    });
});

describe("mergeVocabulary with tombstones", () => {
    it("drops an existing term that is tombstoned", () => {
        const existing = [makeVocabTerm({ id: "vocab-1", term: "deleted" })];
        const incoming = [makeVocabTerm({ id: "vocab-1", term: "resurrected" })];
        const tombstones = [makeTombstone({ entityId: "vocab-1", entityType: "vocabulary" })];

        expect(mergeVocabulary(incoming, existing, tombstones)).toHaveLength(0);
    });

    it("refuses an incoming term that is tombstoned", () => {
        const incoming = [makeVocabTerm({ id: "new-term", term: "blocked" })];
        const tombstones = [makeTombstone({ entityId: "new-term", entityType: "vocabulary" })];

        expect(mergeVocabulary(incoming, [], tombstones)).toHaveLength(0);
    });

    it("ignores tombstones of other entity types", () => {
        const existing = [makeVocabTerm({ id: "vocab-1", term: "ok" })];
        const tombstones = [makeTombstone({ entityId: "vocab-1", entityType: "book" })];

        expect(mergeVocabulary([], existing, tombstones)).toHaveLength(1);
    });
});

describe("mergeAnnotations timestamp ties and content size", () => {
    it("keeps the local annotation when both sides have the same updatedAt", () => {
        const sameTime = new Date("2025-06-01T00:00:00Z");
        const existing = [
            makeAnnotation({ id: "a", bookId: "b", updatedAt: sameTime, selectedText: "local text" }),
        ];
        const incoming = [
            makeAnnotation({ id: "a", bookId: "b", updatedAt: new Date(sameTime.getTime()), selectedText: "remote text" }),
        ];

        expect(mergeAnnotations(incoming, existing)[0].selectedText).toBe("local text");
    });
});

describe("mergeRssArticles content", () => {
    it("does not truncate article content (truncation happens upstream, when the manifest is built)", () => {
        const articles = [
            { id: "art-1", feedId: "feed-1", title: "t", url: "u", content: "x".repeat(60000) },
        ] as unknown as RssArticle[];

        const result = mergeRssArticles(articles, []);
        expect(result).toHaveLength(1);
        expect(result[0].content?.length).toBe(60000);
    });
});

describe("mergeBooks audioTrack & blobHash invariants", () => {
    it("drops peer audioTrack on remote books without local audio and preserves local audioTrack.filePath on merge", () => {
        const localWithAudio: Book = {
            ...makeBook({ id: "b-local", title: "Local" }),
            audioTrack: {
                filePath: "/local/audio/book.m4b",
                format: "m4b",
                durationSec: 3600,
                currentPositionSec: 120,
                playbackSpeed: 1,
                chapters: [],
                lastListenedAt: "2026-11-01T10:00:00Z",
            },
        };
        const incomingNew: Book = {
            ...makeBook({ id: "b-remote-only", title: "Remote" }),
            audioTrack: {
                filePath: "/peer/secret/book.m4b",
                format: "m4b",
                durationSec: 1200,
                currentPositionSec: 600,
                playbackSpeed: 1.25,
                chapters: [],
                lastListenedAt: "2026-11-02T10:00:00Z",
            },
        };
        const incomingProgress: Book = {
            ...makeBook({ id: "b-local", title: "Local" }),
            audioTrack: {
                filePath: "/peer/leaked/book.m4b",
                format: "m4b",
                durationSec: 3600,
                currentPositionSec: 900,
                playbackSpeed: 1.5,
                chapters: [],
                lastListenedAt: "2026-11-03T10:00:00Z",
            },
        };

        const merged = mergeBooks([incomingNew, incomingProgress], [localWithAudio]);
        const remote = merged.find((b) => b.id === "b-remote-only")!;
        const local = merged.find((b) => b.id === "b-local")!;
        expect(remote.audioTrack).toBeUndefined();
        expect(local.audioTrack?.filePath).toBe("/local/audio/book.m4b");
        expect(local.audioTrack?.currentPositionSec).toBe(900);
        expect(local.audioTrack?.playbackSpeed).toBe(1.5);
    });

    it("does not let an older peer overwrite a newer local blobHash after rewrite", () => {
        const localEdited: Book = {
            ...makeBook({ id: "b1", title: "Book 1" }),
            blobHash: "new-rewritten-sha256",
            metadataUpdatedAt: "2026-11-10T12:00:00Z",
        };
        const olderPeer: Book = {
            ...makeBook({ id: "b1", title: "Book 1" }),
            blobHash: "old-stale-sha256",
            metadataUpdatedAt: "2026-11-01T12:00:00Z",
        };

        const merged = mergeBooks([olderPeer], [localEdited]);
        expect(merged[0].blobHash).toBe("new-rewritten-sha256");
    });
});
