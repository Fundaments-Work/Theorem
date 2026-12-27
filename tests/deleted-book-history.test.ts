// @vitest-environment jsdom
/**
 * Deleted-book history keeps the time of a book deletion after the 90-day
 * tombstone expires, so stale entries from an offline peer cannot resurrect
 * the book through its annotations, cover or own record (#270).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/lib/reading-records", () => ({ queueReadingChunk: vi.fn() }));
vi.mock("../src/core/lib/reading-rhythm", () => ({
    prepareReadingRhythm: vi.fn().mockResolvedValue(undefined),
    recordReadingRhythm: vi.fn().mockResolvedValue(undefined),
}));

import {
    DELETED_BOOK_HISTORY_KEY,
    deletedBookCutoff,
    filterStaleDeletedBookEntries,
    loadDeletedBookHistory,
    mergeDeletedBookTombstones,
    parseDeletedBookHistory,
    predatesDeletedBook,
    saveDeletedBookHistory,
} from "../src/core/lib/deleted-book-history";
import { mergeIncomingData } from "../src/core/lib/sync-merge-engine";
import { useLibraryStore } from "../src/core/store";

const DAY = 86_400_000;

beforeEach(() => {
    localStorage.clear();
    useLibraryStore.setState({
        books: [],
        annotations: [],
        collections: [],
        deletionTombstones: [],
        recentBooksCache: [],
    });
});

describe("deleted-book history", () => {
    it("records the latest deletion time per id and content hash, ignoring undated ones", () => {
        const history = parseDeletedBookHistory(null);
        expect(mergeDeletedBookTombstones(history, [
            { entityType: "book", entityId: "Book-1", deletedAt: "2026-01-01T00:00:00Z", contentHash: "HASH" },
            { entityType: "book", entityId: "book-1", deletedAt: "2026-02-01T00:00:00Z" },
            { entityType: "book", entityId: "undated" },
            { entityType: "annotation", entityId: "book-1", deletedAt: "2026-03-01T00:00:00Z" },
        ])).toBe(true);
        expect(history.byId["book-1"]).toBe(Date.parse("2026-02-01T00:00:00Z"));
        expect(history.byHash["hash"]).toBe(Date.parse("2026-01-01T00:00:00Z"));
        expect(history.byId["undated"]).toBeUndefined();
        expect(deletedBookCutoff(history, "BOOK-1")).toBe(Date.parse("2026-02-01T00:00:00Z"));
        expect(deletedBookCutoff(history, "other", "HASH")).toBe(Date.parse("2026-01-01T00:00:00Z"));
        expect(predatesDeletedBook(undefined, history.byId["book-1"]!)).toBe(true);
        expect(predatesDeletedBook("2026-02-01T00:00:00Z", history.byId["book-1"]!)).toBe(true);
        expect(predatesDeletedBook("2026-02-01T00:00:01Z", history.byId["book-1"]!)).toBe(false);
    });

    it("survives a corrupt or unrelated stored value", () => {
        expect(parseDeletedBookHistory("not json").byId).toEqual({});
        expect(parseDeletedBookHistory('{"byId":{"x":-5,"y":"bad"}}').byId).toEqual({});
        expect(parseDeletedBookHistory(null)).toEqual({ version: 1, byHash: {}, byId: {} });
    });

    it("drops stale book, annotation and cover entries but keeps post-deletion edits and re-imports", () => {
        const deletedAt = Date.parse("2026-01-01T00:00:00Z");
        const history = parseDeletedBookHistory(
            JSON.stringify({ version: 1, byId: { gone: deletedAt }, byHash: {} }),
        );
        const entries = {
            "book:gone": JSON.stringify({ id: "gone", title: "Ghost", addedAt: deletedAt - 10_000 }),
            "anno:gone:a1": JSON.stringify({ id: "a1", bookId: "gone", createdAt: deletedAt - 20_000, updatedAt: deletedAt - 10_000 }),
            "anno:gone:a2": JSON.stringify({ id: "a2", bookId: "gone", createdAt: deletedAt + 5_000, updatedAt: deletedAt + 5_000 }),
            "anno:gone:undated": JSON.stringify({ id: "undated", bookId: "gone", text: "no dates" }),
            "cover:gone": JSON.stringify({ id: "gone", dataUrl: "data:image/png;base64,x", updatedAt: deletedAt - 10_000 }),
            "book:back": JSON.stringify({ id: "back", title: "Re-imported", addedAt: deletedAt + 1_000 }),
            "book:other": JSON.stringify({ id: "other", title: "Never deleted" }),
        };
        const filtered = filterStaleDeletedBookEntries(history, entries);
        expect(Object.keys(filtered).sort()).toEqual([
            "anno:gone:a2",
            "book:back",
            "book:other",
        ]);
    });

    it("accepts old children of a book imported again after its deletion", () => {
        const deletedAt = Date.parse("2026-01-01T00:00:00Z");
        const history = parseDeletedBookHistory(
            JSON.stringify({ version: 1, byId: { back: deletedAt }, byHash: {} }),
        );
        const entries = {
            "anno:back:a1": JSON.stringify({ id: "a1", bookId: "back", updatedAt: deletedAt - 10_000 }),
        };
        expect(filterStaleDeletedBookEntries(history, entries)).toEqual({});
        expect(filterStaleDeletedBookEntries(history, entries, () => true)).toEqual(entries);
    });
});

describe("mergeIncomingData with an expired book tombstone", () => {
    it("keeps a deleted book gone when a stale book, annotation and cover arrive after 90 days", async () => {
        const deletedAt = Date.now() - 100 * DAY;
        // First sync: the deletion arrives and is remembered locally.
        await mergeIncomingData({
            deletion_tombstones: JSON.stringify([
                { entityType: "book", entityId: "gone", deletedAt: new Date(deletedAt).toISOString() },
            ]),
        });
        // The active tombstone itself is pruned at 90 days...
        expect(useLibraryStore.getState().deletionTombstones).toHaveLength(0);
        // ...but the history still remembers when it happened.
        const history = await loadDeletedBookHistory();
        expect(history.byId["gone"]).toBe(deletedAt);
        expect(JSON.parse(localStorage.getItem(`theorem:${DELETED_BOOK_HISTORY_KEY}`) ?? "{}").byId.gone).toBe(deletedAt);

        const result = await mergeIncomingData({
            "book:gone": JSON.stringify({ id: "gone", title: "Ghost", addedAt: deletedAt - 50_000 }),
            "anno:gone:a1": JSON.stringify({
                id: "a1", bookId: "gone", text: "stale", createdAt: deletedAt - 20_000, updatedAt: deletedAt - 10_000,
            }),
            "cover:gone": JSON.stringify({
                id: "gone", dataUrl: "data:image/png;base64,stale", updatedAt: deletedAt - 10_000,
            }),
        });
        const lib = useLibraryStore.getState();
        expect(lib.books).toHaveLength(0);
        expect(lib.annotations).toHaveLength(0);
        expect(result.domainsUpdated).not.toContain("books");
        expect(result.domainsUpdated).not.toContain("annotations");
    });

    it("accepts an edit made after the deletion and its book arriving later", async () => {
        const deletedAt = Date.now() - 100 * DAY;
        await mergeIncomingData({
            deletion_tombstones: JSON.stringify([
                { entityType: "book", entityId: "gone", deletedAt: new Date(deletedAt).toISOString() },
            ]),
        });
        await mergeIncomingData({
            "anno:gone:a2": JSON.stringify({
                id: "a2", bookId: "gone", text: "fresh", createdAt: deletedAt + 5_000, updatedAt: deletedAt + 5_000,
            }),
        });
        expect(useLibraryStore.getState().annotations.map((a) => a.id)).toContain("a2");
    });

    it("remembers deletions recorded only through storage (a fresh page load)", async () => {
        const deletedAt = Date.now() - 120 * DAY;
        await saveDeletedBookHistory({
            version: 1,
            byId: { gone: deletedAt },
            byHash: { "hash-x": deletedAt },
        });
        await mergeIncomingData({
            "book:gone": JSON.stringify({ id: "gone", title: "Ghost", contentHash: "HASH-X", addedAt: deletedAt - 1 }),
            "anno:gone:a1": JSON.stringify({ id: "a1", bookId: "gone", updatedAt: deletedAt - 1 }),
        });
        expect(useLibraryStore.getState().books).toHaveLength(0);
        expect(useLibraryStore.getState().annotations).toHaveLength(0);
    });
});
