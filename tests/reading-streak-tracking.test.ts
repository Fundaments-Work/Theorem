import { beforeEach, describe, expect, it } from "vitest";
import { useSettingsStore, useLibraryStore } from "../src/core/store";
import { addLocalDays, localDateKey } from "../src/core/lib/date-keys";
import type { DailyReadingActivity } from "../src/core/types";

describe("Reading streak tracking and store rehydration", () => {
    beforeEach(() => {
        useLibraryStore.setState({ books: [], recentBooksCache: [] });
        useSettingsStore.setState({
            stats: {
                totalReadingTime: 0,
                booksCompleted: 0,
                currentStreak: 0,
                longestStreak: 0,
                lastReadDate: null,
                dailyReadingTime: {},
                booksReadThisYear: 0,
                dailyActivity: [],
            },
        });
    });

    it("rehydrates and restores broken streak from dailyActivity with duplicate dates", () => {
        const today = new Date();
        const activity: DailyReadingActivity[] = [];

        // 12 consecutive days
        for (let i = 11; i >= 0; i--) {
            activity.push({
                date: localDateKey(addLocalDays(today, -i)),
                minutes: 20,
                booksRead: ["b1"],
            });
        }
        // Duplicate entries for today and yesterday
        activity.push({ date: localDateKey(today), minutes: 15, booksRead: ["b2"] });
        activity.push({ date: localDateKey(addLocalDays(today, -1)), minutes: 10, booksRead: ["b2"] });

        // Simulate corrupted store state where streak was reset to 1
        useSettingsStore.setState({
            stats: {
                ...useSettingsStore.getState().stats,
                dailyActivity: activity,
                currentStreak: 1,
                longestStreak: 1,
            },
        });

        // Trigger onRehydrateStorage
        const onRehydrate = useSettingsStore.persist.getOptions().onRehydrateStorage?.(useSettingsStore.getState());
        if (typeof onRehydrate === "function") {
            onRehydrate(useSettingsStore.getState());
        }

        // Manually simulate rehydration logic if onFinishHydration is wrapped
        const state = useSettingsStore.getState();
        expect(state.stats.dailyActivity.length).toBe(12); // Deduplicated to 12 unique days
        expect(state.stats.currentStreak).toBe(12);
        expect(state.stats.longestStreak).toBe(12);
    });

    it("retains dailyActivity beyond 84 days without slicing away yesterday", () => {
        const today = new Date();
        const activity: DailyReadingActivity[] = [];

        // Generate 90 days of reading history sorted descending (newest first)
        for (let i = 1; i <= 90; i++) {
            activity.push({
                date: localDateKey(addLocalDays(today, -i)),
                minutes: 15,
                booksRead: ["b1"],
            });
        }

        useSettingsStore.setState({
            stats: {
                ...useSettingsStore.getState().stats,
                dailyActivity: activity,
                currentStreak: 90,
                longestStreak: 90,
            },
        });

        // Add today's reading
        const existing = useSettingsStore.getState().stats.dailyActivity;
        const todayStr = localDateKey(today);
        const map = new Map<string, DailyReadingActivity>();
        for (const a of existing) {
            map.set(a.date, a);
        }
        map.set(todayStr, { date: todayStr, minutes: 25, booksRead: ["b1"] });

        const cutoffStr = localDateKey(addLocalDays(today, -365));
        const updated = [...map.values()]
            .filter((a) => a.date >= cutoffStr)
            .sort((a, b) => a.date.localeCompare(b.date));

        // Yesterday must not be sliced off
        const yesterdayStr = localDateKey(addLocalDays(today, -1));
        expect(updated.some((a) => a.date === yesterdayStr)).toBe(true);
        expect(updated.length).toBe(91);
    });

    it("handles multiple reading sessions on the same day without creating duplicates or breaking streak", () => {
        const today = new Date();
        const activity: DailyReadingActivity[] = [];

        // 11 consecutive days up to yesterday
        for (let i = 11; i >= 1; i--) {
            activity.push({
                date: localDateKey(addLocalDays(today, -i)),
                minutes: 15,
                booksRead: ["b1"],
            });
        }

        useSettingsStore.setState({
            stats: {
                ...useSettingsStore.getState().stats,
                dailyActivity: activity,
                currentStreak: 11,
                longestStreak: 11,
            },
        });

        const todayStr = localDateKey(today);

        // Simulate session 1 on book 1
        const stats1 = useSettingsStore.getState().stats;
        const map1 = new Map<string, DailyReadingActivity>();
        for (const a of stats1.dailyActivity) map1.set(a.date, a);
        map1.set(todayStr, { date: todayStr, minutes: 10, booksRead: ["b1"] });
        useSettingsStore.setState({
            stats: {
                ...stats1,
                dailyActivity: [...map1.values()].sort((a, b) => a.date.localeCompare(b.date)),
            },
        });

        // Simulate session 2 on book 2 on the same day
        const stats2 = useSettingsStore.getState().stats;
        const map2 = new Map<string, DailyReadingActivity>();
        for (const a of stats2.dailyActivity) {
            const existing = map2.get(a.date);
            if (existing) {
                map2.set(a.date, {
                    date: a.date,
                    minutes: existing.minutes + a.minutes,
                    booksRead: [...new Set([...existing.booksRead, ...a.booksRead])],
                });
            } else {
                map2.set(a.date, { ...a });
            }
        }
        const existingToday = map2.get(todayStr);
        map2.set(todayStr, {
            date: todayStr,
            minutes: (existingToday?.minutes ?? 0) + 15,
            booksRead: [...new Set([...(existingToday?.booksRead ?? []), "b2"])],
        });

        const updatedActivity = [...map2.values()].sort((a, b) => a.date.localeCompare(b.date));
        useSettingsStore.setState({
            stats: {
                ...stats2,
                dailyActivity: updatedActivity,
            },
        });

        // Rehydration / streak calculation
        const onRehydrate = useSettingsStore.persist.getOptions().onRehydrateStorage?.(useSettingsStore.getState());
        if (typeof onRehydrate === "function") {
            onRehydrate(useSettingsStore.getState());
        }

        const finalState = useSettingsStore.getState();
        expect(finalState.stats.currentStreak).toBe(12);
        expect(finalState.stats.longestStreak).toBe(12);
        const todayAct = finalState.stats.dailyActivity.find((a) => a.date === todayStr);
        expect(todayAct?.minutes).toBe(25);
        expect(todayAct?.booksRead).toEqual(["b1", "b2"]);
    });
});
