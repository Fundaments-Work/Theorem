import { WeeklyReadingGoal } from "./WeeklyReadingGoal";
import { useRef, useState, useEffect, memo, lazy, Suspense, type ChangeEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";
import { Button, PageHeader, Select, TextInput } from "../../ui";
import { cn, formatFileSize } from "../../core/lib/utils";
import { isMobile, isTauri, isTauriDesktop, isTauriMobile } from "../../core/lib/env";
import { requestNotificationPermission } from "../../core/lib/notifications";
import { refreshScheduledReminders } from "../reader/hooks/useDailyGoalReminder";
import { ReminderDeliveryNotice } from "./ReminderDeliveryNotice";
import { getAllShortcuts, formatShortcutKeys } from "../../core/lib/keyboard-shortcuts";
import { showOpenDirectoryDialog } from "../../core/lib/dialogs";
import { ConfirmDialog, AlertDialog } from "../../ui";
import { syncVaultMarkdownSnapshot, triggerVaultAutoSync } from "../../core/lib/vault-sync";
import type { VaultExportPreset, VaultHighlightGrouping } from "../../core/types";

import {
    useVocabularyStore,
    useLibraryStore,
    useRssStore,
    useSettingsStore,
    useUIStore,
} from "../../core/store";
import { clearAllApplicationStorage, getRssStorageStats } from "../../core/lib/storage-manager";
const DeviceSyncSection = lazy(() => import("./DeviceSync").then(m => ({ default: m.DeviceSyncSection })));
const CloudSyncSection = lazy(() => import("./CloudSyncSection").then(m => ({ default: m.CloudSyncSection })));
const NeuralVoiceSection = lazy(() => import("./NeuralVoiceSection").then(m => ({ default: m.NeuralVoiceSection })));
import { DictionaryDownloadModal } from "./DictionaryDownloadModal";
const KnapTemplateEditor = lazy(() => import("./KnapTemplateEditor").then(m => ({ default: m.KnapTemplateEditor })));
import { ACCENT_PRESET_COLORS } from "../../core/lib/design-tokens";
import { ExportLogsButton } from "./ExportLogsButton";
import { HELP_ACTION_CLASS } from "./help-action-styles";
import { ReleaseNotes } from "./ReleaseNotes";
import { BackupSection } from "./BackupSection";
import { LibraryFoldersSection } from "./LibraryFoldersSection";
import { MomoIcon } from "../../ui/MomoIcon";
import { BUY_ME_MOMO_URL } from "../../core/lib/support-prompt";
import { openExternalUrl } from "../../core/lib/open-external-url";
import {
    Database,
    RotateCcw,
    Trash2,
    AlertTriangle,
    ChevronRight,
    NotebookPen,
    BookOpen,
    Languages,
    Newspaper,
    Download,
    Globe,
    WifiOff,
    Sun,
    Target,
    AlertCircle,
    Keyboard,
    RefreshCw,
    Terminal,
    FolderOpen,
} from "lucide-react";

type SettingsTab = "general" | "dictionary" | "integrations" | "storage" | "shortcuts" | "about" | "help";
const SETTINGS_TAB_SESSION_KEY = "theorem-settings:active-tab";
const SETTINGS_FOCUS_SECTION_SESSION_KEY = "theorem-settings:focus-section";

type PersistableStore = {
    persist?: {
        clearStorage?: () => void | Promise<void>;
    };
};

interface SectionProps {
    title: string;
    description?: React.ReactNode;
    icon: React.ReactNode;
    children: React.ReactNode;
}

function Section({ title, description, icon, children }: SectionProps) {
    return (
        <section className="bg-[var(--color-surface)]">
            <div className="border-b border-[var(--color-border-subtle)] px-5 py-3">
                {icon && <span className="sr-only">{icon}</span>}
                <h2 className="font-sans text-[12px] text-[color:var(--color-text-primary)]">
                    {title}
                </h2>
                {description && (
                    <p className="mt-1 font-sans text-[11px] text-[color:var(--color-text-secondary)]">
                        {description}
                    </p>
                )}
            </div>
            <div className="px-5 py-4">{children}</div>
        </section>
    );
}

interface SettingRowProps {
    label: string;
    description?: React.ReactNode;
    htmlFor?: string;
    children: React.ReactNode;
}

function SettingRow({ label, description, htmlFor, children }: SettingRowProps) {
    return (
        <div className="grid gap-3 py-4 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
            <div className="w-full min-w-0 sm:flex-1 sm:pr-4">
                <label htmlFor={htmlFor} className="font-sans text-[12px] text-[color:var(--color-text-primary)]">
                    {label}
                </label>
                {description && (
                    <p className="mt-1 font-sans text-[11px] text-[color:var(--color-text-secondary)] [overflow-wrap:anywhere]">
                        {description}
                    </p>
                )}
            </div>
            <div className="w-full sm:w-auto sm:flex-shrink-0">{children}</div>
        </div>
    );
}

function normalizeHighlightsExportName(value: string): string {
    return value.replace(/\.md$/i, "").trim();
}

function Toggle({
    checked,
    onChange,
}: {
    checked: boolean;
    onChange: (checked: boolean) => void;
}) {
    return (
        <div className="inline-flex border border-[var(--color-border)] bg-[var(--color-surface)]">
            <button
                type="button"
                aria-pressed={checked}
                onClick={() => onChange(true)}
                className={cn(
                    "min-h-10 px-3 py-2 font-sans text-[11px] sm:min-h-0",
                    checked
                        ? "ui-selected"
                        : "text-[color:var(--color-text-secondary)]"
                )}
            >
                On
            </button>
            <button
                type="button"
                aria-pressed={!checked}
                onClick={() => onChange(false)}
                className={cn(
                    "min-h-10 border-l border-[var(--color-border)] px-3 py-2 font-sans text-[11px] sm:min-h-0",
                    !checked
                        ? "ui-selected"
                        : "text-[color:var(--color-text-secondary)]"
                )}
            >
                Off
            </button>
        </div>
    );
}

function ButtonSelect<T extends string>({
    options,
    value,
    onChange,
}: {
    options: { value: T; label: string }[];
    value: T;
    onChange: (value: T) => void;
}) {
    return (
        <div className="flex flex-wrap items-center gap-2">
            {options.map((opt) => (
                <button
                    key={opt.value}
                    type="button"
                    aria-pressed={value === opt.value}
                    onClick={() => onChange(opt.value)}
                    className={cn(
                        "min-h-10 border border-[var(--color-border)] px-3 py-2 font-sans text-[11px] transition-colors sm:min-h-0",
                        value === opt.value
                            ? "ui-selected"
                            : "bg-[var(--color-surface)] text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)]"
                    )}
                >
                    {opt.label}
                </button>
            ))}
        </div>
    );
}

const StorageTab = memo(function StorageTab({ onClearData }: { onClearData: () => void }) {
    const books = useLibraryStore((s) => s.books);
    const annotations = useLibraryStore((s) => s.annotations);
    const installedDictionaries = useVocabularyStore((s) => s.installedDictionaries);
    const clearCachedArticles = useRssStore((s) => s.clearCachedArticles);
    const [rssStats, setRssStats] = useState<{ articleCount: number; totalSize: number }>({ articleCount: 0, totalSize: 0 });
    const [confirmClearRss, setConfirmClearRss] = useState(false);

    useEffect(() => {
        getRssStorageStats().then(setRssStats);
    }, []);

    const downloadedBooks = books.filter((b) => !b.syncedWithoutFile);
    const syncOnlyCount = books.length - downloadedBooks.length;
    const totalStorage = downloadedBooks.reduce((acc, b) => acc + b.fileSize, 0);
    const offlineDictionarySize = installedDictionaries.reduce((acc, d) => acc + d.sizeBytes, 0);

    return (
        <div className="space-y-8">
            <Section
                title="Storage Usage"
                description="Manage your data and storage"
                icon={<Database className="w-5 h-5" />}
            >
                <div className="space-y-4">
                    <div className="flex items-center justify-between p-4 bg-[var(--color-surface-muted)]">
                        <div className="flex items-center gap-3">
                            <BookOpen className="w-5 h-5 text-[color:var(--color-text-muted)]" />
                            <div>
                                <p className="text-sm text-[color:var(--color-text-primary)]">Books</p>
                                <p className="text-xs text-[color:var(--color-text-muted)]">
                                    {downloadedBooks.length} {downloadedBooks.length === 1 ? "book" : "books"}
                                    {syncOnlyCount > 0 && <> • {syncOnlyCount} sync-only</>}
                                </p>
                                {syncOnlyCount > 0 && (
                                    <p className="text-xs text-[color:var(--color-text-muted)] mt-0.5">
                                        {syncOnlyCount} {syncOnlyCount === 1 ? "book is" : "books are"} synced from another device but not downloaded yet
                                    </p>
                                )}
                            </div>
                        </div>
                        <span className="text-sm text-[color:var(--color-text-primary)]">
                            {formatFileSize(totalStorage)}
                        </span>
                    </div>

                    <div className="flex items-center justify-between p-4 bg-[var(--color-surface-muted)]">
                        <div className="flex items-center gap-3">
                            <NotebookPen className="w-5 h-5 text-[color:var(--color-text-muted)]" />
                            <div>
                                <p className="text-sm text-[color:var(--color-text-primary)]">Highlights & Notes</p>
                                <p className="text-xs text-[color:var(--color-text-muted)]">
                                    {annotations.length} {annotations.length === 1 ? "annotation" : "annotations"}
                                </p>
                            </div>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 p-4 bg-[var(--color-surface-muted)]">
                        <div className="flex items-center gap-3">
                            <Newspaper className="w-5 h-5 text-[color:var(--color-text-muted)]" />
                            <div>
                                <p className="text-sm text-[color:var(--color-text-primary)]">RSS Articles</p>
                                <p className="text-xs text-[color:var(--color-text-muted)]">
                                    {rssStats.articleCount} {rssStats.articleCount === 1 ? "article" : "articles"} cached
                                </p>
                            </div>
                        </div>
                        <div className="flex items-center gap-3">
                            <span className="text-sm text-[color:var(--color-text-primary)]">
                                {formatFileSize(rssStats.totalSize)}
                            </span>
                            {rssStats.articleCount > 0 && (
                                confirmClearRss ? (
                                    <div className="flex items-center gap-1.5">
                                        <Button
                                            variant="danger"
                                            onClick={async () => {
                                                setConfirmClearRss(false);
                                                setRssStats({ articleCount: 0, totalSize: 0 });
                                                const removed = await clearCachedArticles({ includeSavedAndFavorites: true });
                                                const refreshed = await getRssStorageStats();
                                                setRssStats(refreshed);
                                                toast.success(`Cleared ${removed} cached ${removed === 1 ? "article" : "articles"}`);
                                            }}
                                            className="min-h-9 px-2.5 text-xs"
                                        >
                                            Confirm
                                        </Button>
                                        <Button
                                            variant="ghost"
                                            onClick={() => setConfirmClearRss(false)}
                                            className="min-h-9 px-2.5 text-xs"
                                        >
                                            Cancel
                                        </Button>
                                    </div>
                                ) : (
                                    <Button
                                        variant="ghost"
                                        onClick={() => setConfirmClearRss(true)}
                                        className="min-h-9 px-2.5 text-xs"
                                    >
                                        Clear Cache
                                    </Button>
                                )
                            )}
                        </div>
                    </div>

                    <div className="flex items-center justify-between p-4 bg-[var(--color-surface-muted)]">
                        <div className="flex items-center gap-3">
                            <Languages className="w-5 h-5 text-[color:var(--color-text-muted)]" />
                            <div>
                                <p className="text-sm text-[color:var(--color-text-primary)]">Offline Dictionaries</p>
                                <p className="text-xs text-[color:var(--color-text-muted)]">
                                    {installedDictionaries.length > 0
                                        ? `${installedDictionaries.length} installed`
                                        : "None installed"}
                                </p>
                            </div>
                        </div>
                        <span className="text-sm text-[color:var(--color-text-primary)]">
                            {formatFileSize(offlineDictionarySize)}
                        </span>
                    </div>
                </div>
            </Section>

            <Section
                title="Library Folders"
                description="Folders connected to your library for books"
                icon={<FolderOpen className="w-5 h-5" />}
            >
                <LibraryFoldersSection />
            </Section>

            <Section
                title="Backup & Restore"
                description="Keep a copy of your library, or bring one back"
                icon={<Download className="w-5 h-5" />}
            >
                <BackupSection />
            </Section>

            <Section
                title="Data Management"
                description="Clear app data"
                icon={<Trash2 className="w-5 h-5" />}
            >
                <div className="space-y-3">
                    <button
                        onClick={onClearData}
                        className={cn(
                            "w-full flex items-center gap-3 p-4",
                            "border border-[var(--color-error)]/20",
                            "text-[color:var(--color-error)] hover:bg-[var(--color-error)]/5",
                            "transition-colors text-left"
                        )}
                    >
                        <AlertTriangle className="w-5 h-5" />
                        <div className="flex-1">
                            <p className="text-sm">Clear All Data</p>
                            <p className="text-xs">
                                Delete all books, highlights, vocabulary, and settings. This cannot be undone.
                            </p>
                        </div>
                        <ChevronRight className="w-4 h-4" />
                    </button>

                </div>
            </Section>
        </div>
    );
});

export const SettingsPage = memo(function SettingsPage() {
    const showDiscover = useSettingsStore((state) => state.showDiscover);
    const showFeeds = useSettingsStore((state) => state.showFeeds);
    const updateNavigationVisibility = useSettingsStore((state) => state.updateNavigationVisibility);
    const settings = useSettingsStore((state) => state.settings);
    const updateSettings = useSettingsStore((state) => state.updateSettings);
    const updateVocabularySettings = useSettingsStore((state) => state.updateVocabularySettings);
    const updateTtsSettings = useSettingsStore((state) => state.updateTtsSettings);
    const resetSettings = useSettingsStore((state) => state.resetSettings);
    const stats = useSettingsStore((state) => state.stats);
    const updateStats = useSettingsStore((state) => state.updateStats);
    const highlightsExportName = normalizeHighlightsExportName(settings.vault.highlightsFileName);
    // Markdown export writes through the desktop shell; the web build skips it
    // and mobile has no folder picker, so the section only exists on desktop.
    const canExportMarkdown = isTauriDesktop();
    const isLinuxDesktop = isTauriDesktop() && navigator.userAgent.includes("Linux");
    const setVaultSyncStatus = useUIStore((state) => state.setVaultSyncStatus);
    const vaultSyncStatus = useUIStore((state) => state.vaultSyncStatus);
    const vaultSyncMessage = useUIStore((state) => state.vaultSyncMessage);
    const vaultSyncAt = useUIStore((state) => state.vaultSyncAt);
    const importStarDict = useVocabularyStore((state) => state.importStarDict);
    const removeDictionary = useVocabularyStore((state) => state.removeDictionary);
    const installedDictionaries = useVocabularyStore((state) => state.installedDictionaries);
    // Phones and tablets have no keyboard to press shortcuts on, so the tab is desktop and
    // desktop-web only.
    const showShortcuts = !isMobile();
    const currentRoute = useUIStore((s) => s.currentRoute);
    const [activeTab, setActiveTab] = useState<SettingsTab>(() => {
        if (typeof window === "undefined") {
            return "general";
        }
        const persisted = window.sessionStorage.getItem(SETTINGS_TAB_SESSION_KEY);
        if (
            persisted === "general" ||
            persisted === "dictionary" ||
            persisted === "integrations" ||
            persisted === "storage" ||
            (persisted === "shortcuts" && showShortcuts) ||
            persisted === "about" ||
            persisted === "help"
        ) {
            return persisted;
        }
        return "general";
    });

    const [visitedTabs, setVisitedTabs] = useState<Set<SettingsTab>>(
        () => new Set([activeTab]),
    );
    useEffect(() => {
        setVisitedTabs((prev) => (prev.has(activeTab) ? prev : new Set([...prev, activeTab])));
    }, [activeTab]);

    const dictionaryFileInputRef = useRef<HTMLInputElement>(null);
    const [showDictDownloadModal, setShowDictDownloadModal] = useState(false);
    const [dictionaryRemovedName, setDictionaryRemovedName] = useState<string | null>(null);
    const [showResetConfirm, setShowResetConfirm] = useState(false);
    const [dailyGoalDraft, setDailyGoalDraft] = useState(() => String(stats.dailyGoal));
    const [yearlyGoalDraft, setYearlyGoalDraft] = useState(() => String(stats.yearlyBookGoal));
    const [accentHexDraft, setAccentHexDraft] = useState(() => settings.accentColor.replace("#", ""));
    const [highlightsNameDraft, setHighlightsNameDraft] = useState(() => highlightsExportName);
    const [vocabularyNameDraft, setVocabularyNameDraft] = useState(() => settings.vault.vocabularyFileName);
    useEffect(() => { setDailyGoalDraft(String(stats.dailyGoal)); }, [stats.dailyGoal]);
    useEffect(() => { setYearlyGoalDraft(String(stats.yearlyBookGoal)); }, [stats.yearlyBookGoal]);
    useEffect(() => { setAccentHexDraft(settings.accentColor.replace("#", "")); }, [settings.accentColor]);
    useEffect(() => { setHighlightsNameDraft(highlightsExportName); }, [highlightsExportName]);
    useEffect(() => { setVocabularyNameDraft(settings.vault.vocabularyFileName); }, [settings.vault.vocabularyFileName]);
    const [showClearDataConfirm, setShowClearDataConfirm] = useState(false);
    const [removeDictionaryInfo, setRemoveDictionaryInfo] = useState<{ id: string; name: string } | null>(null);
    const [alertInfo, setAlertInfo] = useState<{ title: string; message: string } | null>(null);
    const [updateChecking, setUpdateChecking] = useState(false);
    const [updateInfo, setUpdateInfo] = useState<{ version: string; body: string; prerelease?: boolean; url?: string } | null>(null);
    const [cliStatus, setCliStatus] = useState<{ installed: boolean; linkPath: string; isAppImage: boolean } | null>(null);
    const [cliBusy, setCliBusy] = useState(false);
    const cliEnabled = settings.cli?.enabled ?? false;
    // Compile-time stamp of the binary (build.rs) — makes a stale release
    // build (UI embedded at compile time) visible at a glance.
    const [buildInfo, setBuildInfo] = useState<{ buildDate: string; gitHash: string; flatpak: boolean } | null>(null);

    useEffect(() => {
        if (!isTauri()) return;
        invoke<{ build_date: string; git_hash: string; flatpak?: boolean }>("app_build_info")
            .then((info) => setBuildInfo({ buildDate: info.build_date, gitHash: info.git_hash, flatpak: info.flatpak === true }))
            .catch(() => { /* non-Tauri or older binary without the stamp */ });
    }, []);

    useEffect(() => {
        if (!dictionaryRemovedName) return;
        const timer = setTimeout(() => setDictionaryRemovedName(null), 3000);
        return () => clearTimeout(timer);
    }, [dictionaryRemovedName]);

    // A Flatpak is updated by the software centre and cannot install a host command.
    const isFlatpak = buildInfo?.flatpak ?? false;

    const refreshCliStatus = async () => {
        try {
            setCliStatus(await invoke<{ installed: boolean; linkPath: string; isAppImage: boolean }>("cli_setup_status"));
        } catch {
            setCliStatus(null);
        }
    };

    useEffect(() => {
        if (!isLinuxDesktop) return;
        void refreshCliStatus();
    }, [isLinuxDesktop]);

    const handleToggleCli = async (enabled: boolean) => {
        setCliBusy(true);
        try {
            if (enabled) {
                await invoke<string>("setup_linux_cli_symlink");
            } else {
                await invoke("remove_linux_cli_symlink");
            }
            updateSettings({ cli: { enabled } });
            void refreshCliStatus();
        } catch (error) {
            setAlertInfo({
                title: enabled ? "CLI Setup Failed" : "CLI Removal Failed",
                message: String(error),
            });
        } finally {
            setCliBusy(false);
        }
    };

    const handleRepairCli = async () => {
        setCliBusy(true);
        try {
            await invoke<string>("setup_linux_cli_symlink");
            void refreshCliStatus();
        } catch (error) {
            setAlertInfo({
                title: "CLI Repair Failed",
                message: String(error),
            });
        } finally {
            setCliBusy(false);
        }
    };

    const deviceSyncSectionRef = useRef<HTMLDivElement | null>(null);
    const markdownExportSectionRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        if (typeof window === "undefined") {
            return;
        }
        window.sessionStorage.setItem(SETTINGS_TAB_SESSION_KEY, activeTab);
    }, [activeTab]);

    useEffect(() => {
        if (!isTauri()) return;
        let unlisten: (() => void) | undefined;

        (async () => {
            const { listen } = await import("@tauri-apps/api/event");
            unlisten = await listen<{ percent: number; downloaded: number; total: number }>(
                "dictionary-download-progress",
                (event) => {
                    useVocabularyStore.getState().setDownloadProgress(event.payload);
                },
            );
        })();

        return () => {
            unlisten?.();
        };
    }, []);

    useEffect(() => {
        if (typeof window === "undefined" || currentRoute !== "settings") {
            return;
        }
        const persisted = window.sessionStorage.getItem(SETTINGS_TAB_SESSION_KEY);
        if (
            persisted === "general" ||
            persisted === "dictionary" ||
            persisted === "integrations" ||
            persisted === "storage" ||
            (persisted === "shortcuts" && showShortcuts) ||
            persisted === "about" ||
            persisted === "help"
        ) {
            setActiveTab(persisted);
        }
    }, [currentRoute, showShortcuts]);

    useEffect(() => {
        if (typeof window === "undefined" || activeTab !== "integrations" || currentRoute !== "settings") {
            return;
        }

        const requestedFocus = window.sessionStorage.getItem(
            SETTINGS_FOCUS_SECTION_SESSION_KEY,
        );
        if (
            requestedFocus !== "device-sync" &&
            requestedFocus !== "markdown-export"
        ) {
            return;
        }

        const targetRef = requestedFocus === "device-sync"
            ? deviceSyncSectionRef
            : markdownExportSectionRef;

        window.sessionStorage.removeItem(SETTINGS_FOCUS_SECTION_SESSION_KEY);
        window.requestAnimationFrame(() => {
            targetRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
    }, [activeTab]);

    const handleClearData = () => {
        setShowClearDataConfirm(true);
    };

    const handleClearDataConfirm = async () => {
        setShowClearDataConfirm(false);
        try {
            await clearAllApplicationStorage();

            const storesToClear: PersistableStore[] = [
                useSettingsStore as unknown as PersistableStore,
                useLibraryStore as unknown as PersistableStore,
                useVocabularyStore as unknown as PersistableStore,
                useRssStore as unknown as PersistableStore,
            ];

            await Promise.allSettled(
                storesToClear.map(async (store) => {
                    try {
                        await store.persist?.clearStorage?.();
                    } catch (error) {
                    }
                }),
            );

            window.location.reload();
        } catch (error) {
        }
    };

    const handleCheckForUpdates = async () => {
        if (!isTauriDesktop()) {
            setAlertInfo({ title: "Not Available", message: "Updates can only be checked from the desktop app." });
            return;
        }
        setUpdateChecking(true);
        setUpdateInfo(null);
        try {
            const { check } = await import("@tauri-apps/plugin-updater");
            const update = await check();
            if (update) {
                setUpdateInfo({ version: update.version, body: update.body || "" });
                return;
            }
            // Stable channel is up to date — pre-release builds additionally
            // query GitHub Releases so beta users see newer betas (#106).
            const { fetchLatestApplicableRelease, isPrereleaseVersion } = await import("../../core/lib/app-update");
            if (isPrereleaseVersion(__APP_VERSION__)) {
                const beta = await fetchLatestApplicableRelease(__APP_VERSION__);
                if (beta) {
                    const version = beta.tag_name.replace(/^[vV]/, "");
                    setUpdateInfo({
                        version,
                        body: beta.body || "",
                        prerelease: true,
                        url: beta.html_url,
                    });
                    return;
                }
            }
            setAlertInfo({ title: "Up to Date", message: `Theorem ${__APP_VERSION__} is the latest version.` });
        } catch (e) {
            setAlertInfo({ title: "Update Check Failed", message: String(e) });
        } finally {
            setUpdateChecking(false);
        }
    };

    const handleInstallUpdate = async () => {
        if (!isTauriDesktop() || !updateInfo) return;
        try {
            const { check } = await import("@tauri-apps/plugin-updater");
            const update = await check();
            if (update) {
                await update.downloadAndInstall(() => {});
                const { relaunchDesktopApp } = await import("../../core/lib/app-update");
                const restarted = await relaunchDesktopApp();
                if (!restarted) {
                    setAlertInfo({ title: "Update Installed", message: "Please restart Theorem to apply the update." });
                }
                setUpdateInfo(null);
            }
        } catch (e) {
            setAlertInfo({ title: "Update Failed", message: String(e) });
        }
    };

    const updateVaultSettings = (updates: Partial<typeof settings.vault>) => {
        const nextVault = {
            ...settings.vault,
            ...updates,
        };
        const hasVaultPath = nextVault.vaultPath.trim().length > 0;

        if (!("enabled" in updates)) {
            nextVault.enabled = hasVaultPath;
        }
        if (!hasVaultPath) {
            nextVault.enabled = false;
        }
        nextVault.autoExportHighlights = true;

        updateSettings({
            vault: nextVault,
        });
    };

    const handlePickVaultDirectory = async () => {
        const selectedPath = await showOpenDirectoryDialog({
            title: "Choose Export Folder",
            defaultPath: settings.vault.vaultPath || undefined,
        });

        if (!selectedPath) {
            return;
        }

        updateVaultSettings({
            enabled: true,
            vaultPath: selectedPath,
        });
        triggerVaultAutoSync({ immediate: true });
    };

    const handleDictionaryImport = async (event: ChangeEvent<HTMLInputElement>) => {
        const files = event.target.files;
        if (!files || files.length === 0) {
            return;
        }

        try {
            await importStarDict(files);
        } catch (error) {
            setAlertInfo({ title: "Import Error", message: error instanceof Error ? error.message : "Failed to import dictionary files." });
        } finally {
            event.target.value = "";
        }
    };

    const handleExportMarkdownNow = async () => {
        if (!settings.vault.vaultPath.trim()) {
            setVaultSyncStatus("idle", "Set an export folder first.");
            return;
        }

        setVaultSyncStatus("syncing", "Exporting markdown notes...");
        const normalizedVaultSettings = {
            ...settings.vault,
            enabled: settings.vault.vaultPath.trim().length > 0,
            autoExportHighlights: true,
        };
        const libraryState = useLibraryStore.getState();
        const vocabularyState = useVocabularyStore.getState();
        const rssState = useRssStore.getState();
        const result = await syncVaultMarkdownSnapshot({
            books: libraryState.books,
            annotations: libraryState.annotations,
            rssArticles: rssState.articles,
            vocabularyTerms: vocabularyState.vocabularyTerms,
            settings: normalizedVaultSettings,
        });

        if (result.status === "synced") {
            setVaultSyncStatus("synced", result.message, new Date().toISOString());
            return;
        }

        if (result.status === "error") {
            setVaultSyncStatus("error", result.message);
            return;
        }

        setVaultSyncStatus("idle", result.message);
    };

    const tabButtons = [
        { id: "general" as const, label: "General" },
        { id: "dictionary" as const, label: "Dictionary" },
        { id: "integrations" as const, label: canExportMarkdown ? "Devices & Export" : "Devices" },
        { id: "storage" as const, label: "Data & Storage" },
        ...(showShortcuts ? [{ id: "shortcuts" as const, label: "Shortcuts" }] : []),
        { id: "about" as const, label: "About" },
        { id: "help" as const, label: "Help" },
    ];

    return (
        <>
        <div className="mx-auto w-full max-w-[var(--layout-content-max-width)] px-4 py-6 sm:px-6 md:pb-0 lg:px-8 lg:py-8 animate-fade-in">
            
            <PageHeader
                title="Settings"
                description="Customize your reading experience"
            />

            <div className="mb-8 space-y-3">
                {/* Phones: every tab visible at once (a sideways-scrolling row hid most of them). */}
                <div className="sm:hidden">
                    <div className="flex flex-wrap gap-1">
                        {tabButtons.map((tab) => (
                            <button
                                key={tab.id}
                                type="button"
                                aria-pressed={activeTab === tab.id}
                                onClick={() => setActiveTab(tab.id)}
                                className={cn(
                                    "flex min-h-10 min-w-0 flex-[1_1_28%] items-center justify-center border border-[var(--color-border)] px-2 py-2.5 font-sans text-[11px] transition-colors",
                                    activeTab === tab.id
                                        ? "ui-selected"
                                        : "bg-[var(--color-surface)] text-[color:var(--color-text-secondary)]"
                                )}
                            >
                                <span className="truncate">{tab.label}</span>
                            </button>
                        ))}
                    </div>
                </div>

                <div className="hidden sm:flex items-center gap-1 w-fit flex-wrap">
                    {tabButtons.map((tab) => (
                        <button
                            key={tab.id}
                            type="button"
                            aria-pressed={activeTab === tab.id}
                            onClick={() => setActiveTab(tab.id)}
                            className={cn(
                                "flex items-center border border-[var(--color-border)] px-4 py-2 font-sans text-[11px] transition-colors",
                                activeTab === tab.id
                                    ? "ui-selected"
                                    : "bg-[var(--color-surface)] text-[color:var(--color-text-secondary)] hover:text-[color:var(--color-text-primary)]"
                            )}
                        >
                            {tab.label}
                        </button>
                    ))}
                </div>
            </div>

            {(activeTab === "general" || visitedTabs.has("general")) && <div className={activeTab === "general" ? "space-y-8" : "hidden"}>
                    <Section
                        title="Navigation"
                        description="Choose what appears in the bottom bar and sidebar on this device. Hidden features keep their data and can be shown again anytime."
                        icon={<BookOpen className="w-5 h-5" />}
                    >
                        <SettingRow label="Show Discover" description="Browse and add books from catalogs">
                            <div role="group" aria-label="Show Discover">
                                <Toggle checked={showDiscover} onChange={(checked) => updateNavigationVisibility({ showDiscover: checked })} />
                            </div>
                        </SettingRow>
                        <SettingRow label="Show Feeds" description="Read articles from your subscriptions">
                            <div role="group" aria-label="Show Feeds">
                                <Toggle checked={showFeeds} onChange={(checked) => updateNavigationVisibility({ showFeeds: checked })} />
                            </div>
                        </SettingRow>
                    </Section>
                    <Section
                        title="Reading Goals"
                        description="Choose a weekly rhythm and daily or yearly targets"
                        icon={<Target className="w-5 h-5" />}
                    >
                        <WeeklyReadingGoal />
                        <SettingRow
                            label="Daily Reading Goal"
                            description="Minutes to read each day"
                            htmlFor="daily-goal"
                        >
                            <div className="flex items-center gap-2">
                                <TextInput
                                    id="daily-goal"
                                    type="number"
                                    value={dailyGoalDraft}
                                    onChange={(e) => setDailyGoalDraft(e.target.value)}
                                    onBlur={() => {
                                        const parsed = Number.parseInt(dailyGoalDraft, 10);
                                        const next = Number.isFinite(parsed) ? Math.max(1, Math.min(180, parsed)) : stats.dailyGoal;
                                        setDailyGoalDraft(String(next));
                                        if (next !== stats.dailyGoal) updateStats({ dailyGoal: next });
                                    }}
                                    onKeyDown={(e) => { if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur(); }}
                                    min={1}
                                    max={180}
                                    className={cn(
                                        "w-20 px-3 py-1.5 text-sm",
                                        "bg-[var(--color-surface-muted)] text-[color:var(--color-text-primary)]",
                                        "border-none focus:ring-2 focus:ring-[var(--color-accent)]",
                                        "text-center"
                                    )}
                                />
                                <span className="text-sm text-[color:var(--color-text-secondary)]">min/day</span>
                            </div>
                        </SettingRow>

                        <SettingRow
                            label="Yearly Book Goal"
                            description="Books to complete this year"
                            htmlFor="yearly-book-goal"
                        >
                            <div className="flex items-center gap-2">
                                <TextInput
                                    id="yearly-book-goal"
                                    type="number"
                                    value={yearlyGoalDraft}
                                    onChange={(e) => setYearlyGoalDraft(e.target.value)}
                                    onBlur={() => {
                                        const parsed = Number.parseInt(yearlyGoalDraft, 10);
                                        const next = Number.isFinite(parsed) ? Math.max(1, Math.min(100, parsed)) : stats.yearlyBookGoal;
                                        setYearlyGoalDraft(String(next));
                                        if (next !== stats.yearlyBookGoal) updateStats({ yearlyBookGoal: next });
                                    }}
                                    onKeyDown={(e) => { if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur(); }}
                                    min={1}
                                    max={100}
                                    className={cn(
                                        "w-20 px-3 py-1.5 text-sm",
                                        "bg-[var(--color-surface-muted)] text-[color:var(--color-text-primary)]",
                                        "border-none focus:ring-2 focus:ring-[var(--color-accent)]",
                                        "text-center"
                                    )}
                                />
                                <span className="text-sm text-[color:var(--color-text-secondary)]">books/year</span>
                            </div>
                        </SettingRow>

                        <div className="mt-4 pt-4 border-t border-[var(--color-border)] space-y-4">
                            <SettingRow
                                label="Goal Notifications"
                                description="Notify when you meet or fall short of your daily goal"
                            >
                                <Toggle
                                    checked={settings.goalNotifications}
                                    onChange={(checked) => {
                                        updateSettings({ goalNotifications: checked });
                                        // Asking needs the tap that turned reminders on; the
                                        // background planner never prompts.
                                        if (checked && isTauri()) {
                                            void requestNotificationPermission().then(() => refreshScheduledReminders());
                                        }
                                    }}
                                />
                            </SettingRow>

                            <SettingRow
                                label="Daily Reminder Time"
                                description="Time for a reminder if you're behind your goal"
                                htmlFor="reminder-time"
                            >
                                <TextInput
                                    id="reminder-time"
                                    type="time"
                                    value={settings.dailyReminderTime}
                                    onChange={(e) => updateSettings({ dailyReminderTime: e.target.value })}
                                    className={cn(
                                        "w-32 px-3 py-1.5 text-sm",
                                        "bg-[var(--color-surface-muted)] text-[color:var(--color-text-primary)]",
                                        "border-none focus:ring-2 focus:ring-[var(--color-accent)]",
                                        "text-center"
                                    )}
                                />
                            </SettingRow>

                            {isTauriMobile() && <ReminderDeliveryNotice enabled={settings.goalNotifications} />}

                            <SettingRow
                                label="Sync Notifications"
                                description="Notify when sync completes or fails"
                            >
                                <Toggle
                                    checked={settings.syncNotifications}
                                    onChange={(checked) => updateSettings({ syncNotifications: checked })}
                                />
                            </SettingRow>
                        </div>
                    </Section>

                    <Section
                        title="Customization"
                        description="Customize the look, feel, and reading preferences"
                        icon={<Sun className="w-5 h-5" />}
                    >
                        <SettingRow
                            label="Theme"
                            description="Choose your app theme"
                        >
                            <ButtonSelect
                                options={[
                                    { value: "system", label: "System" },
                                    { value: "light", label: "Light" },
                                    { value: "dark", label: "Dark" },
                                ]}
                                value={settings.theme}
                                onChange={(v) => updateSettings({ theme: v as typeof settings.theme })}
                            />
                        </SettingRow>

                        <SettingRow
                            label="Accent Color"
                            description="Pick a color for interactive elements"
                        >
                            <div className="flex flex-col gap-2">
                                <div className="flex items-center gap-1.5">
                                    {ACCENT_PRESET_COLORS.map((color) => (
                                        <button
                                            key={color}
                                            type="button"
                                            onClick={() => updateSettings({ accentColor: color })}
                                            className="h-9 w-9 border transition-colors duration-100 sm:h-6 sm:w-6"
                                            style={{
                                                backgroundColor: color,
                                                borderColor: settings.accentColor === color ? "var(--color-accent-contrast)" : "var(--color-border)",
                                                outline: settings.accentColor === color ? "2px solid var(--color-accent)" : "none",
                                                outlineOffset: "1px",
                                            }}
                                            aria-label={`Set accent to ${color}`}
                                        />
                                    ))}
                                </div>
                                <div className="flex items-center gap-2">
                                    <label className="sr-only" htmlFor="accent-hex">Custom color hex</label>
                                    <div className="flex items-center border border-[var(--color-border-strong)] bg-[var(--color-background)]">
                                        <span className="pl-2 text-[11px] text-[color:var(--color-text-muted)]">#</span>
                                        <TextInput
                                            id="accent-hex"
                                            type="text"
                                            value={accentHexDraft}
                                            onChange={(e) => {
                                                const raw = e.target.value.replace(/[^0-9a-fA-F]/g, "").slice(0, 6);
                                                setAccentHexDraft(raw);
                                                if (raw.length === 6) {
                                                    updateSettings({ accentColor: "#" + raw.toLowerCase() });
                                                }
                                            }}
                                            onBlur={() => {
                                                if (!/^[0-9a-fA-F]{6}$/.test(accentHexDraft)) {
                                                    setAccentHexDraft(settings.accentColor.replace("#", ""));
                                                }
                                            }}
                                            maxLength={6}
                                            placeholder="c6f135"
                                            className="w-24 !min-h-8 !border-0 !bg-transparent px-2 py-1 text-[11px] font-mono text-[color:var(--color-text-primary)] outline-none"
                                        />
                                    </div>
                                </div>
                            </div>
                        </SettingRow>

                        <SettingRow
                            label="Daily Review"
                            description="Review a curated deck of daily highlights at the top of your library"
                        >
                            <Toggle
                                checked={settings.showDailyHighlight}
                                onChange={(checked) => updateSettings({ showDailyHighlight: checked })}
                            />
                        </SettingRow>

                        <SettingRow
                            label="Speed Read"
                            description="Enable RSVP speed reading mode in the reader"
                        >
                            <Toggle
                                checked={settings.speedReadEnabled}
                                 onChange={(checked) => updateSettings({ speedReadEnabled: checked })}
                            />
                        </SettingRow>

                        <SettingRow
                            label="Text-to-Speech"
                            description={isTauri() ? "Read aloud using your device's built-in voice" : "Not available in web browser"}
                        >
                            {isTauri() ? (
                                <Toggle
                                    checked={settings.tts.enabled}
                                    onChange={(checked) => updateTtsSettings({ enabled: checked })}
                                />
                            ) : (
                                <span className="text-[11px] text-[color:var(--color-text-muted)]">Off</span>
                            )}
                        </SettingRow>

                        <SettingRow
                            label="Vocabulary Lookup"
                            description="Save words you look up while reading"
                        >
                            <Toggle
                                checked={settings.vocabulary.vocabularyEnabled}
                                onChange={(checked) => updateVocabularySettings({ vocabularyEnabled: checked })}
                            />
                        </SettingRow>
                    </Section>

                    <Section
                        title="RSS & Articles Retention"
                        description="Configure local retention and offline storage cleanup for RSS articles and content"
                        icon={<Newspaper className="w-4 h-4" />}
                    >
                        <SettingRow
                            label="Article Retention Period"
                            description="Auto-prune read, un-favorited articles and cached content older than the selected window. Saved offline articles are always preserved."
                        >
                            <Select
                                value={String(settings.rssRetentionDays ?? 30)}
                                onChange={(val) => updateSettings({ rssRetentionDays: Number(val) })}
                                options={[
                                    { value: "0", label: "Keep Forever" },
                                    { value: "15", label: "15 days" },
                                    { value: "30", label: "30 days (default)" },
                                    { value: "60", label: "60 days" },
                                    { value: "90", label: "90 days" },
                                ]}
                                aria-label="Article retention period"
                                className="py-1.5 px-3 text-xs w-44"
                            />
                        </SettingRow>

                        <SettingRow
                            label="Keep Unread Articles"
                            description="Prevent retention cleaner from removing unread articles regardless of age"
                        >
                            <Toggle
                                checked={settings.rssKeepUnread ?? true}
                                onChange={(checked) => updateSettings({ rssKeepUnread: checked })}
                            />
                        </SettingRow>
                    </Section>

                    {isTauri() && settings.tts.enabled && (
                        <Suspense fallback={null}>
                            <NeuralVoiceSection />
                        </Suspense>
                    )}

                    <div className="flex items-center justify-end mb-8">
                        <Button
                            variant="danger"
                            onClick={() => setShowResetConfirm(true)}
                        >
                            <RotateCcw className="w-4 h-4" />
                            Reset to Defaults
                        </Button>
                    </div>
                </div>}

            {(activeTab === "dictionary" || visitedTabs.has("dictionary")) && <div className={activeTab === "dictionary" ? "space-y-8" : "hidden"}>
                    <Section
                        title="Dictionary"
                        description="Install and manage offline dictionaries"
                        icon={<Globe className="w-5 h-5" />}
                    >
                        <SettingRow
                            label="Show Pronunciation"
                            description="Display phonetic pronunciation when available"
                        >
                            <Toggle
                                checked={settings.vocabulary.showPronunciation}
                                onChange={(checked) => updateVocabularySettings({ showPronunciation: checked })}
                            />
                        </SettingRow>
                    </Section>

                    <Section
                        title="Installed Dictionaries"
                        description="Offline dictionary files for word lookup"
                        icon={<WifiOff className="w-5 h-5" />}
                    >
                        <SettingRow
                            label="Import Dictionary"
                            description="Add offline dictionary files"
                        >
                            <div className="flex flex-wrap items-center gap-2">
                                <input
                                    ref={dictionaryFileInputRef}
                                    type="file"
                                    multiple
                                    onChange={handleDictionaryImport}
                                    className="hidden"
                                    accept=".ifo,.idx,.index,.dict,.dict.dz,.dz,.syn,.mdx"
                                />
                                <Button variant="primary"
                                    onClick={() => dictionaryFileInputRef.current?.click()}
                                     className="text-[11px] whitespace-nowrap"
                                >
                                    <Download className="w-4 h-4" /> Import Files
                                </Button>
                                <Button
                                    onClick={() => setShowDictDownloadModal(true)}
                                     className="text-[11px] whitespace-nowrap"
                                >
                                    <Download className="w-4 h-4" /> Download Dictionary
                                </Button>
                                <span className="text-xs text-[color:var(--color-text-muted)]">
                                    {installedDictionaries.length} installed
                                </span>
                            </div>
                        </SettingRow>

                        {installedDictionaries.length === 0 && (
                            <p className="text-sm text-[color:var(--color-text-muted)]">
                                No offline dictionaries installed yet.
                            </p>
                        )}

                        {dictionaryRemovedName && (
                            <div className="px-3 py-2 mb-3 text-sm text-[color:var(--color-success)] bg-[color:color-mix(in_srgb,var(--color-success)_8%,transparent)] border border-[color:color-mix(in_srgb,var(--color-success)_24%,transparent)]">
                                Removed "{dictionaryRemovedName}"
                            </div>
                        )}
                        {installedDictionaries.map((dictionary) => (
                            <SettingRow
                                key={dictionary.id}
                                label={dictionary.name}
                                description={`${dictionary.language.toUpperCase()} • ${dictionary.format === "mdx" || dictionary.name.toLowerCase().includes("mdx") ? "MDict (.mdx)" : "StarDict"} • ${formatFileSize(dictionary.sizeBytes)}`}
                            >
                                <Button variant="danger"
                                    onClick={() => setRemoveDictionaryInfo({ id: dictionary.id, name: dictionary.name })}
                                    
                                >
                                    Remove
                                </Button>
                            </SettingRow>
                        ))}

                        <SettingRow
                            label="Offline Lookup Guidance"
                            description="When no local dictionary is installed offline, lookups show setup guidance"
                        >
                            <span className="text-sm text-[color:var(--color-text-muted)] px-3 py-1.5 bg-[var(--color-surface-muted)]">
                                Enabled
                            </span>
                        </SettingRow>
                    </Section>
                </div>}

            {(activeTab === "integrations" || visitedTabs.has("integrations")) && <div className={activeTab === "integrations" ? "space-y-8" : "hidden"}>
                    <Suspense fallback={null}>
                        <CloudSyncSection />
                    </Suspense>

                    <div ref={deviceSyncSectionRef}>
                        <Suspense fallback={null}>
                            <DeviceSyncSection />
                        </Suspense>
                    </div>

                    {isLinuxDesktop && !isFlatpak && (
                        <Section
                            title="Terminal CLI"
                            description={<>Expose Theorem&apos;s native engines (dictionary, search, library, article extraction, sync) to your terminal, scripts, and AI agents via the <code className="font-mono">theorem</code> command, including an interactive TUI (<code className="font-mono">theorem tui</code>).</>}
                            icon={<Terminal className="w-5 h-5" />}
                        >
                            <SettingRow
                                label="Enable CLI"
                                description={
                                    cliEnabled
                                        ? `Active at ${cliStatus?.linkPath ?? "~/.local/bin/theorem"} — run 'theorem help' in any terminal${cliStatus?.isAppImage ? " (AppImage mode: the symlink tracks the AppImage file)" : ""}`
                                        : <>Symlink the executable into <code className="font-mono">~/.local/bin</code> so <code className="font-mono">theorem</code> is on your PATH (no sudo required). Re-checked automatically at every startup.</>
                                }
                            >
                                <Toggle
                                    checked={cliEnabled}
                                    onChange={(checked) => {
                                        void handleToggleCli(checked);
                                    }}
                                />
                            </SettingRow>

                            {cliEnabled && cliStatus && !cliStatus.installed && (
                                <SettingRow
                                    label="Symlink Missing"
                                    description={`The symlink at ${cliStatus.linkPath} is gone — it can be recreated now, or automatically at the next app start.`}
                                >
                                    <Button
                                        onClick={() => {
                                            void handleRepairCli();
                                        }}
                                        disabled={cliBusy}
                                         className={cn("ui-btn", cliBusy && "pointer-events-none opacity-50")}
                                    >
                                        Repair now
                                    </Button>
                                </SettingRow>
                            )}
                        </Section>
                    )}

                    {canExportMarkdown && <div ref={markdownExportSectionRef}>
                        <Section
                            title="Markdown Export"
                            description="Export highlights and vocabulary as markdown files"
                            icon={<BookOpen className="w-5 h-5" />}
                        >
                            <SettingRow
                                label="Export Folder"
                                description="Choose a folder for your exported markdown files"
                            >
                                <div className="flex flex-wrap items-center gap-2">
                                    <TextInput
                                        type="text"
                                        value={settings.vault.vaultPath}
                                        onChange={(e) => updateVaultSettings({
                                            vaultPath: e.target.value,
                                        })}
                                        aria-label="Export folder"
                                        placeholder="Select a folder for exported Markdown notes"
                                        className="w-full min-w-0 sm:w-[28rem]"
                                    />
                                    <Button
                                        onClick={() => {
                                            void handlePickVaultDirectory();
                                        }}
                                        
                                    >
                                        Pick folder
                                    </Button>
                                    {settings.vault.vaultPath.trim() && (
                                        <Button
                                            onClick={() => updateVaultSettings({
                                                vaultPath: "",
                                                enabled: false,
                                            })}
                                            
                                        >
                                            Clear
                                        </Button>
                                    )}
                                </div>
                            </SettingRow>

                            <SettingRow
                                label="Export Preset"
                                description="Format output notes for your preferred PKM app"
                            >
                                <ButtonSelect<VaultExportPreset>
                                    options={[
                                        { value: "obsidian", label: "Obsidian" },
                                        { value: "logseq", label: "Logseq" },
                                        { value: "minimalist", label: "Minimalist" },
                                        { value: "custom", label: "Custom (Knap)" },
                                    ]}
                                    value={settings.vault.exportPreset || "obsidian"}
                                    onChange={(v) => updateVaultSettings({ exportPreset: v })}
                                />
                            </SettingRow>

                            <SettingRow
                                label="Highlight Grouping"
                                description="Organize highlights under chapter sections or as a flat chronological list"
                            >
                                <ButtonSelect<VaultHighlightGrouping>
                                    options={[
                                        { value: "by_chapter", label: "By Chapter (Hierarchical)" },
                                        { value: "flat", label: "Flat (Chronological)" },
                                    ]}
                                    value={settings.vault.highlightGrouping || "by_chapter"}
                                    onChange={(v) => updateVaultSettings({ highlightGrouping: v })}
                                />
                            </SettingRow>

                            {settings.vault.exportPreset === "custom" && (
                                <SettingRow
                                    label="Custom Note Template"
                                    description="Customize YAML frontmatter, wikilinks, callouts, and layout using Knap AST filters"
                                >
                                    <div className="w-full">
                                        <Suspense fallback={<div className="py-4 text-xs text-[color:var(--color-text-muted)]">Loading template editor…</div>}>
                                            <KnapTemplateEditor
                                                template={settings.vault.customTemplate || ""}
                                                onChange={(newTemplate) => updateVaultSettings({ customTemplate: newTemplate })}
                                            />
                                        </Suspense>
                                    </div>
                                </SettingRow>
                            )}

                            <SettingRow
                                label="Export Markdown Now"
                                description="Write latest highlights, RSS highlights, and vocabulary markdown files now"
                            >
                                <Button
                                    onClick={() => {
                                        void handleExportMarkdownNow();
                                    }}
                                    disabled={vaultSyncStatus === "syncing"}
                                     className={cn(
                                        "ui-btn",
                                        vaultSyncStatus === "syncing" && "pointer-events-none opacity-60",
                                    )}
                                >
                                    {vaultSyncStatus === "syncing" ? "Exporting..." : "Export now"}
                                </Button>
                            </SettingRow>

                            <SettingRow
                                label="Export Status"
                                description="Latest markdown export status"
                            >
                                <div className="border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-3 py-2 font-sans text-[11px] text-[color:var(--color-text-primary)]">
                                    {vaultSyncStatus === "synced" && "Export complete"}
                                    {vaultSyncStatus === "syncing" && "Exporting..."}
                                    {vaultSyncStatus === "error" && "Export error"}
                                    {vaultSyncStatus === "idle" && "Ready"}
                                    {vaultSyncMessage ? ` | ${vaultSyncMessage}` : ""}
                                    {vaultSyncAt ? ` | ${new Date(vaultSyncAt).toLocaleTimeString()}` : ""}
                                </div>
                            </SettingRow>

                            <details className="border border-[var(--color-border)] bg-[var(--color-surface-muted)]">
                                <summary className="cursor-pointer px-3 py-2 text-xs text-[color:var(--color-text-primary)]">
                                    File names
                                </summary>
                                <div className="space-y-3 border-t border-[var(--color-border)] p-3">
                                    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                                        <label htmlFor="vault-highlights-folder" className="font-sans text-[12px] text-[color:var(--color-text-primary)]">
                                            Highlights folder
                                        </label>
                                        <TextInput
                                            id="vault-highlights-folder"
                                            type="text"
                                            value={highlightsNameDraft}
                                            onChange={(e) => setHighlightsNameDraft(e.target.value)}
                                            onBlur={() => {
                                                const normalized = normalizeHighlightsExportName(highlightsNameDraft.trim());
                                                setHighlightsNameDraft(normalized);
                                                updateVaultSettings({ highlightsFileName: normalized });
                                            }}
                                            placeholder="Books"
                                            className="w-full min-w-0 sm:min-w-[16rem]"
                                        />
                                    </div>
                                    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                                        <label htmlFor="vault-vocabulary-file" className="font-sans text-[12px] text-[color:var(--color-text-primary)]">
                                            Vocabulary file
                                        </label>
                                        <TextInput
                                            id="vault-vocabulary-file"
                                            type="text"
                                            value={vocabularyNameDraft}
                                            onChange={(e) => setVocabularyNameDraft(e.target.value)}
                                            onBlur={() => {
                                                const trimmed = vocabularyNameDraft.trim() || "Vocabulary.md";
                                                setVocabularyNameDraft(trimmed);
                                                updateVaultSettings({ vocabularyFileName: trimmed });
                                            }}
                                            placeholder="Vocabulary.md"
                                            className="w-full min-w-0 sm:min-w-[16rem]"
                                        />
                                    </div>
                                </div>
                            </details>
                        </Section>
                    </div>}
                </div>}

            {(activeTab === "storage" || visitedTabs.has("storage")) && <div className={activeTab === "storage" ? "" : "hidden"}>
                <StorageTab onClearData={handleClearData} />
            </div>}

            {showShortcuts && (activeTab === "shortcuts" || visitedTabs.has("shortcuts")) && <div className={activeTab === "shortcuts" ? "space-y-8" : "hidden"}>
                    <Section
                        title="Keyboard Shortcuts"
                        description="Available shortcuts throughout the app"
                        icon={<Keyboard className="w-5 h-5" />}
                    >
                        <div className="space-y-6">
                            {(() => {
                                const all = getAllShortcuts();
                                const categories = [...new Set(all.map(s => s.category))];
                                return categories.map(cat => (
                                    <div key={cat}>
                                        <h3 className="text-[10px] text-[color:var(--color-text-muted)] mb-2">{cat}</h3>
                                        <div className="space-y-1">
                                            {all.filter(s => s.category === cat).map(s => (
                                                <div key={s.label} className="flex items-center justify-between py-1.5 px-3 bg-[var(--color-surface-muted)] text-xs">
                                                    <span className="text-[color:var(--color-text-primary)]">{s.label}</span>
                                                    <kbd className="px-2 py-0.5 text-[10px] font-mono bg-[var(--color-surface)] border border-[var(--color-border)] text-[color:var(--color-accent)]">{formatShortcutKeys(s.keys)}</kbd>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                ));
                            })()}
                        </div>
                    </Section>
                </div>}

            {(activeTab === "about" || visitedTabs.has("about")) && <div className={activeTab === "about" ? "space-y-8" : "hidden"}>
                    <Section
                        title="Theorem"
                        description="Local-first reader for PDFs, EPUBs, and RSS"
                        icon={<BookOpen className="w-5 h-5" />}
                    >
                        <div className="space-y-4">
                            <div className="grid gap-2">
                                <div className="flex items-center justify-between py-1.5 border-b border-[var(--color-border-subtle)]">
                                    <span className="text-[12px] text-[color:var(--color-text-secondary)]">Version</span>
                                    <span className="text-[12px] text-[color:var(--color-text-primary)]">{__APP_VERSION__}</span>
                                </div>
                                {buildInfo && (
                                    <div className="flex items-center justify-between py-1.5 border-b border-[var(--color-border-subtle)]">
                                        <span className="text-[12px] text-[color:var(--color-text-secondary)]">Build</span>
                                        <span className="text-[12px] text-[color:var(--color-text-primary)]" title="Source commit this binary was built from">
                                            {buildInfo.gitHash} · {buildInfo.buildDate}
                                        </span>
                                    </div>
                                )}
                                <div className="flex items-center justify-between py-1.5 border-b border-[var(--color-border-subtle)]">
                                    <span className="text-[12px] text-[color:var(--color-text-secondary)]">License</span>
                                    <span className="text-[12px] text-[color:var(--color-text-primary)]">MIT</span>
                                </div>
                                <div className="flex items-center justify-between py-1.5">
                                    <span className="text-[12px] text-[color:var(--color-text-secondary)]">Made by</span>
                                    <span className="text-[12px] text-[color:var(--color-text-primary)]">Fundaments</span>
                                </div>
                            </div>
                        </div>
                    </Section>

                    <Section
                        title="Links"
                        description="Project resources"
                        icon={<Globe className="w-5 h-5" />}
                    >
                        <div className="space-y-2">
                            <a
                                href="https://github.com/fundaments-work/Theorem"
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => {
                                    e.preventDefault();
                                    void openExternalUrl("https://github.com/fundaments-work/Theorem");
                                }}
                                className="flex items-center gap-2 p-3 border border-[var(--color-border)] text-[12px] text-[var(--color-accent)] hover:bg-[var(--color-surface-hover)] hover:border-[var(--color-accent)] transition-colors"
                            >
                                <BookOpen className="w-4 h-4" />
                                <span>GitHub Repository</span>
                            </a>
                            <a
                                href={BUY_ME_MOMO_URL}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => {
                                    e.preventDefault();
                                    void openExternalUrl(BUY_ME_MOMO_URL);
                                }}
                                className="flex items-center gap-2 p-3 border border-[var(--color-border)] text-[12px] text-[var(--color-accent)] hover:bg-[var(--color-surface-hover)] hover:border-[var(--color-accent)] transition-colors"
                            >
                                <MomoIcon className="w-4 h-4" />
                                <span>Support Theorem (Buy Me Momo)</span>
                            </a>
                        </div>
                    </Section>
                </div>}

            {(activeTab === "help" || visitedTabs.has("help")) && <div className={activeTab === "help" ? "space-y-8" : "hidden"}>
                    <Section
                        title="Help & Diagnostics"
                        description="Get updates, save logs and report a problem"
                        icon={<AlertCircle className="w-5 h-5" />}
                    >
                        <div className="space-y-2">
                             {isFlatpak && (
                                 <p className="text-[12px] text-[color:var(--color-text-secondary)]">
                                     Updates to this Flatpak come from your software centre.
                                 </p>
                             )}
                             {isTauriDesktop() && !isFlatpak && (updateInfo ? (
                                 <div className="space-y-2">
                                     <div className="p-3 border border-[var(--color-accent)]/20 bg-[var(--color-accent)]/5">
                                         <p className="text-[12px]">{updateInfo.prerelease ? "Beta" : "Update"} Available: v{updateInfo.version}</p>
                                         <ReleaseNotes body={updateInfo.body} />
                                     </div>
                                     {!updateInfo.prerelease ? (
                                         <button
                                             type="button"
                                             onClick={handleInstallUpdate}
                                             className={HELP_ACTION_CLASS}
                                         >
                                             <Download className="w-4 h-4" />
                                             <span>Install Update & Restart</span>
                                         </button>
                                     ) : null}
                                     {updateInfo.prerelease && updateInfo.url ? (
                                         <a
                                             href={updateInfo.url}
                                             target="_blank"
                                             rel="noopener noreferrer"
                                             onClick={(e) => {
                                                 e.preventDefault();
                                                 void openExternalUrl(updateInfo.url!);
                                             }}
                                             className={HELP_ACTION_CLASS}
                                         >
                                             <Download className="w-4 h-4" />
                                             <span>View Beta Release</span>
                                         </a>
                                     ) : null}
                                 </div>
                             ) : (
                                 <button
                                     type="button"
                                     onClick={handleCheckForUpdates}
                                     disabled={updateChecking}
                                     className={HELP_ACTION_CLASS}
                                 >
                                     <RefreshCw className={updateChecking ? "w-4 h-4 animate-spin" : "w-4 h-4"} />
                                     <span>{updateChecking ? "Checking..." : "Check for Updates"}</span>
                                 </button>
                             ))}
                            {!isFlatpak && <a
                                href="https://github.com/fundaments-work/theorem/releases"
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => {
                                    e.preventDefault();
                                    void openExternalUrl("https://github.com/fundaments-work/theorem/releases");
                                }}
                                className={HELP_ACTION_CLASS}
                            >
                                <Download className="w-4 h-4" />
                                <span>Download Latest Release</span>
                            </a>}
                            <a
                                href="https://github.com/fundaments-work/theorem/issues"
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => {
                                    e.preventDefault();
                                    void openExternalUrl("https://github.com/fundaments-work/theorem/issues");
                                }}
                                className={HELP_ACTION_CLASS}
                            >
                                <AlertCircle className="w-4 h-4" />
                                <span>Report an Issue</span>
                            </a>
                            <ExportLogsButton />
                        </div>
                    </Section>
                </div>}
        </div>

        <DictionaryDownloadModal
            isOpen={showDictDownloadModal}
            onClose={() => setShowDictDownloadModal(false)}
        />

        <ConfirmDialog
            isOpen={showResetConfirm}
            title="Reset Settings"
            message="Reset all settings to default?"
            confirmLabel="Reset"
            cancelLabel="Cancel"
            variant="danger"
            onConfirm={() => {
                resetSettings();
                setShowResetConfirm(false);
            }}
            onCancel={() => setShowResetConfirm(false)}
        />

        <ConfirmDialog
            isOpen={showClearDataConfirm}
            title="Clear All Data"
            message="This will permanently delete all your books, highlights, notes, vocabulary, shelves, and settings. This action cannot be undone."
            confirmLabel="Clear Everything"
            cancelLabel="Cancel"
            variant="danger"
            onConfirm={handleClearDataConfirm}
            onCancel={() => setShowClearDataConfirm(false)}
        />

        <ConfirmDialog
            isOpen={!!removeDictionaryInfo}
            title="Remove Dictionary"
            message={removeDictionaryInfo ? `Remove "${removeDictionaryInfo.name}"? Offline word lookups from this dictionary will stop working.` : ""}
            confirmLabel="Remove"
            cancelLabel="Cancel"
            variant="danger"
            onConfirm={async () => {
                if (removeDictionaryInfo) {
                    await removeDictionary(removeDictionaryInfo.id);
                    setDictionaryRemovedName(removeDictionaryInfo.name);
                    setRemoveDictionaryInfo(null);
                }
            }}
            onCancel={() => setRemoveDictionaryInfo(null)}
        />

        {alertInfo && (
            <AlertDialog
                isOpen={!!alertInfo}
                title={alertInfo.title}
                message={alertInfo.message}
                okLabel="OK"
                onClose={() => setAlertInfo(null)}
            />
        )}
        </>
    );
});
