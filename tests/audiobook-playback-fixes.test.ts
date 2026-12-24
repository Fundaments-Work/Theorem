// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mergeBooks } from "../src/core/lib/sync-import";
import { immersionPlayer } from "../src/features/reader/audio/ImmersionPlayer";
import { PlaylistAudio } from "../src/features/reader/audio/PlaylistAudio";
import type { Book } from "../src/core/types";

class StubAudioElement extends EventTarget {
    src = "";
    preload = "metadata";
    playbackRate = 1;
    muted = false;
    volume = 1;
    currentTime = 0;
    duration = NaN;
    paused = true;
    error: { code: number } | null = null;
    playCalls = 0;
    setAttribute = vi.fn();
    remove = vi.fn();
    play(): Promise<void> {
        this.playCalls += 1;
        this.paused = false;
        this.dispatchEvent(new Event("play"));
        return Promise.resolve();
    }
    pause(): void {
        if (this.paused) return;
        this.paused = true;
        this.dispatchEvent(new Event("pause"));
    }
}

class PauseOnSrcAudio extends EventTarget {
    private _src = "";
    preload = "metadata";
    playbackRate = 1;
    muted = false;
    volume = 1;
    currentTime = 0;
    duration = NaN;
    paused = true;
    error: { code: number } | null = null;
    playCalls = 0;
    setAttribute = vi.fn();
    remove = vi.fn();
    get src() { return this._src; }
    set src(value: string) {
        this._src = value;
        if (!this.paused) {
            this.paused = true;
            this.dispatchEvent(new Event("pause"));
        }
    }
    play(): Promise<void> {
        this.playCalls += 1;
        this.paused = false;
        this.dispatchEvent(new Event("play"));
        return Promise.resolve();
    }
    pause(): void {
        if (this.paused) return;
        this.paused = true;
        this.dispatchEvent(new Event("pause"));
    }
}

describe("Audiobook playback & sync regressions", () => {
    const origAudio = globalThis.Audio;

    beforeEach(() => {
        // @ts-expect-error test stub
        globalThis.Audio = StubAudioElement;
    });

    afterEach(() => {
        globalThis.Audio = origAudio;
        vi.restoreAllMocks();
    });

    it("PlaylistAudio preserves play intent when seeking to another part before 'playing' fires and proxies muted/volume", async () => {
        const playlist = new PlaylistAudio([
            { title: "Part 1", url: "https://archive.org/download/holmes/01.mp3", durationSec: 100 },
            { title: "Part 2", url: "https://archive.org/download/holmes/02.mp3", durationSec: 120 },
        ]);
        const el = playlist.element as unknown as StubAudioElement;

        // Start playback (while element is still paused awaiting network/metadata).
        const playPromise = playlist.play();
        playlist.paused = true; // simulate pre-'playing' state while connecting
        // Seek into Part 2 (130s -> local offset 30s in Part 2).
        playlist.currentTime = 130;
        await playPromise;

        expect(playlist.src).toBe("https://archive.org/download/holmes/02.mp3");
        expect(el.playCalls).toBeGreaterThanOrEqual(2);

        // Toggle mute cleanly via PlaylistAudio properties.
        playlist.muted = true;
        expect(playlist.muted).toBe(true);
        expect(el.muted).toBe(true);

        playlist.volume = 0.6;
        expect(playlist.volume).toBe(0.6);
        expect(el.volume).toBe(0.6);
    });

    it("PlaylistAudio ignores the load pause during a part switch and reports the new duration", async () => {
        const orig = globalThis.Audio;
        // @ts-expect-error test stub
        globalThis.Audio = PauseOnSrcAudio;
        try {
            const playlist = new PlaylistAudio([
                { title: "Part 1", url: "https://archive.org/download/holmes/01.mp3", durationSec: 0 },
                { title: "Part 2", url: "https://archive.org/download/holmes/02.mp3", durationSec: 0 },
            ]);
            const el = playlist.element as unknown as PauseOnSrcAudio;
            const pauseEvents = vi.fn();
            const durationChange = vi.fn();
            playlist.addEventListener("pause", pauseEvents);
            playlist.addEventListener("durationchange", durationChange);

            el.duration = 100;
            el.dispatchEvent(new Event("loadedmetadata"));
            expect(playlist.duration).toBe(100);

            await playlist.play();
            expect(el.paused).toBe(false);

            // Seeking into the next part loads a new src, which resets the
            // element and emits a pause event that must not cancel playback.
            playlist.currentTime = 130;
            expect(el.src).toBe("https://archive.org/download/holmes/02.mp3");
            expect(pauseEvents).not.toHaveBeenCalled();
            expect(playlist.paused).toBe(false);

            el.duration = 120;
            el.dispatchEvent(new Event("loadedmetadata"));
            expect(playlist.duration).toBe(220);
            expect(durationChange).toHaveBeenCalled();
            expect(el.playCalls).toBeGreaterThanOrEqual(2);
            expect(playlist.paused).toBe(false);

            playlist.pause();
            expect(pauseEvents).toHaveBeenCalledTimes(1);
        } finally {
            globalThis.Audio = orig;
        }
    });

    it("mergeBooks keeps remote HTTPS companion audio tracks on synced ebooks", () => {
        const syncedBook: Book = {
            id: "b-holmes",
            title: "The Adventures of Sherlock Holmes",
            author: "Arthur Conan Doyle",
            filePath: "/local/holmes.epub",
            format: "epub",
            fileSize: 500000,
            addedAt: new Date("2026-12-01T00:00:00Z"),
            progress: 0.1,
            readingTime: 10,
            tags: [],
            isFavorite: false,
            audioTrack: {
                filePath: "https://archive.org/download/holmes/01.mp3",
                format: "mp3",
                durationSec: 37079,
                currentPositionSec: 42,
                playbackSpeed: 1,
                chapters: [{ id: "part-1", title: "A Scandal in Bohemia", startSec: 0, endSec: 3900 }],
                parts: [{ title: "A Scandal in Bohemia", url: "https://archive.org/download/holmes/01.mp3", durationSec: 3900 }],
            },
        };

        const merged = mergeBooks([syncedBook], [], []);
        expect(merged).toHaveLength(1);
        expect(merged[0].syncedWithoutFile).toBe(true);
        expect(merged[0].audioTrack?.filePath).toBe("https://archive.org/download/holmes/01.mp3");
        expect(merged[0].audioTrack?.parts).toHaveLength(1);
    });

    it("ImmersionPlayer surfaces an actionable error in web browsers with no speech voices", async () => {
        const onError = vi.fn();
        immersionPlayer.init({ onError });

        await immersionPlayer.speak("Mr. Sherlock Holmes was usually very late in the mornings.");

        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError.mock.calls[0]?.[0]).toMatch(/companion audiobook/i);
        expect(onError.mock.calls[0]?.[1]).toBe("platform");
        immersionPlayer.destroy();
    });
});
