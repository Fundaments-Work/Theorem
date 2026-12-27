// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/lib/reading-records", () => ({ queueReadingChunk: vi.fn() }));
vi.mock("../src/core/lib/reading-rhythm", () => ({
    prepareReadingRhythm: vi.fn().mockResolvedValue(undefined),
    recordReadingRhythm: vi.fn().mockResolvedValue(undefined),
}));

const captured: { onLocationChange?: (loc: any) => void; onActivity?: () => void } = {};
vi.mock("../src/features/reader/components/ReaderViewport", () => ({
    ReaderViewport: (props: any) => {
        captured.onLocationChange = props.onLocationChange;
        captured.onActivity = props.onActivity;
        return null;
    },
}));
vi.mock("../src/features/reader/hooks/useReaderBookLoader", () => ({
    useReaderBookLoader: () => ({
        file: null,
        isLoading: false,
        initialLocation: undefined,
        loadError: null,
        setInitialFraction: vi.fn(),
        setLoadError: vi.fn(),
    }),
}));
vi.mock("../src/features/reader/hooks/useReaderAudioAndTts", () => ({
    useReaderAudioAndTts: () => ({
        ttsState: { status: "stopped" },
        isExternalNarrationPlaying: false,
        audioRef: { current: null },
        audiobookBarRef: { current: null },
        immersionPlayerRef: { current: null },
        stopNarration: vi.fn(),
        startTts: vi.fn(),
        pauseTts: vi.fn(),
        stopTts: vi.fn(),
        setTtsSpeed: vi.fn(),
        setTtsVoice: vi.fn(),
        activeAudioBook: null,
        audioBookPartIndex: 0,
        setAudioBookPartIndex: vi.fn(),
        setAudioBookParts: vi.fn(),
        audioBookParts: [],
        currentAudioBookPart: null,
    }),
}));
vi.mock("../src/features/reader/hooks/useReaderAnnotationsAndDictionary", () => ({
    useReaderAnnotationsAndDictionary: () => ({
        annotations: [],
        activeCFI: null,
        activeHighlight: null,
        handleTextSelected: vi.fn(),
        handleViewportTap: vi.fn(),
        shouldForceViewportTap: vi.fn(),
        saveHighlight: vi.fn(),
        removeHighlight: vi.fn(),
        updateHighlightColor: vi.fn(),
        updateHighlightNote: vi.fn(),
        dictionaryResult: null,
        dictionaryLoading: false,
        lookupWord: vi.fn(),
        closeDictionary: vi.fn(),
    }),
}));

import { ReaderPage } from "../src/features/reader/Reader";
import { FoliateEngine } from "../src/features/reader/engines/foliate-engine";
import { useReadingTime } from "../src/features/reader/hooks/useReadingTime";
import { useLibraryStore, useRssStore, useSettingsStore, useUIStore } from "../src/core/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let hookApi: ReturnType<typeof useReadingTime> | undefined;

function ActivityProbe() {
    hookApi = useReadingTime({ currentBookId: "rss:article-1", addReadingTime: useLibraryStore.getState().addReadingTime });
    return null;
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 31, 12));
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    useSettingsStore.setState((state) => ({
        stats: { ...state.stats, totalReadingTime: 0, dailyActivity: [], rhythm: undefined },
    }));
    useRssStore.setState({ currentArticle: null });
    useUIStore.setState({ currentRoute: "reader", currentBookId: null });
    captured.onLocationChange = undefined;
    captured.onActivity = undefined;
    hookApi = undefined;
});

afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    vi.useRealTimers();
});

describe("RSS article reading time", () => {
    it("wakes an idle reading session when markActivity is called", () => {
        root = createRoot(document.createElement("div"));
        act(() => root!.render(<ActivityProbe />));
        act(() => vi.advanceTimersByTime(180_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(3);
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(3);
        act(() => hookApi?.markActivity());
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(4);
    });

    it("forwards section iframe activity events to onActivity until destroyed", () => {
        const onActivity = vi.fn();
        const engine = new FoliateEngine({ onActivity });
        const doc = document.implementation.createHTMLDocument("section");
        (engine as any).attachActivityListeners(doc);
        for (const name of ["pointerdown", "wheel", "touchstart", "keydown", "scroll"]) {
            doc.dispatchEvent(new Event(name));
        }
        expect(onActivity).toHaveBeenCalledTimes(5);
        engine.destroy();
        doc.dispatchEvent(new Event("wheel"));
        expect(onActivity).toHaveBeenCalledTimes(5);
    });

    it("keeps accumulating reading time for an RSS article across location changes past the idle cutoff", () => {
        const article = {
            id: "article-7",
            feedId: "feed-1",
            title: "An article",
            url: "https://example.test/article",
            author: null,
            summary: "",
            content: "<p>Hello</p>",
            fullContent: "<p>Hello</p>",
            publishedAt: 0,
            fetchedAt: 0,
            isSaved: false,
            read: false,
            progress: 0,
            readingTime: 0,
        } as any;
        useRssStore.setState({ currentArticle: article });
        root = createRoot(document.createElement("div"));
        act(() => root!.render(<ReaderPage />));
        expect(captured.onLocationChange).toBeTypeOf("function");
        expect(captured.onActivity).toBeTypeOf("function");

        act(() => captured.onLocationChange!({ cfi: "/4/2", percentage: 0.1 }));
        expect(useRssStore.getState().currentArticle?.progress).toBe(0.1);
        act(() => vi.advanceTimersByTime(180_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(3);
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(3);

        // A new location in the same RSS article must wake the idle timer.
        act(() => captured.onLocationChange!({ cfi: "/4/3", percentage: 0.2 }));
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(4);
        expect(useSettingsStore.getState().stats.dailyActivity[0]?.booksRead).toContain("rss:article-7");

        // In-frame activity keeps the timer awake without a location change.
        act(() => vi.advanceTimersByTime(180_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(6);
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(6);
        act(() => captured.onActivity!());
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(7);
    });
});
