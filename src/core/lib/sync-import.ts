import { normalizeShelfHierarchy } from "./shelf-hierarchy";
import { BOOK_EDITABLE_FIELDS } from "./book-edit-stamp";
import { calculateCurrentStreak, calculateLongestStreak } from "./statistics";
import { isSafeImageUrl, isSafeWebUrl } from "./url-safety";
import { normalizeTombstone } from "./tombstone-format";
import { ARCHIVE_FEED_ID, normalizeFeedUrl } from "./rss-identity";

import type {
    Book,
    Annotation,
    Collection,
    DeletionTombstone,
    TombstoneEntity,
    VocabularyTerm,
    RssFeed,
    RssArticle,
    AppSettings,
    ReadingStats,
    DailyReadingActivity,
} from "../types";

const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function tombstoneIdSet(
    tombstones: DeletionTombstone[],
    entityType: TombstoneEntity,
): Set<string> {
    const ids = new Set<string>();
    for (const t of tombstones) {
        if (t.entityType === entityType) ids.add(t.entityId);
    }
    return ids;
}

function toEpoch(d: Date | string | number | undefined | null): number {
    if (!d) return 0;
    const ms = new Date(d).getTime();
    return Number.isNaN(ms) ? 0 : ms;
}

export function mergeTombstones(
    incoming: DeletionTombstone[],
    existing: DeletionTombstone[],
): DeletionTombstone[] {
    const key = (t: DeletionTombstone) => `${t.entityType}::${t.entityId}`;
    const byKey = new Map<string, DeletionTombstone>();

    for (const t of existing.map(normalizeTombstone)) {
        byKey.set(key(t), t);
    }

    // Live entries come here unvalidated.
    for (const t of incoming.map(normalizeTombstone)) {
        const k = key(t);
        const prev = byKey.get(k);
        // A book can leave a shelf, return and leave again: the last removal
        // counts. Other items are deleted once.
        const replaces = !prev || (t.entityType === "collection_book"
            ? toEpoch(t.deletedAt) > toEpoch(prev.deletedAt)
            : toEpoch(t.deletedAt) < toEpoch(prev.deletedAt));
        if (replaces) {
            byKey.set(k, t);
        }
    }

    const cutoff = Date.now() - TOMBSTONE_TTL_MS;
    const result: DeletionTombstone[] = [];
    for (const t of byKey.values()) {
        if (toEpoch(t.deletedAt) >= cutoff) {
            result.push(t);
        }
    }

    return result;
}

export function mergeBooks(
    incoming: Book[],
    existing: Book[],
    tombstones: DeletionTombstone[] = [],
): Book[] {
    const deletedBookIds = tombstoneIdSet(tombstones, "book");
    const deletedBookHashes = new Map<string, number>();
    for (const t of tombstones) {
        if (t.entityType !== "book" || !t.contentHash) continue;
        const ts = toEpoch(t.deletedAt);
        const hash = t.contentHash.toLowerCase();
        const prev = deletedBookHashes.get(hash) ?? 0;
        if (ts >= prev) deletedBookHashes.set(hash, ts);
    }
    const isDeletedByHash = (book: Book): boolean => {
        if (!book.contentHash) return false;
        const deletedAt = deletedBookHashes.get(book.contentHash.toLowerCase());
        if (deletedAt === undefined) return false;
        const addedAt = toEpoch(book.addedAt);
        return addedAt === 0 || addedAt <= deletedAt;
    };
    const byId = new Map<string, Book>();
    const byHash = new Map<string, Book>();
    const byBlobHash = new Map<string, Book>();

    for (const book of existing) {
        if (deletedBookIds.has(book.id) || isDeletedByHash(book)) continue;
        byId.set(book.id, book);
        if (book.contentHash) byHash.set(book.contentHash, book);
        if (book.blobHash) byBlobHash.set(book.blobHash, book);
    }

    for (const inc of incoming) {
        
        if (deletedBookIds.has(inc.id) || isDeletedByHash(inc)) continue;

        const match =
            (inc.contentHash ? byHash.get(inc.contentHash) : undefined) ??
            (inc.blobHash ? byBlobHash.get(inc.blobHash) : undefined) ??
            byId.get(inc.id);

        if (!match) {
            const safeRemoteCover = (typeof inc.coverPath === "string" && (inc.coverPath.startsWith("data:") || isSafeImageUrl(inc.coverPath)))
                ? inc.coverPath
                : undefined;
            const streamParts = Array.isArray(inc.audioTrack?.parts)
                ? inc.audioTrack.parts.filter((p) => typeof p?.url === "string" && isSafeWebUrl(p.url))
                : [];
            const firstStreamUrl = streamParts[0]?.url;
            if (inc.format === "audiobook" && inc.audioTrack && firstStreamUrl) {
                const remoteBook: Book = {
                    ...inc,
                    filePath: firstStreamUrl,
                    storagePath: undefined,
                    coverPath: safeRemoteCover,
                    coverExtractionDone: Boolean(safeRemoteCover),
                    syncedWithoutFile: false,
                    audioTrack: {
                        ...inc.audioTrack,
                        filePath: firstStreamUrl,
                        parts: streamParts,
                    },
                };
                byId.set(inc.id, remoteBook);
                if (inc.contentHash) byHash.set(inc.contentHash, remoteBook);
                if (inc.blobHash) byBlobHash.set(inc.blobHash, remoteBook);
                continue;
            }

            const localPlaceholderPath = `sqlite://${inc.id}`;

            const incomingCover = (typeof inc.coverPath === "string" && inc.coverPath.startsWith("data:"))
                ? inc.coverPath
                : undefined;
            const { audioTrack: _ignoredAudioTrack, ...incWithoutAudio } = inc;
            const remoteStreamAudioTrack = inc.audioTrack && firstStreamUrl
                ? {
                    ...inc.audioTrack,
                    filePath: firstStreamUrl,
                    parts: streamParts,
                }
                : undefined;
            const remoteBook: Book = {
                ...incWithoutAudio,
                filePath: localPlaceholderPath,
                storagePath: localPlaceholderPath,
                coverPath: incomingCover,
                coverExtractionDone: Boolean(incomingCover),
                syncedWithoutFile: true,
                ...(remoteStreamAudioTrack ? { audioTrack: remoteStreamAudioTrack } : {}),
            };
            byId.set(inc.id, remoteBook);
            if (inc.contentHash) byHash.set(inc.contentHash, remoteBook);
            if (inc.blobHash) byBlobHash.set(inc.blobHash, remoteBook);
            continue;
        }

        const remoteReadAt = toEpoch(inc.lastReadAt);
        const localReadAt = toEpoch(match.lastReadAt);
        const remoteIsNewer = remoteReadAt > localReadAt;
        const localIsNewer = localReadAt > remoteReadAt;
        // Progress and position travel together: the newer read wins both, so
        // re-reading from the start is not undone by an older, higher progress.
        // Only when neither read is newer (tie or both unknown) does the
        // higher progress win, with the position that goes with it.
        const tieTakesRemote = (inc.progress ?? 0) > (match.progress ?? 0);

        const remoteEditAt = toEpoch(inc.metadataUpdatedAt);
        const localEditAt = toEpoch(match.metadataUpdatedAt);
        const mergedAudioTrack = (() => {
            const localTrack = match.audioTrack?.filePath ? match.audioTrack : undefined;
            const incParts = Array.isArray(inc.audioTrack?.parts)
                ? inc.audioTrack.parts.filter((p) => typeof p?.url === "string" && isSafeWebUrl(p.url))
                : [];
            const incFirstUrl = incParts[0]?.url;
            const incRemoteTrack = inc.audioTrack && incFirstUrl
                ? { ...inc.audioTrack, filePath: incFirstUrl, parts: incParts }
                : undefined;
            if (!localTrack) return incRemoteTrack;
            if (!inc.audioTrack) return localTrack;
            const remoteListened = toEpoch(inc.audioTrack.lastListenedAt);
            const localListened = toEpoch(localTrack.lastListenedAt);
            if (remoteListened > localListened) {
                return { ...inc.audioTrack, filePath: incFirstUrl ?? localTrack.filePath, parts: incParts.length > 0 ? incParts : localTrack.parts };
            }
            return localTrack;
        })();

        const merged: Book = {
            ...match,

            // Incoming wins for pure descriptive metadata. The doc entry is
            // the peer's latest whole-book snapshot (last-writer-wins), so
            // importing it is what lets edits made after an initial sync
            // propagate to already-populated devices.
            title: (inc.title ?? "") !== "" ? inc.title : match.title,
            author: (inc.author ?? "") !== "" ? inc.author : match.author,
            description: inc.description ?? match.description,
            publisher: inc.publisher ?? match.publisher,
            language: inc.language ?? match.language,
            isbn: inc.isbn ?? match.isbn,
            publishedDate: inc.publishedDate ?? match.publishedDate,
            category: inc.category ?? match.category,
            
            progress: remoteIsNewer
                ? (inc.progress ?? match.progress)
                : localIsNewer
                    ? (match.progress ?? inc.progress)
                    : Math.max(match.progress ?? 0, inc.progress ?? 0),
            lastReadAt: remoteIsNewer ? inc.lastReadAt : match.lastReadAt,
            currentLocation: remoteIsNewer || (!localIsNewer && tieTakesRemote)
                ? inc.currentLocation ?? match.currentLocation
                : match.currentLocation,
            
            readingTime: Math.max(match.readingTime ?? 0, inc.readingTime ?? 0),
            
            isFavorite: match.isFavorite || inc.isFavorite,
            
            tags: [...new Set([...(match.tags ?? []), ...(inc.tags ?? [])])],
            
            rating:
                (match.rating ?? 0) >= (inc.rating ?? 0)
                    ? match.rating
                    : inc.rating,
            
            filePath: match.filePath || match.storagePath || `sqlite://${match.id}`,
            storagePath: match.storagePath || match.filePath || `sqlite://${match.id}`,
            coverPath: inc.coverPath && inc.coverPath.startsWith("data:")
                ? inc.coverPath
                : match.coverPath,
            
            contentHash: match.contentHash || inc.contentHash,
            
            syncedWithoutFile: match.syncedWithoutFile,
            
            blobHash:
                localEditAt > remoteEditAt && match.blobHash
                    ? match.blobHash
                    : (inc.blobHash || match.blobHash),
            coverBlobHash: inc.coverBlobHash || match.coverBlobHash,
            ...(mergedAudioTrack ? { audioTrack: mergedAudioTrack } : { audioTrack: undefined }),
            
            completedAt: match.completedAt || inc.completedAt,
            manualCompletionState: match.manualCompletionState ?? inc.manualCompletionState,
            progressBeforeFinish: match.progressBeforeFinish ?? inc.progressBeforeFinish,
        };

        // Once either side has stamped an edit, the details are last-writer-
        // wins as a unit: removing a favourite, a tag or a rating, or marking
        // a book unread, reaches the other devices instead of being merged
        // back. Without stamps (older app versions) the union rules above stay.
        const remoteCoverAt = toEpoch(inc.coverUpdatedAt);
        const localCoverAt = toEpoch(match.coverUpdatedAt);
        merged.coverUpdatedAt = remoteCoverAt > localCoverAt ? inc.coverUpdatedAt : match.coverUpdatedAt;
        if (localCoverAt > remoteCoverAt) {
            merged.coverPath = match.coverPath;
            merged.coverBlobHash = match.coverBlobHash;
        } else if (remoteCoverAt > localCoverAt) {
            merged.coverBlobHash = inc.coverBlobHash;
        }
        if (remoteEditAt > 0 || localEditAt > 0) {
            const winner = remoteEditAt > localEditAt ? inc : match;
            const target = merged as unknown as Record<string, unknown>;
            for (const field of BOOK_EDITABLE_FIELDS) {
                target[field] = winner[field];
            }
            merged.progressBeforeFinish = winner.progressBeforeFinish;
            merged.title = merged.title || match.title || inc.title;
            merged.author = winner.author ?? "";
            merged.tags = merged.tags ?? [];
            merged.isFavorite = Boolean(merged.isFavorite);
            merged.metadataUpdatedAt = winner.metadataUpdatedAt;
            merged.metadataBaseAt = winner.metadataBaseAt;
        }

        byId.set(match.id, merged);
        if (merged.blobHash) byBlobHash.set(merged.blobHash, merged);
    }

    return [...byId.values()];
}

export function mergeAnnotations(
    incoming: Annotation[],
    existing: Annotation[],
    tombstones: DeletionTombstone[] = [],
): Annotation[] {
    const deletedAnnotationIds = tombstoneIdSet(tombstones, "annotation");
    const deletedBookIds = tombstoneIdSet(tombstones, "book");

    const byId = new Map<string, Annotation>();

    for (const ann of existing) {
        if (deletedAnnotationIds.has(ann.id)) continue;
        if (deletedBookIds.has(ann.bookId)) continue;
        byId.set(ann.id, ann);
    }

    for (const inc of incoming) {
        if (deletedAnnotationIds.has(inc.id)) continue;
        if (deletedBookIds.has(inc.bookId)) continue;

        const match = byId.get(inc.id);
        if (!match) {
            
            byId.set(inc.id, inc);
            continue;
        }

        const localTs = toEpoch(match.updatedAt) || toEpoch(match.createdAt);
        const remoteTs = toEpoch(inc.updatedAt) || toEpoch(inc.createdAt);

        if (remoteTs > localTs) {
            byId.set(inc.id, inc);
        }
    }

    return [...byId.values()];
}

export function mergeCollections(
    incoming: Collection[],
    existing: Collection[],
    tombstones: DeletionTombstone[] = [],
): Collection[] {
    const deletedCollectionIds = tombstoneIdSet(tombstones, "collection");
    const deletedBookIds = tombstoneIdSet(tombstones, "book");

    // A membership tombstone removes the book until the collection is saved
    // again later (a re-add updates the collection's updatedAt).
    const removedCollectionBookAt = new Map<string, number>();
    for (const t of tombstones) {
        if (t.entityType !== "collection_book") continue;
        const at = toEpoch(t.deletedAt);
        removedCollectionBookAt.set(t.entityId, Math.max(removedCollectionBookAt.get(t.entityId) ?? 0, at));
    }

    const isBookRemovedFromCollection = (collectionId: string, bookId: string, collectionTs: number) => {
        const removedAt = removedCollectionBookAt.get(`${collectionId}:${bookId}`);
        return removedAt !== undefined && removedAt >= collectionTs;
    };

    const byId = new Map<string, Collection>();

    for (const col of existing) {
        if (deletedCollectionIds.has(col.id)) continue;
        byId.set(col.id, col);
    }

    for (const inc of incoming) {
        if (deletedCollectionIds.has(inc.id)) continue;

        const match = byId.get(inc.id);
        if (!match) {
            byId.set(inc.id, inc);
            continue;
        }

        const incTs = toEpoch(inc.updatedAt) || toEpoch(inc.createdAt);
        const matchTs = toEpoch(match.updatedAt) || toEpoch(match.createdAt);
        // A removal counts against each copy by that copy's own date: a later
        // edit on one device does not bring a book back from the other's old list.
        const booksOf = (copy: Collection, ts: number) => copy.bookIds.filter(
            (id) => !deletedBookIds.has(id) && !isBookRemovedFromCollection(match.id, id, ts),
        );
        const merged: Collection = {
            ...match,
            smartRules: incTs > matchTs ? inc.smartRules : match.smartRules,
            groupBySeries: incTs > matchTs ? inc.groupBySeries : match.groupBySeries,
            parentId: incTs > matchTs ? inc.parentId : match.parentId,
            name: incTs > matchTs ? inc.name : match.name,
            description:
                incTs > matchTs
                    ? inc.description ?? match.description
                    : match.description ?? inc.description,
            
            bookIds: (incTs > matchTs ? inc.smartRules : match.smartRules) ? [] : [...new Set([...booksOf(match, matchTs), ...booksOf(inc, incTs)])],
            
            updatedAt:
                incTs > matchTs ? inc.updatedAt ?? inc.createdAt : match.updatedAt ?? match.createdAt,
        };

        byId.set(match.id, merged);
    }

    if (deletedBookIds.size > 0 || removedCollectionBookAt.size > 0) {
        for (const [id, col] of byId) {
            const colTs = toEpoch(col.updatedAt) || toEpoch(col.createdAt);
            const filtered = col.bookIds.filter((bId) =>
                !deletedBookIds.has(bId) && !isBookRemovedFromCollection(id, bId, colTs)
            );
            if (filtered.length !== col.bookIds.length) {
                byId.set(id, { ...col, bookIds: filtered });
            }
        }
    }

    // Progressive sync may deliver a child before its parent. Keep that reference
    // until the parent arrives, unless a deletion tombstone explicitly removes it.
    return normalizeShelfHierarchy([...byId.values()].map(col =>
        col.parentId && deletedCollectionIds.has(col.parentId) ? { ...col, parentId: undefined } : col), true);
}

export function mergeVocabulary(
    incoming: VocabularyTerm[],
    existing: VocabularyTerm[],
    tombstones: DeletionTombstone[] = [],
): VocabularyTerm[] {
    const deletedTermIds = tombstoneIdSet(tombstones, "vocabulary");
    const byKey = new Map<string, VocabularyTerm>();

    const key = (t: VocabularyTerm) => `${t.normalizedTerm}::${t.language}`;

    for (const term of existing) {
        if (deletedTermIds.has(term.id)) continue;
        byKey.set(key(term), term);
    }

    for (const inc of incoming) {
        if (deletedTermIds.has(inc.id)) continue;
        const k = key(inc);
        const match = byKey.get(k);
        if (!match) {
            byKey.set(k, inc);
            continue;
        }

        const merged: VocabularyTerm = {
            ...match,
            meanings: mergeMeanings(match.meanings, inc.meanings),
            providerHistory: [
                ...new Set([
                    ...(match.providerHistory ?? []),
                    ...(inc.providerHistory ?? []),
                ]),
            ],
            lookupCount: Math.max(match.lookupCount ?? 1, inc.lookupCount ?? 1),
            tags: [
                ...new Set([
                    ...(match.tags ?? []),
                    ...(inc.tags ?? []),
                ]),
            ],
            contexts: [
                ...new Set([
                    ...(match.contexts ?? []),
                    ...(inc.contexts ?? []),
                ]),
            ],
            updatedAt:
                toEpoch(inc.updatedAt) > toEpoch(match.updatedAt)
                    ? inc.updatedAt
                    : match.updatedAt,
        };

        byKey.set(k, merged);
    }

    return [...byKey.values()];
}

function mergeMeanings(
    a: VocabularyTerm["meanings"],
    b: VocabularyTerm["meanings"],
): VocabularyTerm["meanings"] {
    const byProvider = new Map<string, VocabularyTerm["meanings"][0]>();
    for (const m of a) byProvider.set(m.provider, m);
    for (const m of b) {
        if (!byProvider.has(m.provider)) {
            byProvider.set(m.provider, m);
        }
        
    }
    return [...byProvider.values()];
}

function tombstoneDeletedAtMap(
    tombstones: DeletionTombstone[],
    types: ReadonlyArray<string>,
): Map<string, number> {
    const typeSet = new Set(types);
    const map = new Map<string, number>();
    for (const t of tombstones) {
        if (!typeSet.has(t.entityType)) continue;
        const ts = toEpoch(t.deletedAt);
        const prev = map.get(t.entityId);
        if (prev === undefined || ts > prev) {
            map.set(t.entityId, ts);
        }
    }
    return map;
}

function isFeedRevivedAfterTombstone(
    feed: RssFeed,
    deletedAtById: Map<string, number>,
): boolean {
    const deletedAt = deletedAtById.get(feed.id);
    if (deletedAt === undefined) return true;
    const addedAt = toEpoch(feed.addedAt);
    return addedAt > 0 && addedAt > deletedAt;
}

export function mergeRssFeeds(
    incoming: RssFeed[],
    existing: RssFeed[],
    tombstones: DeletionTombstone[] = [],
): { feeds: RssFeed[]; feedIdMap: Map<string, string> } {
    const deletedFeedAt = tombstoneDeletedAtMap(tombstones, ["feed", "rss_feed"]);
    const byUrl = new Map<string, RssFeed>();
    const feedIdMap = new Map<string, string>();

    for (const feed of existing) {
        if (!isFeedRevivedAfterTombstone(feed, deletedFeedAt)) continue;
        byUrl.set(normalizeFeedUrl(feed.url), feed);
    }

    for (const inc of incoming) {
        if (!isFeedRevivedAfterTombstone(inc, deletedFeedAt)) continue;

        const normUrl = normalizeFeedUrl(inc.url);
        const match = byUrl.get(normUrl);
        if (!match) {
            byUrl.set(normUrl, inc);
            continue;
        }

        if (inc.id !== match.id) {
            feedIdMap.set(inc.id, match.id);
        }

        const merged: RssFeed = {
            ...match,
            title: inc.title || match.title,
            description: inc.description || match.description,
            iconUrl: inc.iconUrl || match.iconUrl,
            lastFetched:
                toEpoch(inc.lastFetched) > toEpoch(match.lastFetched)
                    ? inc.lastFetched
                    : match.lastFetched,
            addedAt:
                toEpoch(inc.addedAt) > toEpoch(match.addedAt)
                    ? inc.addedAt
                    : match.addedAt,
        };
        byUrl.set(normUrl, merged);
    }

    return { feeds: [...byUrl.values()], feedIdMap };
}

function findMatchingArticleKey(
    article: RssArticle,
    byId: Map<string, RssArticle>,
): string | undefined {
    if (byId.has(article.id)) return article.id;
    const guid = article.guid?.trim();
    const normUrl = article.url ? normalizeFeedUrl(article.url) : "";
    for (const [key, existing] of byId.entries()) {
        if (
            existing.feedId !== article.feedId &&
            existing.feedId !== ARCHIVE_FEED_ID &&
            article.feedId !== ARCHIVE_FEED_ID
        ) {
            continue;
        }
        if (guid && existing.guid?.trim() === guid) return key;
        if (normUrl && existing.url && normalizeFeedUrl(existing.url) === normUrl) {
            return key;
        }
    }
    return undefined;
}

export function mergeRssArticles(
    incoming: RssArticle[],
    existing: RssArticle[],
    feedIdMap?: Map<string, string>,
    tombstones: DeletionTombstone[] = [],
): RssArticle[] {
    const deletedFeedAt = tombstoneDeletedAtMap(tombstones, ["feed", "rss_feed"]);
    const deletedArticleAt = tombstoneDeletedAtMap(tombstones, ["rss_article"]);
    const byId = new Map<string, RssArticle>();

    const isArticleAlive = (article: RssArticle, feedId: string) => {
        const artDel = deletedArticleAt.get(article.id);
        if (artDel !== undefined && toEpoch(article.fetchedAt) <= artDel) {
            return false;
        }
        if (feedId === ARCHIVE_FEED_ID) return true;
        const feedDel = deletedFeedAt.get(feedId);
        if (feedDel !== undefined && toEpoch(article.fetchedAt) <= feedDel) {
            return false;
        }
        return true;
    };

    for (const article of existing) {
        if (!isArticleAlive(article, article.feedId)) continue;
        byId.set(article.id, article);
    }

    for (const inc of incoming) {
        const remappedFeedId = feedIdMap?.get(inc.feedId) ?? inc.feedId;
        if (!isArticleAlive(inc, remappedFeedId)) continue;

        const remapped = remappedFeedId !== inc.feedId ? { ...inc, feedId: remappedFeedId } : inc;

        const matchKey = findMatchingArticleKey(remapped, byId);
        if (!matchKey) {
            byId.set(remapped.id, remapped);
            continue;
        }

        const match = byId.get(matchKey)!;
        const nextFeedId =
            remapped.feedId === ARCHIVE_FEED_ID
                ? ARCHIVE_FEED_ID
                : match.feedId === ARCHIVE_FEED_ID
                    ? remapped.feedId
                    : remappedFeedId;
        const merged: RssArticle = {
            ...match,
            guid: match.guid || remapped.guid,
            content:
                (remapped.content?.length ?? 0) > (match.content?.length ?? 0)
                    ? remapped.content
                    : match.content,
            isRead: match.isRead || remapped.isRead,
            isFavorite: match.isFavorite || remapped.isFavorite,
            isSaved: match.isSaved || remapped.isSaved,
            progress: Math.max(match.progress || 0, remapped.progress || 0) || undefined,
            fullContent: match.fullContent || remapped.fullContent,
            contentSource: match.contentSource || remapped.contentSource,
            feedId: nextFeedId,
        };
        byId.set(matchKey, merged);
    }

    return [...byId.values()];
}

export function mergeSettings(
    incoming: AppSettings,
    existing: AppSettings,
    incomingUpdatedAt?: string,
    localUpdatedAt?: string,
): AppSettings {
    const remoteTs = toEpoch(incomingUpdatedAt);
    const localTs = toEpoch(localUpdatedAt);

    // Device-local configuration: syncing it would replace this device's
    // folders and command line setting with a peer's (or its empty default)
    // on every last-writer-wins round.
    const { deviceSync, vault, scanFolders, cli } = existing;

    if (remoteTs > localTs) {
        return {
            ...existing,
            ...incoming,
            deviceSync,
            vault,
            scanFolders,
            cli,
        };
    }

    return {
        ...incoming,
        ...existing,
        deviceSync,
        vault,
        scanFolders,
        cli,
    };
}

export function mergeReadingStats(
    incoming: ReadingStats,
    existing: ReadingStats,
): ReadingStats {
    
    const activityByDate = new Map<string, DailyReadingActivity>();
    for (const entry of existing.dailyActivity ?? []) {
        activityByDate.set(entry.date, entry);
    }
    for (const inc of incoming.dailyActivity ?? []) {
        const match = activityByDate.get(inc.date);
        if (!match) {
            activityByDate.set(inc.date, inc);
        } else {
            activityByDate.set(inc.date, {
                date: inc.date,
                minutes: Math.max(match.minutes, inc.minutes),
                booksRead: [...new Set([...match.booksRead, ...inc.booksRead])],
            });
        }
    }

    const mergedActivity = [...activityByDate.values()]
        .sort((a, b) => a.date.localeCompare(b.date))
        // As many days as the app keeps (settingsStore).
        .slice(-365);

    const currentStreak = calculateCurrentStreak(mergedActivity);
    const longestStreak = Math.max(
        existing.longestStreak || 0,
        incoming.longestStreak || 0,
        calculateLongestStreak(mergedActivity),
    );

    const lastReadDate = [existing.lastReadDate, incoming.lastReadDate]
        .filter(Boolean)
        .sort()
        .pop();

    const lastGoalNotifiedDate = [existing.lastGoalNotifiedDate, incoming.lastGoalNotifiedDate]
        .filter(Boolean)
        .sort()
        .pop();

    const lastDailyReminderDate = [existing.lastDailyReminderDate, incoming.lastDailyReminderDate]
        .filter(Boolean)
        .sort()
        .pop();

    return {
        rhythm: existing.rhythm,
        totalReadingTime: Math.max(existing.totalReadingTime, incoming.totalReadingTime),
        booksCompleted: Math.max(existing.booksCompleted, incoming.booksCompleted),
        averageReadingSpeed: Math.max(existing.averageReadingSpeed, incoming.averageReadingSpeed),
        currentStreak,
        longestStreak,
        dailyGoal: Math.max(existing.dailyGoal, incoming.dailyGoal),
        yearlyBookGoal: Math.max(existing.yearlyBookGoal, incoming.yearlyBookGoal),
        booksReadThisYear: Math.max(existing.booksReadThisYear, incoming.booksReadThisYear),
        dailyActivity: mergedActivity,
        lastReadDate,
        lastGoalNotifiedDate,
        lastDailyReminderDate,
    };
}
