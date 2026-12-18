// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, listenMock, listeners } = vi.hoisted(() => {
    const listeners = new Map<string, Array<(event: { payload: unknown }) => void>>();
    const invokeMock = vi.fn();
    const listenMock = vi.fn(async (eventName: string, cb: (event: { payload: unknown }) => void) => {
        const list = listeners.get(eventName) ?? [];
        list.push(cb);
        listeners.set(eventName, list);
        return () => {
            const cur = listeners.get(eventName) ?? [];
            listeners.set(eventName, cur.filter((fn) => fn !== cb));
        };
    });
    return { invokeMock, listenMock, listeners };
});

vi.mock("@tauri-apps/api/core", () => ({
    invoke: invokeMock,
    convertFileSrc: (path: string) => `asset://localhost/${path}`,
}));

vi.mock("@tauri-apps/api/event", () => ({
    listen: listenMock,
}));

import { immersionPlayer } from "../src/features/reader/audio/ImmersionPlayer";
import { NativeAudiobookAudio } from "../src/features/reader/audio/native-audiobook";

describe("Android media session & background playback wiring (#155)", () => {
    const origUserAgent = navigator.userAgent;

    beforeEach(() => {
        invokeMock.mockReset();
        listenMock.mockClear();
        listeners.clear();
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
        Object.defineProperty(navigator, "userAgent", {
            value: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36",
            configurable: true,
        });
    });

    afterEach(() => {
        immersionPlayer.destroy();
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
        Object.defineProperty(navigator, "userAgent", {
            value: origUserAgent,
            configurable: true,
        });
        vi.useRealTimers();
    });

    it("routes android_audiobook NativeAudiobookAudio open/play/pause/seek/rate/close and syncs remote pause", async () => {
        vi.useFakeTimers();
        let snapshotPlaying = false;
        invokeMock.mockImplementation(async (cmd: string) => {
            if (cmd === "android_audiobook_open") return 1;
            if (cmd === "android_audiobook_snapshot") {
                return { ready: true, playing: snapshotPlaying, finished: false, position: 12, duration: 240 };
            }
            if (cmd === "android_audiobook_play") {
                snapshotPlaying = true;
                return null;
            }
            if (cmd === "android_audiobook_pause") {
                snapshotPlaying = false;
                return null;
            }
            return null;
        });

        const player = new NativeAudiobookAudio(
            "/data/user/0/work.fundamentals.theorem/audiobooks/book.m4b",
            "android_audiobook",
            {
                parts: [
                    "/data/user/0/work.fundamentals.theorem/audiobooks/part1.mp3",
                    "/data/user/0/work.fundamentals.theorem/audiobooks/part2.mp3",
                ],
                title: "The Brothers Karamazov",
                author: "Fyodor Dostoevsky",
            },
        );

        const pauseEvents = vi.fn();
        player.addEventListener("pause", pauseEvents);

        await vi.advanceTimersByTimeAsync(10);
        expect(invokeMock).toHaveBeenCalledWith("android_audiobook_open", {
            path: "/data/user/0/work.fundamentals.theorem/audiobooks/book.m4b",
            parts: [
                "/data/user/0/work.fundamentals.theorem/audiobooks/part1.mp3",
                "/data/user/0/work.fundamentals.theorem/audiobooks/part2.mp3",
            ],
            title: "The Brothers Karamazov",
            author: "Fyodor Dostoevsky",
        });

        await player.play();
        expect(invokeMock).toHaveBeenCalledWith("android_audiobook_play", { id: 1 });
        expect(player.paused).toBe(false);

        // Simulate Media3 lock-screen pause externally changing snapshot.playing to false
        snapshotPlaying = false;
        await vi.advanceTimersByTimeAsync(260);
        expect(player.paused).toBe(true);
        expect(pauseEvents).toHaveBeenCalledTimes(1);

        player.src = "";
        await vi.advanceTimersByTimeAsync(10);
        expect(invokeMock).toHaveBeenCalledWith("android_audiobook_close", { id: 1 });
    });

    it("forwards TTS metadata & narration queue to Android service and handles lock-screen pause/next", async () => {
        invokeMock.mockImplementation(async () => ({ completionEvents: true }));
        const onStateChange = vi.fn();
        const onComplete = vi.fn();
        immersionPlayer.init({ onStateChange, onComplete });

        await immersionPlayer.speak("First page text. Second sentence.", {
            title: "Dune",
            author: "Frank Herbert",
            speed: 1.25,
            lang: "en",
            queuedPages: ["Page two text.", "Page three text."],
        });

        expect(invokeMock).toHaveBeenCalledWith("tts_speak", expect.objectContaining({
            text: "First page text. Second sentence.",
            speed: 1.25,
            lang: "en",
            title: "Dune",
            author: "Frank Herbert",
            queuedPages: ["Page two text.", "Page three text."],
        }));

        await immersionPlayer.enqueueUpcomingPages(["  Upcoming chapter text.  "]);
        expect(invokeMock).toHaveBeenCalledWith("tts_set_narration_queue", {
            pages: ["Upcoming chapter text."],
        });

        // Lock-screen pause should update UI state without calling tts_stop (which tears down the notification)
        invokeMock.mockClear();
        for (const cb of listeners.get("tts-remote-action") ?? []) {
            cb({ payload: { action: "pause" } });
        }
        await Promise.resolve();
        expect(immersionPlayer.state).toBe("paused");
        expect(invokeMock).not.toHaveBeenCalledWith("tts_stop");

        for (const cb of listeners.get("tts-remote-action") ?? []) {
            cb({ payload: { action: "next" } });
        }
        expect(onComplete).toHaveBeenCalledTimes(1);
    });
});
