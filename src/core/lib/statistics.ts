import type { Book, DailyReadingActivity } from "../types";
import { addLocalDays, localDateKey } from "./date-keys";

export function isBookCompleted(book: Book): boolean {
    if (book.manualCompletionState === "read") return true;
    if (book.manualCompletionState === "unread") return false;
    return !!book.completedAt || book.progress >= 0.99;
}

export function countBooksReadThisYear(books: Book[], year = new Date().getFullYear()): number {
    return books.filter((book) => {
        if (!isBookCompleted(book)) return false;
        const dateVal = book.completedAt || book.lastReadAt;
        if (!dateVal) return false;
        const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
        if (Number.isNaN(d.getTime())) return false;
        return d.getFullYear() === year;
    }).length;
}

/**
 * Minimum active reading in a day for it to count toward a streak.
 * A brief accidental reader open or a sub-minute blip records time but does
 * not extend the streak.
 */
export const MIN_STREAK_MINUTES = 1;

function isStreakDay(entry: DailyReadingActivity | undefined): boolean {
    return !!entry && typeof entry.date === "string" && Number.isFinite(entry.minutes) && entry.minutes >= MIN_STREAK_MINUTES;
}

/**
 * Calculates the current consecutive reading streak in calendar days.
 *
 * Uses calendar day keys ("YYYY-MM-DD") via localDateKey/addLocalDays, making it
 * immune to Daylight Saving Time shifts, sub-second offsets, and array order.
 * If the user has read today, streak is anchored at today.
 * If the user has not read yet today, but read yesterday, streak is anchored at yesterday
 * (keeping the streak active until today ends).
 * If neither today nor yesterday has recorded reading time, the streak is broken (0).
 */
export function calculateCurrentStreak(
    dailyActivity: DailyReadingActivity[] | undefined,
    referenceDate: Date = new Date(),
): number {
    if (!dailyActivity || dailyActivity.length === 0) return 0;

    const activeDates = new Set<string>();
    for (const a of dailyActivity) {
        if (isStreakDay(a)) {
            activeDates.add(a.date);
        }
    }
    if (activeDates.size === 0) return 0;

    const todayStr = localDateKey(referenceDate);
    const yesterdayStr = localDateKey(addLocalDays(referenceDate, -1));

    let cursor: Date;
    if (activeDates.has(todayStr)) {
        cursor = referenceDate;
    } else if (activeDates.has(yesterdayStr)) {
        cursor = addLocalDays(referenceDate, -1);
    } else {
        return 0;
    }

    let streak = 0;
    while (activeDates.has(localDateKey(cursor))) {
        streak++;
        cursor = addLocalDays(cursor, -1);
    }
    return streak;
}

/**
 * Calculates the all-time longest consecutive reading streak in calendar days
 * from historical daily activity.
 */
export function calculateLongestStreak(
    dailyActivity: DailyReadingActivity[] | undefined,
): number {
    if (!dailyActivity || dailyActivity.length === 0) return 0;

    const activeDates = new Set<string>();
    for (const a of dailyActivity) {
        if (isStreakDay(a)) {
            activeDates.add(a.date);
        }
    }
    if (activeDates.size === 0) return 0;

    const sortedDates = [...activeDates].sort();
    let maxStreak = 0;
    let currentRun = 0;
    let expectedNext = "";

    for (const dateStr of sortedDates) {
        if (dateStr === expectedNext) {
            currentRun++;
        } else {
            currentRun = 1;
        }
        if (currentRun > maxStreak) {
            maxStreak = currentRun;
        }
        const [y, m, d] = dateStr.split("-").map(Number);
        const nextDate = addLocalDays(new Date(y, m - 1, d), 1);
        expectedNext = localDateKey(nextDate);
    }
    return maxStreak;
}

