import { describe, it, expect } from "vitest";
import {
    calculateCurrentStreak,
    calculateLongestStreak,
    countBooksReadThisYear,
    isBookCompleted,
} from "../src/core/lib/statistics";
import { addLocalDays, localDateKey } from "../src/core/lib/date-keys";
import type { Book, DailyReadingActivity } from "../src/core/types";

function makeBook(overrides: Partial<Book> = {}): Book {
    return {
        id: "b",
        title: "Book",
        author: "Author",
        filePath: "/tmp/b.epub",
        format: "epub",
        fileSize: 100,
        addedAt: new Date("2026-01-01"),
        progress: 0,
        isFavorite: false,
        tags: [],
        readingTime: 0,
        ...overrides,
    };
}

describe("countBooksReadThisYear", () => {
    it("counts books completed in the current year", () => {
        const books = [
            makeBook({ id: "a", completedAt: new Date("2026-03-01") }),
            makeBook({ id: "b", completedAt: new Date("2026-07-15") }),
            makeBook({ id: "c", completedAt: new Date("2025-12-01") }),
            makeBook({ id: "d", progress: 0.5 }),
        ];
        expect(countBooksReadThisYear(books, 2026)).toBe(2);
        expect(countBooksReadThisYear(books, 2025)).toBe(1);
    });

    it("respects manualCompletionState override", () => {
        const books = [
            makeBook({ id: "a", completedAt: new Date("2026-03-01"), manualCompletionState: "unread" }),
            makeBook({ id: "b", completedAt: new Date("2026-03-01"), manualCompletionState: "read" }),
        ];
        expect(countBooksReadThisYear(books, 2026)).toBe(1);
    });

    it("ignores books without completedAt or lastReadAt", () => {
        const books = [
            makeBook({ id: "a", progress: 1.0 }),
            makeBook({ id: "b", progress: 0.99 }),
            makeBook({ id: "c" }),
        ];
        expect(countBooksReadThisYear(books, 2026)).toBe(0);
    });

    it("counts books completed by reading with lastReadAt when completedAt is missing", () => {
        const books = [
            makeBook({ id: "a", progress: 1.0, lastReadAt: new Date("2026-05-10") }),
            makeBook({ id: "b", progress: 0.99, lastReadAt: new Date("2026-06-20") }),
            makeBook({ id: "c", progress: 0.99, lastReadAt: new Date("2025-11-15") }),
            makeBook({ id: "d", progress: 1.0, lastReadAt: new Date("2026-05-10"), manualCompletionState: "unread" }),
            makeBook({ id: "e", progress: 0.5, lastReadAt: new Date("2026-05-10") }),
        ];
        expect(countBooksReadThisYear(books, 2026)).toBe(2);
        expect(countBooksReadThisYear(books, 2025)).toBe(1);
    });

    it("does not count books from other years", () => {
        const books = [makeBook({ id: "a", completedAt: new Date("2024-06-01") })];
        expect(countBooksReadThisYear(books, 2026)).toBe(0);
    });

    it("handles invalid dates", () => {
        const books = [makeBook({ id: "a", completedAt: "not-a-date" as any })];
        expect(countBooksReadThisYear(books, 2026)).toBe(0);
    });
});

describe("isBookCompleted", () => {
    it("true when manual read", () => {
        expect(isBookCompleted(makeBook({ manualCompletionState: "read" }))).toBe(true);
    });
    it("false when manual unread despite completedAt", () => {
        expect(isBookCompleted(makeBook({ completedAt: new Date(), manualCompletionState: "unread" }))).toBe(false);
    });
    it("true from completedAt", () => {
        expect(isBookCompleted(makeBook({ completedAt: new Date() }))).toBe(true);
    });
    it("true from progress", () => {
        expect(isBookCompleted(makeBook({ progress: 1.0 }))).toBe(true);
        expect(isBookCompleted(makeBook({ progress: 0.99 }))).toBe(true);
        expect(isBookCompleted(makeBook({ progress: 0.5 }))).toBe(false);
    });
});

describe("calculateCurrentStreak", () => {
    const ref = new Date("2026-11-18T12:00:00");

    it("returns 0 for empty or undefined activity", () => {
        expect(calculateCurrentStreak(undefined, ref)).toBe(0);
        expect(calculateCurrentStreak([], ref)).toBe(0);
    });

    it("returns 1 when only read today", () => {
        const act: DailyReadingActivity[] = [{ date: "2026-11-18", minutes: 15, booksRead: ["b1"] }];
        expect(calculateCurrentStreak(act, ref)).toBe(1);
    });

    it("returns 1 when read yesterday and not read yet today (active streak)", () => {
        const act: DailyReadingActivity[] = [{ date: "2026-11-17", minutes: 20, booksRead: ["b1"] }];
        expect(calculateCurrentStreak(act, ref)).toBe(1);
    });

    it("returns 0 when missed both today and yesterday", () => {
        const act: DailyReadingActivity[] = [{ date: "2026-11-16", minutes: 30, booksRead: ["b1"] }];
        expect(calculateCurrentStreak(act, ref)).toBe(0);
    });

    it("calculates 12 consecutive days up to today", () => {
        const act: DailyReadingActivity[] = [];
        for (let i = 11; i >= 0; i--) {
            act.push({
                date: localDateKey(addLocalDays(ref, -i)),
                minutes: 20,
                booksRead: ["b1"],
            });
        }
        expect(calculateCurrentStreak(act, ref)).toBe(12);
    });

    it("calculates 12 consecutive days up to yesterday before reading today", () => {
        const act: DailyReadingActivity[] = [];
        for (let i = 12; i >= 1; i--) {
            act.push({
                date: localDateKey(addLocalDays(ref, -i)),
                minutes: 20,
                booksRead: ["b1"],
            });
        }
        expect(calculateCurrentStreak(act, ref)).toBe(12);
    });

    it("does not break streak when duplicate dates exist in dailyActivity", () => {
        const act: DailyReadingActivity[] = [];
        for (let i = 11; i >= 0; i--) {
            act.push({
                date: localDateKey(addLocalDays(ref, -i)),
                minutes: 20,
                booksRead: ["b1"],
            });
        }
        // Add duplicate entries for today and yesterday
        act.push({ date: "2026-11-18", minutes: 10, booksRead: ["b2"] });
        act.push({ date: "2026-11-17", minutes: 5, booksRead: ["b2"] });

        expect(calculateCurrentStreak(act, ref)).toBe(12);
    });

    it("ignores entries with 0 or negative minutes", () => {
        const act: DailyReadingActivity[] = [
            { date: "2026-11-18", minutes: 15, booksRead: ["b1"] },
            { date: "2026-11-17", minutes: 0, booksRead: [] },
            { date: "2026-11-16", minutes: 20, booksRead: ["b1"] },
        ];
        // 2026-11-17 has 0 minutes, so it is a gap
        expect(calculateCurrentStreak(act, ref)).toBe(1);
    });

    it("does not count sub-minute accidental opens as reading days", () => {
        const act: DailyReadingActivity[] = [
            { date: "2026-11-18", minutes: 0.4, booksRead: ["b1"] },
            { date: "2026-11-17", minutes: 20, booksRead: ["b1"] },
        ];
        expect(calculateCurrentStreak(act, ref)).toBe(1);
        expect(calculateLongestStreak(act)).toBe(1);
        expect(calculateCurrentStreak([
            { date: "2026-11-18", minutes: 1, booksRead: ["b1"] },
            { date: "2026-11-17", minutes: 20, booksRead: ["b1"] },
        ], ref)).toBe(2);
    });

    it("works across month and year boundaries", () => {
        const newYearRef = new Date("2027-01-03T12:00:00");
        const act: DailyReadingActivity[] = [
            { date: "2027-01-03", minutes: 10, booksRead: [] },
            { date: "2027-01-02", minutes: 10, booksRead: [] },
            { date: "2027-01-01", minutes: 10, booksRead: [] },
            { date: "2026-12-31", minutes: 10, booksRead: [] },
            { date: "2026-12-30", minutes: 10, booksRead: [] },
        ];
        expect(calculateCurrentStreak(act, newYearRef)).toBe(5);
    });
});

describe("calculateLongestStreak", () => {
    it("returns 0 for empty or undefined activity", () => {
        expect(calculateLongestStreak(undefined)).toBe(0);
        expect(calculateLongestStreak([])).toBe(0);
    });

    it("finds the longest consecutive block across gaps", () => {
        const act: DailyReadingActivity[] = [
            // Block 1: 3 days
            { date: "2026-09-01", minutes: 10, booksRead: [] },
            { date: "2026-09-02", minutes: 10, booksRead: [] },
            { date: "2026-09-03", minutes: 10, booksRead: [] },
            // Gap on 09-04
            // Block 2: 12 days
            { date: "2026-09-05", minutes: 10, booksRead: [] },
            { date: "2026-09-06", minutes: 10, booksRead: [] },
            { date: "2026-09-07", minutes: 10, booksRead: [] },
            { date: "2026-09-08", minutes: 10, booksRead: [] },
            { date: "2026-09-09", minutes: 10, booksRead: [] },
            { date: "2026-09-10", minutes: 10, booksRead: [] },
            { date: "2026-09-11", minutes: 10, booksRead: [] },
            { date: "2026-09-12", minutes: 10, booksRead: [] },
            { date: "2026-09-13", minutes: 10, booksRead: [] },
            { date: "2026-09-14", minutes: 10, booksRead: [] },
            { date: "2026-09-15", minutes: 10, booksRead: [] },
            { date: "2026-09-16", minutes: 10, booksRead: [] },
            // Gap
            // Block 3: 2 days
            { date: "2026-09-20", minutes: 10, booksRead: [] },
            { date: "2026-09-21", minutes: 10, booksRead: [] },
        ];
        expect(calculateLongestStreak(act)).toBe(12);
    });
});
