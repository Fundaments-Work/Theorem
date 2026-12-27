import { addLocalDays, localDateKey } from "../lib/date-keys";
import { calculateCurrentStreak, calculateLongestStreak } from "../lib/statistics";
import { DEFAULT_KNAP_TEMPLATE } from "../lib/knap-default-template";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { applyAppTheme, applyReaderStyles, initReaderStyles } from "../lib/design-tokens";
import { deferredJsonStorage, memoizePartialize } from "../lib/persist-storage";
import { scheduleMutationSync } from "../lib/sync-orchestrator";
import type {
    AppSettings,
    DailyReadingActivity,
    ReaderSettings,
    ReadingStats,
    TtsSettings,
    VocabularySettings,
} from "../types";

const defaultReaderSettings: ReaderSettings = {
    theme: "dark",
    fontFamily: "original",
    fontSize: 18,
    lineHeight: 1.6,
    letterSpacing: 0,
    paragraphSpacing: 1,
    textAlign: "left",
    hyphenation: false,
    margins: 10,
    flow: "paged",
    layout: "auto",
    brightness: 100,
    fullscreen: false,
    pageAnimation: "slide",
    toolbarAutoHide: false,
    autoHideDelay: 5,
    zoom: 100,
    wordSpacing: 0,
    forcePublisherStyles: false,
    prefetchDistance: 1,
    enableAnimations: false,
    virtualScrolling: false,
};

const defaultVocabularySettings: VocabularySettings = {
    vocabularyEnabled: true,
    showPronunciation: true,
    playPronunciationAudio: false,
};

const defaultVaultSettings: AppSettings["vault"] = {
    enabled: false,
    vaultPath: "",
    autoExportHighlights: true,
    highlightsFileName: "Books",
    vocabularyFileName: "Vocabulary.md",
    exportPreset: "obsidian",
    customTemplate: DEFAULT_KNAP_TEMPLATE,
    highlightGrouping: "by_chapter",
};

const defaultDeviceSyncSettings: AppSettings["deviceSync"] = {
    deviceId: "",
    deviceName: "",
    pairedDevices: [],
    syncOnConnect: true,
    autoSyncEnabled: true,
};

const defaultTtsSettings: TtsSettings = {
    enabled: true,
    voice: "af_bella",
    speed: 1.0,
};

const DEFAULT_ACCENT_COLOR = "#c6f135";

const defaultAppSettings: AppSettings = {
    sidebarCollapsed: false,
    libraryViewMode: "grid",
    librarySortBy: "lastRead",
    librarySortOrder: "desc",
    scanFolders: [],
    cacheSize: 500,
    theme: "dark",
    accentColor: DEFAULT_ACCENT_COLOR,
    readerSettings: defaultReaderSettings,
    vocabulary: defaultVocabularySettings,
    tts: defaultTtsSettings,
    vault: defaultVaultSettings,
    deviceSync: defaultDeviceSyncSettings,
    cli: { enabled: false },
    hasCompletedOnboarding: false,
    showDailyHighlight: false,
    speedReadEnabled: false,
    goalNotifications: true,
    dailyReminderTime: "20:00",
    syncNotifications: true,
    rssRetentionDays: 30,
    rssKeepUnread: true,
};

const defaultReadingStats: ReadingStats = {
    totalReadingTime: 0,
    booksCompleted: 0,
    averageReadingSpeed: 200,
    currentStreak: 0,
    longestStreak: 0,
    dailyGoal: 30,
    yearlyBookGoal: 24,
    booksReadThisYear: 0,
    dailyActivity: [],
    lastGoalNotifiedDate: undefined,
    lastDailyReminderDate: undefined,
};

interface NavigationVisibility {
    showDiscover: boolean;
    showFeeds: boolean;
}

interface SettingsStore extends NavigationVisibility {
    updateNavigationVisibility: (updates: Partial<NavigationVisibility>) => void;
    readingSetupStep: number;
    rhythmOutbox: Record<string, {date: string; source: string; seconds: number}>;
    readingOutbox: Record<string, { date: string; minutes: number; bookId: string }>;
    settings: AppSettings;
    stats: ReadingStats;
    
    settingsLastModifiedAt: string;

    updateSettings: (updates: Partial<AppSettings>) => void;
    updateReaderSettings: (updates: Partial<ReaderSettings>) => void;
    updateVocabularySettings: (updates: Partial<VocabularySettings>) => void;
    updateTtsSettings: (updates: Partial<TtsSettings>) => void;
    updateStats: (updates: Partial<ReadingStats>) => void;
    resetSettings: () => void;
    resetReaderSettings: () => void;
}

export const useSettingsStore = create<SettingsStore>()(
    persist(
        (set, get) => ({
            showDiscover: true,
            showFeeds: true,
            updateNavigationVisibility: (updates) => {
                set(updates);
            },
            readingSetupStep: 0,
            rhythmOutbox: {},
            readingOutbox: {},
            settings: defaultAppSettings,
            stats: defaultReadingStats,
            settingsLastModifiedAt: new Date(0).toISOString(),

            updateSettings: (updates) => {
                const needsThemeApply = "theme" in updates || "accentColor" in updates;
                if (needsThemeApply) {
                    const resolved = { ...get().settings, ...updates };
                    applyAppTheme(resolved.theme, resolved.accentColor);
                }

                set((state) => ({
                    settings: { ...state.settings, ...updates },
                    settingsLastModifiedAt: new Date().toISOString(),
                }));
                scheduleMutationSync();
            },

            updateReaderSettings: (updates) => {
                const newSettings = { ...get().settings.readerSettings, ...updates };

                applyReaderStyles(newSettings);

                set((state) => ({
                    settings: {
                        ...state.settings,
                        readerSettings: newSettings,
                    },
                    settingsLastModifiedAt: new Date().toISOString(),
                }));
                scheduleMutationSync();
            },

            updateVocabularySettings: (updates) => {
                set((state) => ({
                    settings: {
                        ...state.settings,
                        vocabulary: {
                            ...state.settings.vocabulary,
                            ...updates,
                        },
                    },
                    settingsLastModifiedAt: new Date().toISOString(),
                }));
                scheduleMutationSync();
            },

            updateTtsSettings: (updates) => {
                set((state) => ({
                    settings: {
                        ...state.settings,
                        tts: {
                            ...state.settings.tts,
                            ...updates,
                        },
                    },
                    settingsLastModifiedAt: new Date().toISOString(),
                }));
                scheduleMutationSync();
            },

            updateStats: (updates) => {
                set((state) => ({
                    stats: { ...state.stats, ...updates },
                }));
                scheduleMutationSync("reading");
            },

            resetSettings: () => {
                applyAppTheme(defaultAppSettings.theme, defaultAppSettings.accentColor);
                applyReaderStyles(defaultReaderSettings);
                set({
                    settings: defaultAppSettings,
                    showDiscover: true,
                    showFeeds: true,
                    settingsLastModifiedAt: new Date().toISOString(),
                });
                scheduleMutationSync();
            },

            resetReaderSettings: () => {
                applyReaderStyles(defaultReaderSettings);

                set((state) => ({
                    settings: {
                        ...state.settings,
                        readerSettings: defaultReaderSettings,
                    },
                    settingsLastModifiedAt: new Date().toISOString(),
                }));
                scheduleMutationSync();
            },
        }),
        {
            name: "theorem-settings",
            version: 15,
            storage: deferredJsonStorage,
            partialize: memoizePartialize(
                (state) => [state.showDiscover, state.showFeeds, state.settings, state.stats, state.settingsLastModifiedAt, state.readingSetupStep, state.readingOutbox, state.rhythmOutbox],
                (state) => ({
                    showDiscover: state.showDiscover,
                    showFeeds: state.showFeeds,
                    readingSetupStep: state.readingSetupStep,
                    rhythmOutbox: state.rhythmOutbox,
                    readingOutbox: state.readingOutbox,
                    settings: state.settings,
                    stats: state.stats,
                    settingsLastModifiedAt: state.settingsLastModifiedAt,
                }),
            ),
            migrate: (persistedState, version) => {
                const state = (
                    typeof persistedState === "object" && persistedState !== null
                        ? persistedState
                        : {}
                ) as any;

                if (version < 15) {
                    state.showDiscover = typeof state.showDiscover === "boolean" ? state.showDiscover : true;
                    state.showFeeds = typeof state.showFeeds === "boolean" ? state.showFeeds : true;
                }

                if (version < 14) { state.readingSetupStep = 0; state.readingOutbox = {}; state.rhythmOutbox = {}; }
                if (version < 14 && state.settings) {
                    state.settings.hideReadingMotivation ??= false;
                }

                if (version === 0 || !version) {
                    if (state.settings && state.settings.learning && !state.settings.vocabulary) {
                        state.settings.vocabulary = state.settings.learning;
                        delete state.settings.learning;
                    }

                    if (state.settings && !state.settings.vocabulary) {
                        state.settings.vocabulary = defaultVocabularySettings;
                    }
                }

                if (!version || version < 4) {
                    if (state.settings && !state.settings.tts) {
                        state.settings.tts = defaultTtsSettings;
                    }
                }

                if (version < 5) {
                    if (state.settings?.tts && state.settings.tts.speed === undefined) {
                        state.settings.tts.speed = defaultTtsSettings.speed;
                    }
                }

                if (version < 6) {
                    if (state.settings?.tts && state.settings.tts.enabled === undefined) {
                        state.settings.tts.enabled = defaultTtsSettings.enabled;
                    }
                }

                if (version < 7) {
                    if (state.settings && !state.settings.accentColor) {
                        state.settings.accentColor = DEFAULT_ACCENT_COLOR;
                    }
                }

                if (version < 8) {
                    if (state.settings && state.settings.showDailyHighlight === undefined) {
                        state.settings.showDailyHighlight = true;
                    }
                }

                if (version < 9) {
                    if (state.settings && state.settings.speedReadEnabled === undefined) {
                        state.settings.speedReadEnabled = true;
                    }
                }

                if (version < 10) {
                    if (state.settings) {
                        if (state.settings.goalNotifications === undefined) {
                            state.settings.goalNotifications = true;
                        }
                        if (state.settings.dailyReminderTime === undefined) {
                            state.settings.dailyReminderTime = "20:00";
                        }
                        if (state.settings.syncNotifications === undefined) {
                            state.settings.syncNotifications = true;
                        }
                    }
                }

                if (version < 11) {
                    if (state.settings && state.settings.cli === undefined) {
                        state.settings.cli = { enabled: false };
                    }
                }

                if (version < 12) {
                    if (state.settings?.tts && state.settings.tts.enabled === undefined) {
                        state.settings.tts.enabled = true;
                    }
                    if (state.settings?.deviceSync) {
                        if (state.settings.deviceSync.autoSyncEnabled === undefined) {
                            state.settings.deviceSync.autoSyncEnabled = true;
                        }
                        if (state.settings.deviceSync.syncOnConnect === undefined) {
                            state.settings.deviceSync.syncOnConnect = true;
                        }
                    }
                }

                // Move users still on the old black default to the Fundaments.work lime.
                // Anyone who picked an accent keeps it.
                if (version < 13 && state.settings?.accentColor === "#000000") {
                    state.settings.accentColor = DEFAULT_ACCENT_COLOR;
                }

                // "series" was removed from the library sort options; fall back to the
                // default rather than persisting a value the UI can no longer select.
                if (state.settings?.librarySortBy === "series") {
                    state.settings.librarySortBy = defaultAppSettings.librarySortBy;
                }

                if (!state.settings) {
                    state.settings = {
                        ...defaultAppSettings,
                        readerSettings: { ...defaultReaderSettings },
                        vocabulary: { ...defaultVocabularySettings },
                        tts: { ...defaultTtsSettings },
                        vault: { ...defaultVaultSettings },
                    };
                } else {
                    state.settings = {
                        ...defaultAppSettings,
                        ...state.settings,
                        readerSettings: {
                            ...defaultReaderSettings,
                            ...(state.settings.readerSettings || {}),
                        },
                        vocabulary: {
                            ...defaultVocabularySettings,
                            ...(state.settings.vocabulary || {}),
                        },
                        tts: {
                            ...defaultTtsSettings,
                            ...(state.settings.tts || {}),
                        },
                        vault: {
                            ...defaultVaultSettings,
                            ...(state.settings.vault || {}),
                        },
                        deviceSync: {
                            ...defaultDeviceSyncSettings,
                            ...(state.settings.deviceSync || {}),
                        },
                    };
                }

                if (!state.stats) {
                    state.stats = {
                        ...defaultReadingStats,
                        dailyActivity: [...defaultReadingStats.dailyActivity],
                    };
                } else if (!Array.isArray(state.stats.dailyActivity)) {
                    state.stats.dailyActivity = [];
                }

                if (!state.settingsLastModifiedAt) {
                    state.settingsLastModifiedAt = new Date(0).toISOString();
                }

                return state;
            },
            onRehydrateStorage: () => (state) => {
                if (state?.settings) {
                    if (state.settings.readerSettings) {
                        initReaderStyles(state.settings.readerSettings);
                    }
                    applyAppTheme(state.settings.theme, state.settings.accentColor);
                }

                if (state && !state.settings.vocabulary) {
                    state.settings.vocabulary = defaultVocabularySettings;
                } else if (state?.settings.vocabulary) {
                    state.settings.vocabulary = {
                        ...defaultVocabularySettings,
                        ...state.settings.vocabulary,
                    };
                }

                if (state && !state.settings.tts) {
                    state.settings.tts = defaultTtsSettings;
                } else if (state?.settings.tts) {
                    state.settings.tts = {
                        ...defaultTtsSettings,
                        ...state.settings.tts,
                    };
                }

                if (state && !state.settings.vault) {
                    state.settings.vault = defaultVaultSettings;
                } else if (state?.settings.vault) {
                    state.settings.vault = {
                        ...defaultVaultSettings,
                        ...state.settings.vault,
                    };
                    if (state.settings.vault.highlightsFileName === "theorem-highlights" || state.settings.vault.highlightsFileName === "theorem-highlights.md") {
                        state.settings.vault.highlightsFileName = "Books";
                    }
                    if (state.settings.vault.vocabularyFileName === "theorem-vocabulary.md" || state.settings.vault.vocabularyFileName === "theorem-vocabulary") {
                        state.settings.vault.vocabularyFileName = "Vocabulary.md";
                    }
                    if (!state.settings.vault.exportPreset) {
                        state.settings.vault.exportPreset = "obsidian";
                    }
                    if (!state.settings.vault.customTemplate) {
                        state.settings.vault.customTemplate = DEFAULT_KNAP_TEMPLATE;
                    }
                }

                if (state && !state.settings.deviceSync) {
                    state.settings.deviceSync = defaultDeviceSyncSettings;
                } else if (state?.settings.deviceSync) {
                    state.settings.deviceSync = {
                        ...defaultDeviceSyncSettings,
                        ...state.settings.deviceSync,
                    };
                }

                if (state && !state.stats.dailyActivity) {
                    state.stats.dailyActivity = [];
                }

                if (state?.stats?.dailyActivity && state.stats.dailyActivity.length > 0) {
                    const activityMap = new Map<string, DailyReadingActivity>();
                    for (const entry of state.stats.dailyActivity) {
                        if (!entry || typeof entry.date !== "string") continue;
                        const existing = activityMap.get(entry.date);
                        if (existing) {
                            activityMap.set(entry.date, {
                                date: entry.date,
                                minutes: existing.minutes + (entry.minutes || 0),
                                booksRead: [...new Set([...existing.booksRead, ...(entry.booksRead || [])])],
                            });
                        } else {
                            activityMap.set(entry.date, {
                                date: entry.date,
                                minutes: entry.minutes || 0,
                                booksRead: Array.isArray(entry.booksRead) ? [...entry.booksRead] : [],
                            });
                        }
                    }
                    const cutoff = addLocalDays(new Date(), -365);
                    const cutoffStr = localDateKey(cutoff);
                    const cleanedActivity = [...activityMap.values()]
                        .filter((d: { date: string }) => d.date >= cutoffStr)
                        .sort((a, b) => a.date.localeCompare(b.date));

                    state.stats.dailyActivity = cleanedActivity;
                    state.stats.currentStreak = calculateCurrentStreak(cleanedActivity);
                    state.stats.longestStreak = Math.max(
                        state.stats.longestStreak || 0,
                        calculateLongestStreak(cleanedActivity),
                    );
                }
            },
        }
    )
);
