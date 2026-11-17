import { beforeEach, describe, expect, it } from "vitest";
import { useLibraryStore, useSettingsStore } from "../src/core/store";
import type { Book } from "../src/core/types";

function makeBook(id: string, overrides: Partial<Book> = {}): Book {
    return {
        id,
        title: `Book ${id}`,
        author: "Author",
        format: "epub",
        filePath: `/${id}.epub`,
        fileSize: 1024,
        addedAt: new Date("2026-01-01"),
        progress: 0.1,
        tags: [],
        isFavorite: false,
        readingTime: 60,
        ...overrides,
    };
}

describe("Library reading completion stats synchronization", () => {
    beforeEach(() => {
        useLibraryStore.setState({
            books: [],
            recentBooksCache: [],
        });
        useSettingsStore.setState({
            stats: {
                totalReadingTime: 0,
                booksCompleted: 0,
                currentStreak: 0,
                longestStreak: 0,
                lastReadDate: null,
                dailyReadingTime: {},
                booksReadThisYear: 0,
            },
        });
    });

    it("stamps completedAt and increments stats when progress reaches >= 0.99 via updateProgress", () => {
        const book = makeBook("b1", { progress: 0.5 });
        useLibraryStore.getState().addBook(book);

        expect(useSettingsStore.getState().stats.booksCompleted).toBe(0);
        expect(useSettingsStore.getState().stats.booksReadThisYear).toBe(0);

        useLibraryStore.getState().updateProgress("b1", 1.0, "loc-end");

        const updated = useLibraryStore.getState().getBook("b1");
        expect(updated).toBeDefined();
        expect(updated?.completedAt).toBeInstanceOf(Date);
        expect(useSettingsStore.getState().stats.booksCompleted).toBe(1);
        expect(useSettingsStore.getState().stats.booksReadThisYear).toBe(1);

        // Advancing again does not double increment or overwrite completedAt
        const firstCompletedAt = updated?.completedAt;
        useLibraryStore.getState().updateProgress("b1", 1.0, "loc-end-2");

        const reUpdated = useLibraryStore.getState().getBook("b1");
        expect(reUpdated?.completedAt).toEqual(firstCompletedAt);
        expect(useSettingsStore.getState().stats.booksCompleted).toBe(1);
        expect(useSettingsStore.getState().stats.booksReadThisYear).toBe(1);
    });

    it("stamps completedAt and increments stats when progress reaches >= 0.99 via updatePdfReadingState", () => {
        const book = makeBook("pdf1", { format: "pdf", progress: 0.2 });
        useLibraryStore.getState().addBook(book);

        useLibraryStore.getState().updatePdfReadingState("pdf1", {
            page: 50,
            totalPages: 50,
            zoom: 1,
            zoomMode: "fit-width",
        });

        const updated = useLibraryStore.getState().getBook("pdf1");
        expect(updated?.completedAt).toBeInstanceOf(Date);
        expect(useSettingsStore.getState().stats.booksCompleted).toBe(1);
        expect(useSettingsStore.getState().stats.booksReadThisYear).toBe(1);
    });

    it("decrements stats when marking an already completed book as unread", () => {
        const book = makeBook("b2", { progress: 0.5 });
        useLibraryStore.getState().addBook(book);

        useLibraryStore.getState().updateProgress("b2", 1.0, "loc-end");
        expect(useSettingsStore.getState().stats.booksCompleted).toBe(1);
        expect(useSettingsStore.getState().stats.booksReadThisYear).toBe(1);

        useLibraryStore.getState().markBookUnread("b2");
        const updated = useLibraryStore.getState().getBook("b2");
        expect(updated?.manualCompletionState).toBe("unread");
        expect(useSettingsStore.getState().stats.booksCompleted).toBe(0);
        expect(useSettingsStore.getState().stats.booksReadThisYear).toBe(0);
    });

    it("increments stats when manually marking an uncompleted book as completed", () => {
        const book = makeBook("b3", { progress: 0.2 });
        useLibraryStore.getState().addBook(book);

        useLibraryStore.getState().markBookCompleted("b3");
        const updated = useLibraryStore.getState().getBook("b3");
        expect(updated?.manualCompletionState).toBe("read");
        expect(updated?.completedAt).toBeInstanceOf(Date);
        expect(useSettingsStore.getState().stats.booksCompleted).toBe(1);
        expect(useSettingsStore.getState().stats.booksReadThisYear).toBe(1);
    });
});
