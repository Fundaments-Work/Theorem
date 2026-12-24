// @vitest-environment jsdom
/** Deletion records whose date is epoch milliseconds, as some Cloud Sync clients send them. */
import { beforeEach, describe, expect, it } from "vitest";
import type { Book } from "../src/core/types";
import { useLibraryStore } from "../src/core/store";
import { mergeIncomingData } from "../src/core/lib/sync-merge-engine";
import { mergeTombstones } from "../src/core/lib/sync-import";

const book = (id: string): Book => ({
    id, title: id, author: "a", format: "epub", filePath: `/b/${id}`, fileSize: 1,
    addedAt: new Date("2026-01-01"), progress: 0.1, tags: [], isFavorite: false, readingTime: 0,
} as Book);
const ids = () => useLibraryStore.getState().books.map((b) => b.id);

beforeEach(() => {
    useLibraryStore.setState({ books: [book("gone"), book("other"), book("kept")], annotations: [], collections: [], deletionTombstones: [] });
});

describe("deletion record dates", () => {
    it("an ISO deletion removes the book", async () => {
        await mergeIncomingData({ "tomb:book:gone": JSON.stringify({ entityType: "book", entityId: "gone", deletedAt: new Date().toISOString() }) });
        expect(ids()).toEqual(["other", "kept"]);
    });

    it("a deletion with a numeric date removes the book", async () => {
        await mergeIncomingData({ "tomb:book:gone": JSON.stringify({ entityType: "book", entityId: "gone", deletedAt: Date.now() }) });
        expect(ids()).toEqual(["other", "kept"]);
    });

    it("one numeric deletion does not discard an ISO deletion in the same batch", async () => {
        await mergeIncomingData({
            "tomb:book:gone": JSON.stringify({ entityType: "book", entityId: "gone", deletedAt: new Date().toISOString() }),
            "tomb:book:unknown": JSON.stringify({ entityType: "book", entityId: "unknown", deletedAt: Date.now() }),
        });
        expect(ids()).toEqual(["other", "kept"]);
    });

    it("a deletion with a numeric-string date removes the book", async () => {
        await mergeIncomingData({ "tomb:book:gone": JSON.stringify({ entityType: "book", entityId: "gone", deletedAt: String(Date.now()) }) });
        expect(ids()).toEqual(["other", "kept"]);
    });

    it("mergeTombstones (used unvalidated by the live listener) accepts a number", () => {
        const t = { entityType: "book", entityId: "gone", deletedAt: Date.now() } as never;
        expect(mergeTombstones([t], [])).toHaveLength(1);
    });

    it("mergeTombstones rewrites a stored numeric date as ISO and keeps the earliest", () => {
        const at = Date.now() - 5000;
        const stored = { entityType: "book", entityId: "gone", deletedAt: at } as never;
        const later = { entityType: "book", entityId: "gone", deletedAt: new Date().toISOString() } as const;
        expect(mergeTombstones([later], [stored])).toEqual([{ entityType: "book", entityId: "gone", deletedAt: new Date(at).toISOString() }]);
    });

    it("a record of an unknown kind or without a date does not discard the others", async () => {
        await mergeIncomingData({
            deletion_tombstones: JSON.stringify([
                { entityType: "from_a_newer_version", entityId: "x", deletedAt: new Date().toISOString() },
                { entityType: "book", entityId: "other" },
                { entityType: "book", entityId: "gone", deletedAt: new Date().toISOString() },
            ]),
        });
        expect(ids()).toEqual(["other", "kept"]);
    });

    it("reads the rss_feed spelling as a feed deletion", () => {
        const t = { entityType: "rss_feed", entityId: "f", deletedAt: new Date().toISOString() } as never;
        expect(mergeTombstones([t], [])[0].entityType).toBe("feed");
    });
});
