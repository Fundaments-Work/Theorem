// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { mergeBooks } from "../src/core/lib/sync-import";
import { onCrossTabPersistUpdate } from "../src/core/lib/persist-storage";
import type { Book, DeletionTombstone } from "../src/core/types";

function makeBook(overrides: Partial<Book> & { id: string }): Book {
    return {
        title: "Book",
        author: "Author",
        filePath: `/books/${overrides.id}.epub`,
        format: "epub",
        fileSize: 1024,
        addedAt: new Date("2026-01-01T00:00:00.000Z"),
        progress: 0,
        tags: [],
        ...overrides,
    };
}

describe("duplicate offline import deletion (#258)", () => {
    it("does not resurrect a deleted book under another device's id when tombstones share contentHash", () => {
        const hash = "sha256-same-epub";
        const deletedOnA: DeletionTombstone = {
            entityId: "book-a",
            entityType: "book",
            deletedAt: "2026-01-05T00:00:00.000Z",
            contentHash: hash,
        };
        const incomingFromB = makeBook({
            id: "book-b",
            contentHash: hash,
            addedAt: new Date("2026-01-02T00:00:00.000Z"),
        });

        const merged = mergeBooks([incomingFromB], [], [deletedOnA]);
        expect(merged).toEqual([]);
    });

    it("allows re-importing the same file after it was deleted", () => {
        const hash = "sha256-same-epub";
        const deletedEarlier: DeletionTombstone = {
            entityId: "book-a",
            entityType: "book",
            deletedAt: "2026-01-05T00:00:00.000Z",
            contentHash: hash,
        };
        const reimportedLater = makeBook({
            id: "book-c",
            contentHash: hash,
            addedAt: new Date("2026-01-06T00:00:00.000Z"),
        });

        const merged = mergeBooks([reimportedLater], [], [deletedEarlier]);
        expect(merged.map((b) => b.id)).toEqual(["book-c"]);
    });
});

describe("cross-tab persist notifications (#259)", () => {
    it("registers and unregisters cross-tab persist listeners cleanly", () => {
        const listener = vi.fn();
        const unsubscribe = onCrossTabPersistUpdate(listener);
        expect(typeof unsubscribe).toBe("function");
        unsubscribe();
    });
});
