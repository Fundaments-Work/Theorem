// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/core/lib/reading-records", () => ({queueReadingChunk:vi.fn()}));
vi.mock("../src/core/lib/reading-rhythm", () => ({prepareReadingRhythm:vi.fn().mockResolvedValue(undefined),recordReadingRhythm:vi.fn().mockResolvedValue(undefined)}));
import { useReadingTime } from "../src/features/reader/hooks/useReadingTime";
import { queueReadingChunk } from "../src/core/lib/reading-records";
import { recordReadingRhythm } from "../src/core/lib/reading-rhythm";
import { useSettingsStore, useLibraryStore } from "../src/core/store";

(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
let root: Root | undefined;
const addTime = vi.fn();
let hookApi: ReturnType<typeof useReadingTime> | undefined;
function Probe({ docId = "book" }: { docId?: string }) {
    hookApi = useReadingTime({ currentBookId: docId, addReadingTime: addTime });
    return null;
}
function mount(docId = "book") { root=createRoot(document.createElement("div")); act(() => root!.render(<Probe docId={docId} />)); }
beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026,9,31,12));
    Object.defineProperty(document,"hidden",{value:false,configurable:true});
    useSettingsStore.setState(state => ({stats:{...state.stats,totalReadingTime:0,dailyActivity:[],rhythm:undefined}}));
    addTime.mockClear();
    vi.mocked(queueReadingChunk).mockClear();
    vi.mocked(recordReadingRhythm).mockClear();
    hookApi = undefined;
});
afterEach(() => { act(() => root?.unmount()); root=undefined; vi.useRealTimers(); });
describe("recording visible reading intervals", () => {
    it("keeps time from short sessions when the reader closes", () => {
        mount();
        act(() => vi.advanceTimersByTime(30_000));
        act(() => root!.unmount()); root=undefined;
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(0.5);
        expect(addTime).toHaveBeenCalledWith("book",0.5);
    });
    it("assigns both sides of local midnight to their own day", () => {
        vi.setSystemTime(new Date(2026,9,31,23,59,30));
        mount();
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.dailyActivity).toEqual([
            {date:"2026-10-31",minutes:0.5,booksRead:["book"]},
            {date:"2026-11-01",minutes:0.5,booksRead:["book"]},
        ]);
    });
    it("does not start timing a hidden document", () => {
        Object.defineProperty(document,"hidden",{value:true,configurable:true});
        mount();
        act(() => vi.advanceTimersByTime(60_000));
        act(() => root!.unmount()); root=undefined;
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(0);
    });
    it("uses elapsed time rather than a corrected wall clock", () => {
        mount();
        act(() => vi.advanceTimersByTime(30_000));
        vi.setSystemTime(new Date(2026,9,30,12,0,30));
        act(() => vi.advanceTimersByTime(30_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(1);
    });
    it("pauses while the window is unfocused and resumes on focus", () => {
        mount();
        act(() => vi.advanceTimersByTime(30_000));
        act(() => window.dispatchEvent(new Event("blur")));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(0.5);
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(0.5);
        act(() => window.dispatchEvent(new Event("focus")));
        act(() => vi.advanceTimersByTime(30_000));
        act(() => root!.unmount()); root = undefined;
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(1);
    });
    it("resumes after a blur pause when input reaches the reader frame", () => {
        mount();
        act(() => vi.advanceTimersByTime(30_000));
        act(() => window.dispatchEvent(new Event("blur")));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(0.5);
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(0.5);
        act(() => document.dispatchEvent(new Event("pointerdown")));
        act(() => vi.advanceTimersByTime(30_000));
        act(() => root!.unmount()); root = undefined;
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(1);
    });
    it("stops crediting time after three idle minutes until activity resumes", () => {
        mount();
        act(() => vi.advanceTimersByTime(180_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(3);
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(3);
        act(() => document.dispatchEvent(new Event("pointerdown")));
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(4);
    });
    it("records daily reading, chunks, and rhythm for RSS feed articles without touching book library state", () => {
        const realAddTime = useLibraryStore.getState().addReadingTime;
        function RssProbe() {
            hookApi = useReadingTime({ currentBookId: "rss:article-42", addReadingTime: realAddTime });
            return null;
        }
        root = createRoot(document.createElement("div"));
        act(() => root!.render(<RssProbe />));
        act(() => vi.advanceTimersByTime(90_000));
        act(() => root!.unmount());
        root = undefined;
        const stats = useSettingsStore.getState().stats;
        expect(stats.totalReadingTime).toBe(1.5);
        expect(stats.dailyActivity).toEqual([
            { date: "2026-10-31", minutes: 1.5, booksRead: ["rss:article-42"] },
        ]);
        expect(queueReadingChunk).toHaveBeenNthCalledWith(1, "2026-10-31", 1, "rss:article-42");
        expect(queueReadingChunk).toHaveBeenNthCalledWith(2, "2026-10-31", 0.5, "rss:article-42");
        expect(recordReadingRhythm).toHaveBeenLastCalledWith("2026-10-31", expect.any(String), 90);
    });
    it("treats page turns inside the reader frame as reading activity", () => {
        mount("rss:article-99");
        act(() => vi.advanceTimersByTime(180_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(3);
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(3);
        act(() => hookApi?.recordPageTurn(180));
        act(() => vi.advanceTimersByTime(60_000));
        expect(useSettingsStore.getState().stats.totalReadingTime).toBe(4);
    });
});
