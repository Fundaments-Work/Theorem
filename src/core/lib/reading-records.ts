import { useSettingsStore } from "../store";
import { isTauri } from "./env";
import { sqliteGetReadingSessions, sqliteRecordReadingChunk } from "./sqlite-storage";
import { addLocalDays, localDateKey } from "./date-keys";
import { calculateCurrentStreak, calculateLongestStreak } from "./statistics";
import type { DailyReadingActivity } from "../types";

let flushing: Promise<void> | undefined;

/** Outbox is device-local persisted state; it is never included in reading_stats sync. */
export function queueReadingChunk(date: string, minutes: number, bookId: string): void {
    if (!isTauri()) return;
    const chunkId = `chunk:${crypto.randomUUID()}`;
    useSettingsStore.setState(state => ({ readingOutbox: { ...state.readingOutbox, [chunkId]: { date, minutes, bookId } } }));
    void flushReadingOutbox().catch(error => console.error("[reading] Could not save reading time; retained for retry", error));
}

export function flushReadingOutbox(): Promise<void> {
    if (!isTauri()) return Promise.resolve();
    return flushing ??= (async () => {
        while (true) {
            const entry = Object.entries(useSettingsStore.getState().readingOutbox)[0];
            if (!entry) return;
            const [id, chunk] = entry;
            await sqliteRecordReadingChunk(id, chunk.date, chunk.minutes, chunk.bookId);
            useSettingsStore.setState(state => {
                const remaining = { ...state.readingOutbox };
                delete remaining[id];
                return { readingOutbox: remaining };
            });
        }
    })().finally(() => { flushing = undefined; });
}

/**
 * Reconciles durable SQLite reading_sessions into dailyActivity if any dates were lost
 * (e.g. from an older slice truncation) and recomputes streak.
 */
export async function reconcileReadingActivityFromSqlite(): Promise<void> {
    if (!isTauri()) return;
    try {
        const cutoff = addLocalDays(new Date(), -90);
        const cutoffStr = localDateKey(cutoff);
        const sessions = await sqliteGetReadingSessions(cutoffStr);
        if (!sessions || sessions.length === 0) return;

        const currentStats = useSettingsStore.getState().stats;
        const activityMap = new Map<string, DailyReadingActivity>();
        for (const act of currentStats.dailyActivity || []) {
            if (act && typeof act.date === "string") {
                activityMap.set(act.date, { ...act });
            }
        }

        let addedMissingDate = false;
        for (const s of sessions) {
            if (!s.sessionDate || s.minutes <= 0) continue;
            const existing = activityMap.get(s.sessionDate);
            if (!existing) {
                activityMap.set(s.sessionDate, {
                    date: s.sessionDate,
                    minutes: s.minutes,
                    booksRead: s.bookId ? [s.bookId] : [],
                });
                addedMissingDate = true;
            }
        }

        if (addedMissingDate) {
            const cutoff365 = localDateKey(addLocalDays(new Date(), -365));
            const merged = [...activityMap.values()]
                .filter(a => a.date >= cutoff365)
                .sort((a, b) => a.date.localeCompare(b.date));
            const currentStreak = calculateCurrentStreak(merged);
            const longestStreak = Math.max(
                currentStats.longestStreak || 0,
                calculateLongestStreak(merged),
            );
            useSettingsStore.getState().updateStats({
                dailyActivity: merged,
                currentStreak,
                longestStreak,
            });
        }
    } catch (e) {
        if (import.meta.env.DEV) {
            console.error("[reading] Failed to reconcile reading activity from SQLite", e);
        }
    }
}

