// @vitest-environment jsdom
/** Audiobook generation started from the reader, which may close before it finishes. */
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/core/types";

const h = vi.hoisted(() => {
    const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();
    return { listeners, calls: [] as string[] };
});
vi.mock("@tauri-apps/api/event", () => ({
    listen: async (n: string, cb: (e: { payload: unknown }) => void) => {
        if (!h.listeners.has(n)) h.listeners.set(n, new Set());
        h.listeners.get(n)!.add(cb);
        return () => { h.listeners.get(n)?.delete(cb); };
    },
}));
vi.mock("@tauri-apps/api/core", () => ({
    invoke: async (cmd: string) => { h.calls.push(cmd); return null; },
    convertFileSrc: (p: string) => p,
}));
vi.mock("../src/core/lib/env", async (o) => ({
    ...(await o<typeof import("../src/core/lib/env")>()), isTauri: () => true, isTauriDesktop: () => true, isAndroid: () => false,
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import { useLibraryStore } from "../src/core/store";
import { useReaderAudioAndTts } from "../src/features/reader/hooks/useReaderAudioAndTts";
import { renderHook } from "./test-utils/render-hook";

const openReader = () => renderHook(() => useReaderAudioAndTts({
    currentBookId: "b1",
    readerRef: { current: { getAllSectionsForAudio: async () => [{ id: "s", title: "S", text: "Hello" }] } as never },
    isPdfFormat: false, ttsEnabled: false, immersionMode: false, mediaOverlay: null, ttsVoice: "v", ttsSpeed: 1,
    ttsState: "idle", setTtsState: () => {}, ttsData: null, setTtsData: () => {}, setRoute: () => {},
}));
const emit = (name: string, payload: unknown) => act(async () => {
    for (const cb of [...(h.listeners.get(name) ?? [])]) cb({ payload });
});
const finish = (error: string | null = null) => emit("audiobook-gen-done", {
    bookId: "b1", path: error ? null : "/audio/b1.opus", durationSec: 60, chapters: [], error,
});
const audioFile = () => useLibraryStore.getState().getBook("b1")?.audioTrack?.filePath;
const listenerCount = () => [...h.listeners.values()].reduce((n, set) => n + set.size, 0);

describe("audiobook generation", () => {
    beforeEach(() => {
        h.listeners.clear();
        h.calls.length = 0;
        useLibraryStore.setState({ books: [{ id: "b1", title: "B", author: "a", format: "epub", filePath: "/b1", fileSize: 1,
            addedAt: new Date(), progress: 0, tags: [], isFavorite: false, readingTime: 0 } as Book] });
    });

    it("attaches the finished file while the reader is open", async () => {
        const r = openReader();
        await act(async () => { await r.result.current!.handleGenerateAudiobook(); });
        expect(h.calls).toContain("generate_audiobook");
        await finish();
        expect(audioFile()).toBe("/audio/b1.opus");
        expect(r.result.current!.audioGenProgress).toBeNull();
        expect(h.calls).not.toContain("tts_engine_unload");
        expect(listenerCount()).toBe(0);
        r.unmount();
    });

    it("attaches the finished file after the reader closed, then frees the voice model", async () => {
        const r = openReader();
        await act(async () => { await r.result.current!.handleGenerateAudiobook(); });
        r.unmount();
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        expect(h.calls).not.toContain("generate_audiobook_cancel");
        expect(h.calls).not.toContain("tts_engine_unload");
        await finish();
        expect(audioFile()).toBe("/audio/b1.opus");
        expect(h.calls).toContain("tts_engine_unload");
        expect(listenerCount()).toBe(0);
    });

    it("shows the running progress in a reopened reader and does not start twice", async () => {
        const first = openReader();
        await act(async () => { await first.result.current!.handleGenerateAudiobook(); });
        first.unmount();
        await emit("audiobook-gen-progress", { bookId: "b1", current: 3, total: 9 });

        const second = openReader();
        expect(second.result.current!.audioGenProgress).toEqual({ current: 3, total: 9 });
        await act(async () => { await second.result.current!.handleGenerateAudiobook(); });
        expect(h.calls.filter((c) => c === "generate_audiobook")).toHaveLength(1);
        await finish("cancelled");
        expect(second.result.current!.audioGenProgress).toBeNull();
        expect(audioFile()).toBeUndefined();
        second.unmount();
    });
});
