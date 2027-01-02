
export type BookFormat = "epub" | "mobi" | "azw" | "azw3" | "fb2" | "cbz" | "cbr" | "pdf" | "audiobook";

export const FIXED_LAYOUT_FORMATS: BookFormat[] = ["cbz", "cbr", "pdf"];
export const REFLOWABLE_FORMATS: BookFormat[] = ["epub", "mobi", "azw", "azw3", "fb2"];

export const isFixedLayout = (format: BookFormat): boolean =>
    FIXED_LAYOUT_FORMATS.includes(format);

export const isReflowable = (format: BookFormat): boolean =>
    REFLOWABLE_FORMATS.includes(format);

export const FORMAT_DISPLAY_NAMES: Record<BookFormat, string> = {
    epub: 'EPUB',
    mobi: 'MOBI',
    azw: 'AZW',
    azw3: 'AZW3',
    fb2: 'FB2',
    cbz: 'CBZ',
    cbr: 'CBR',
    pdf: 'PDF',
    audiobook: 'Audiobook',
};

export const FORMAT_COLORS: Record<BookFormat, string> = {
    epub: "#111111",
    mobi: "#2b2b2b",
    azw: "#2b2b2b",
    azw3: "#2b2b2b",
    fb2: "#454545",
    cbz: "#5f5f5f",
    cbr: "#5f5f5f",
    pdf: "#7a7a7a",
    audiobook: "#111111",
};

export type HighlightColor = 'yellow' | 'green' | 'blue' | 'red' | 'orange' | 'purple';

export type PdfZoomMode = "custom" | "page-fit" | "width-fit";

export interface PdfViewState {
    page: number;
    totalPages: number;
    zoom: number;
    zoomMode: PdfZoomMode;
    presentationMode?: 'scroll' | 'paged' | 'two-page';
}

export interface BookSourceFolder {
    root: string;
    name: string;
    relativePath: string;
}

export interface Book {
    id: string;
    title: string;
    author: string;
    filePath: string;
    /** Original folder membership, independent of storage paths and shelves. */
    sourceFolders?: BookSourceFolder[];
    storagePath?: string; 
    format: BookFormat;
    contentHash?: string;
    coverPath?: string;
    coverExtractionDone?: boolean;
    description?: string;
    publisher?: string;
    publishedDate?: string;
    language?: string;
    isbn?: string;
    fileSize: number;
    addedAt: Date;
    lastReadAt?: Date;
    progress: number; 
    currentLocation?: string; 
    lastClickFraction?: number; 
    
    pageProgress?: {
        currentPage: number;
        endPage?: number;
        totalPages: number;
        range: string;
    };
    pdfViewState?: PdfViewState;
    locations?: string; 
    category?: string;
    tags: string[];
    rating?: number; 
    isFavorite: boolean;
    
    manualCompletionState?: "read" | "unread";
    
    progressBeforeFinish?: number;
    
    readingTime: number; 
    completedAt?: Date; 
    
    syncedWithoutFile?: boolean;

    blobHash?: string;

    coverBlobHash?: string;
    /** Cover replacement/removal time, independent of metadata and reading. */
    coverUpdatedAt?: string;

    /** Companion human-narrated audiobook (attachable to any book). */
    audioTrack?: BookAudioTrack;

    /** Series or collection name this book belongs to */
    series?: string;

    /** Position or sequence volume within the series (e.g. 1, 2, 2.5) */
    seriesIndex?: number;

    /**
     * When the user last changed the book's details (title, favourite, tags,
     * rating, finished, series...). Sync keeps the newer edit whole, so
     * removing a tag or a favourite also reaches the other devices.
     */
    metadataUpdatedAt?: string;
    /** `metadataUpdatedAt` of the version the last edit was made on (sync conflicts). */
    metadataBaseAt?: string;
}

export interface AudioChapter {
    id: string;
    title: string;
    startSec: number;
    endSec: number;
}

export interface AudioTrackPart {
    title: string;
    url: string;
    mime?: string;
    durationSec: number;
}

export type BookAudioTrackFormat = BookAudioTrack["format"];

export interface BookAudioTrack {
    /** Local path to the audio file, or streaming URL / path of the first part */
    filePath: string;
    format: "m4b" | "mp3" | "aac" | "m4a" | "opus" | "ogg" | "flac";
    durationSec: number;
    currentPositionSec: number;
    playbackSpeed: number;
    chapters: AudioChapter[];
    parts?: AudioTrackPart[];
    lastListenedAt?: string;
}

export interface ReadingProgress {
    bookId: string;
    location: string;
    percentage: number;
    lastUpdated: Date;
    readingTime: number; 
    pagesRead: number;
}

export interface Annotation {
    id: string;
    bookId: string;
    referenceId?: string;
    type: "highlight" | "note" | "bookmark";
    location: string;
    selectedText?: string;
    noteContent?: string;
    color?: HighlightColor;
    createdAt: Date;
    updatedAt?: Date;
    /** `updatedAt` of the version the last edit was made on (sync conflicts). */
    baseUpdatedAt?: Date;
    
    pageNumber?: number;
    pdfAnnotationType?: 'highlight' | 'drawing' | 'textNote';
    drawingData?: string;
    textNoteContent?: string;
    rect?: { x: number; y: number; width: number; height: number };
    rects?: Array<{ x: number; y: number; width: number; height: number }>;
    strokeWidth?: number;
    chapterTitle?: string;
    chapterIndex?: number;
    sourceUrl?: string;
    sourceTitle?: string;
}

export interface SmartShelfRule {
    field: "author" | "series" | "tag" | "category" | "format" | "status" | "favorite";
    operator: "equals" | "contains";
    value: string;
}
export interface SmartShelfDefinition {
    mode: "all" | "any";
    conditions: SmartShelfRule[];
}

export interface Collection {
    /** Optional top-level parent; sub-shelves retain independent membership. */
    parentId?: string;
    id: string;
    name: string;
    description?: string;
    bookIds: string[];
    kind: "general";
    createdAt: Date;
    updatedAt?: Date;
    groupBySeries?: boolean;
    smartRules?: SmartShelfDefinition;
}

export type TombstoneEntity = "book" | "annotation" | "collection" | "feed" | "rss_article" | "vocabulary" | "collection_book";

export interface DeletionTombstone {
    
    entityId: string;
    
    entityType: TombstoneEntity;
    
    deletedAt: string;

    /** Content hash of a deleted book so duplicate offline imports stay deleted. */
    contentHash?: string;
}

export type ReaderTheme = "light" | "sepia" | "dark";
export type FontFamily = "original" | "serif" | "sans" | "mono";
export type ReadingFlow = "paged" | "scroll" | "auto";
export type PageLayout = "single" | "double" | "auto";
export type PageAnimation = "slide" | "fade" | "instant";

export interface ReaderSettings {
    theme: ReaderTheme;
    fontFamily: FontFamily;
    fontSize: number; 
    lineHeight: number; 
    letterSpacing: number; 
    paragraphSpacing: number; 
    textAlign: "left" | "justify" | "center";
    hyphenation: boolean;
    margins: number; 
    flow: ReadingFlow;
    layout: PageLayout;
    brightness: number; 
    fullscreen: boolean;
    pageAnimation: PageAnimation;
    toolbarAutoHide: boolean;
    autoHideDelay: number; 
    zoom: number; 
    wordSpacing: number; 
    forcePublisherStyles: boolean; 
    
    prefetchDistance: number; 
    enableAnimations: boolean;
    virtualScrolling: boolean; 
    mediaOverlaySpeed?: number;
}

export type LibraryViewMode = "grid" | "list" | "compact";
export type LibrarySortBy = "title" | "author" | "dateAdded" | "lastRead" | "progress" | "rating";
export type LibrarySortOrder = "asc" | "desc";
export type LibraryStatusFilter = "all" | "unread" | "reading" | "completed";

export interface CliSettings {
    /** The user wants the `theorem` CLI symlink active in ~/.local/bin */
    enabled: boolean;
}

export interface AppSettings {
    sidebarCollapsed: boolean;
    libraryViewMode: LibraryViewMode;
    librarySortBy: LibrarySortBy;
    librarySortOrder: LibrarySortOrder;
    scanFolders: string[];
    cacheSize: number; 
    theme: "light" | "dark" | "system";
    accentColor: string;
    readerSettings: ReaderSettings;
    vocabulary: VocabularySettings;
    tts: TtsSettings;
    vault: VaultIntegrationSettings;
    deviceSync: DeviceSyncSettings;
    cli: CliSettings;
    hasCompletedOnboarding: boolean;
    showDailyHighlight: boolean;
    /** Legacy preference retained for older peers; Library no longer shows progress panels. */
    hideReadingMotivation?: boolean;
    speedReadEnabled: boolean;
    goalNotifications: boolean;
    dailyReminderTime: string;
    syncNotifications: boolean;
    rssRetentionDays: number;
    rssKeepUnread: boolean;
}

export interface PairedDevice {
    deviceId: string;
    deviceName: string;
    
    irohNodeId: string;
    lastIp: string;
    lastPort: number;
    pairedAt: string;
    lastSyncAt?: string;
    
    fingerprint?: string;
    
    peerRelayUrl?: string;
    
    syncDocId?: string;

    /** The sync protocol the device last reported (0: an older version). */
    protocol?: number;
}

export interface DeviceSyncSettings {
    
    deviceId: string;
    
    deviceName: string;
    
    pairedDevices: PairedDevice[];
    
    syncOnConnect: boolean;
    
    autoSyncEnabled: boolean;
}

export interface DeviceIdentityInfo {
    deviceId: string;
    deviceName: string;
    publicKeyHex: string;
    fingerprint?: string;
}

export interface SyncServerInfo {
    ip: string;
    port: number;
    running: boolean;
}

export interface PairingQrData {
    qrSvg: string;
    pairingCode: string;
}

export type DeviceSyncStatus = "idle" | "hosting" | "pairing" | "connecting" | "syncing" | "synced" | "error";

/**
 * Two devices edited the same item without seeing each other's change. The
 * newer edit is in use; the other one is kept here so the user can see it
 * and switch to it (from Rust: `sqlite_list_sync_conflicts`).
 */
export interface SyncConflict {
    id: string;
    entityType: "book" | "annotation";
    entityId: string;
    /** The book's title, or the highlighted text. */
    label: string;
    /** "local": this device's edit is in use; "remote": the other device's. */
    winner: "local" | "remote";
    /** The fields that differ: the values in use… */
    kept: Record<string, unknown>;
    /** …and the values that were replaced. */
    discarded: Record<string, unknown>;
    keptAt: number;
    discardedAt: number;
    detectedAt: number;
}

export type DictionaryProvider = "stardict" | "free-dictionary-api";

export interface VocabularySettings {
    vocabularyEnabled: boolean;
    showPronunciation: boolean;
    playPronunciationAudio: boolean;
}

export interface TtsSettings {
    enabled: boolean;
    voice: string;
    speed: number;
}

export type VaultExportPreset = "obsidian" | "logseq" | "minimalist" | "custom";
export type VaultHighlightGrouping = "by_chapter" | "flat";

export interface VaultIntegrationSettings {
    enabled: boolean;
    vaultPath: string;
    autoExportHighlights: boolean;
    
    highlightsFileName: string;
    vocabularyFileName: string;
    exportPreset?: VaultExportPreset;
    customTemplate?: string;
    highlightGrouping?: VaultHighlightGrouping;
}

export interface VocabularyMeaning {
    partOfSpeech?: string;
    definitions: string[];
    examples?: string[];
    synonyms?: string[];
    antonyms?: string[];
    provider: DictionaryProvider;
}

export interface VocabularyTerm {
    id: string;
    term: string;
    normalizedTerm: string;
    language: string;
    phonetic?: string;
    audioUrl?: string;
    meanings: VocabularyMeaning[];
    providerHistory: DictionaryProvider[];
    createdAt: Date;
    updatedAt?: Date;
    lookupCount?: number;
    tags?: string[];
    contexts?: string[];
    /** Where the word was looked up (kept from older versions). */
    sourceBookId?: string;
    contextSentence?: string;
}

export interface InstalledDictionary {
    id: string;
    name: string;
    language: string;
    format: "stardict" | "mdx";
    sizeBytes: number;
    importedAt: Date;
}

export interface DailyReadingActivity {
    date: string; 
    minutes: number;
    booksRead: string[]; 
}

export interface RhythmState {
    version: 1;
    activatedOn: string;
    days: Record<string, Record<string, number>>;
    goals: Record<string, { stamp: string; id: string; days: number }>;
    awards: Record<string, number>;
}

export interface ReadingStats {
    rhythm?: RhythmState;
    totalReadingTime: number; 
    booksCompleted: number;
    averageReadingSpeed: number; 
    currentStreak: number; 
    longestStreak: number; 
    dailyGoal: number; 
    yearlyBookGoal: number;
    booksReadThisYear: number;
    dailyActivity: DailyReadingActivity[]; 
    lastReadDate?: string; 
    lastGoalNotifiedDate?: string;
    lastDailyReminderDate?: string;
}

export interface RssFeed {
    id: string;
    title: string;
    url: string;           
    siteUrl?: string;      
    description?: string;
    iconUrl?: string;
    lastFetched?: Date;
    addedAt: Date;
    errorMessage?: string;
    unreadCount: number;
}

export interface RssArticle {
    id: string;
    feedId: string;
    guid?: string;
    title: string;
    author?: string;
    url: string;           
    content: string;       
    summary?: string;
    fullContent?: string;
    contentSource?: 'feed' | 'extracted';
    imageUrl?: string;
    publishedAt?: Date;
    fetchedAt: Date;
    isRead: boolean;
    isFavorite: boolean;
    /** Explicitly saved for offline reading — content kept permanently in SQLite. */
    isSaved: boolean;
    progress?: number;
}

export type AppRoute = "library" | "reader" | "vocabulary" | "settings" | "annotations" | "statistics" | "shelves" | "bookmarks" | "feeds" | "opds";

/** Filters of the Workbench (highlights, notes, words). Bookmarks is a sibling page, see WorkbenchTabs. */
export type WorkbenchFilter = "all" | "highlights" | "notes" | "vocabulary";

export interface UIState {
    currentRoute: AppRoute;
    currentBookId?: string;
    readerToolbarVisible: boolean;
    searchQuery: string;
    searchCommittedQuery: string;
    selectedBooks: string[];
    isLoading: boolean;
    loadingMessage?: string;
    error?: string;
    vaultSyncStatus: "idle" | "syncing" | "synced" | "error";
    vaultSyncMessage?: string;
    vaultSyncAt?: string;
    deviceSyncStatus: DeviceSyncStatus;
    deviceSyncMessage?: string;
    deviceSyncAt?: string;
    activeSyncPeerId?: string;
    
    downloadingBookId?: string;

    /** One-shot target for the reader: set when navigating to a bookmark or
     *  annotation from a list, consumed by the reader when the book opens. */
    pendingReaderLocation?: string;
    /** One-shot: open the reader straight into Immersion / Audiobook playback bar. */
    pendingReaderListen?: boolean;

    /** One-shot: the Workbench tab to show next time it is visible (set by the Bookmarks page's tabs). */
    workbenchFilterRequest?: WorkbenchFilter;
    
    hasHydrated: boolean;
}

export interface DocLocation {
    cfi: string;
    percentage: number;
    tocItem?: {
        label: string;
        href: string;
    };
    pageItem?: {
        label: string;
    };
    
    pageInfo?: {
        currentPage: number;      
        endPage?: number;         
        totalPages: number;       
        range?: string;           
        isEstimated?: boolean;    
    };
    /** True when the reader turned the page (button, key, swipe, scroll), not a jump the app made. */
    byUser?: boolean;
}

export interface TocItem {
    label: string;
    href: string;
    subitems?: TocItem[];
}

export interface DocMetadata {
    title: string;
    author: string;
    description?: string;
    publisher?: string;
    language?: string;
    pubdate?: string;
    identifier?: string;
    cover?: string;
    creator?: string;
    producer?: string;
    pdfVersion?: string;
    pageSize?: string;
    series?: string;
    seriesIndex?: number;
    seriesTotal?: number;
    /** Files embedded in a PDF. */
    attachments?: { key: string; name: string; size?: number; description?: string }[];
}

export interface SearchResult {
    cfi: string;
    excerpt: string;
}

export interface BookSection {
    label: string;
    href: string;
    fraction: number; 
    index: number;
}

export interface ThemeSettings {
    fontFamily?: string;
    fontSize?: number;
    lineHeight?: number;
    letterSpacing?: number;
    wordSpacing?: number;
    paragraphSpacing?: number;
    textAlign?: "left" | "justify" | "center";
    textColor?: string;
    backgroundColor?: string;
    linkColor?: string;
    flow?: ReadingFlow;
    layout?: PageLayout;
    margins?: number;
    zoom?: number;
    hyphenation?: boolean;
    forcePublisherStyles?: boolean;
}

export type { ThemeSettings as ReaderThemeSettings };

export interface OpdsCatalog {
    id: string;
    title: string;
    url: string;
    isPreset?: boolean;
    description?: string;
    icon?: string;
    /** HTTP Basic credentials, kept on this device only and never synced. */
    auth?: import("./opds").OpdsCredentials;
}

export type {
    CatalogSearchMedia,
    OpdsAcquisition,
    OpdsAcquisitionKind,
    OpdsAuthFlow,
    OpdsCredentials,
    OpdsDialect,
    OpdsDownloadedFile,
    OpdsEntry,
    OpdsErrorKind,
    OpdsFacet,
    OpdsFacetGroup,
    OpdsFeed,
    OpdsFeedKind,
    OpdsFormat,
    OpdsGroup,
    OpdsLink,
    OpdsLoaded,
    OpdsNavItem,
    OpdsOutcome,
    OpdsPrice,
    OpdsSearchRef,
    OpdsSeries,
} from "./opds";
