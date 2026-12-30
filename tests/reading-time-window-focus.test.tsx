// @vitest-environment jsdom
/**
 * Tauri reading time uses OS window focus, not DOM blur: DOM blur fires when
 * focus moves into the reader iframe and once paused the timer never resumed
 * on page turns/input (#273 follow-up).
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let focusHandler: ((event: { payload: boolean }) => void) | undefined;
vi.mock("@tauri-apps/api/event", () => ({
    listen: vi.fn(async () => () => {}),
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
    getCurrentWebviewWindow: () => ({
        onFocusChanged: async (handler: (event: { payload: boolean }) => void) => {
            focusHandler = handler;
            return () => { focusHandler = undefined; };
        },
    }),
}));
vi.mock("../src/core/lib/reading-records", () => ({ queueReadingChunk: vi.fn() }));
vi.mock("../src/core/lib/reading-rhythm", () => ({
    prepareReadingRhythm: vi.fn().mockResolvedValue(undefined),
    recordReadingRhythm: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => true,
}));

import { useReadingTime } from "../src/features/reader/hooks/useReadingTime";
import { useSettingsStore } from "../src/core/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
const addTime = vi.fn();

function Probe() {
    useReadingTime({ currentBookId: "rss:article-focus", addReadingTime: addTime });
    return null;
}

beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 31, 12));
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    useSettingsStore.setState((state) => ({
        stats: { ...state.stats, totalReadingTime: 0, dailyActivity: [], rhythm: undefined },
    }));
    addTime.mockClear();
    focusHandler = undefined;
    root = createRoot(document.createElement("div"));
    await act(async () => {
        root!.render(<Probe />);
        await Promise.resolve();
        await Promise.resolve();
    });
});

afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    vi.useRealTimers();
});

describe("reading time window focus", () => {
    it("keeps counting when DOM blur comes from focusing the reader iframe", () => {
        expect(focusHandler).toBeDefined();
        act(() => {
            vi.advanceTimersByTime(60_000);
            window.dispatchEvent(new Event("blur"));
            vi.advanceTimersByTime(60_000);
        });
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(2);
    });

    it("pauses when the OS window loses focus and resumes on focus or input", () => {
        act(() => {
            vi.advanceTimersByTime(30_000);
            focusHandler!({ payload: false });
            vi.advanceTimersByTime(60_000);
        });
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(0.5);
        act(() => {
            focusHandler!({ payload: true });
            vi.advanceTimersByTime(30_000);
            root!.unmount();
        });
        root = undefined;
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(1);
    });
});
