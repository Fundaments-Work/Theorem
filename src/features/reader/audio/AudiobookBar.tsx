import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { List, Headphones, Pause, Play, Rewind, FastForward, Volume2, VolumeX, SlidersHorizontal, Square } from "lucide-react";
import { cn } from "../../../core/lib/utils";
import { isSafeImageUrl } from "../../../core/lib/url-safety";
import { isAndroid, isTauri, isWebKitGTK } from "../../../core/lib/env";
import { Spinner } from "../../../ui";
import { useLibraryStore } from "../../../core/store";
import type { BookAudioTrack } from "../../../core/types";
import type { AudioChapter } from "../../../core/types";
import { NativeAudiobookAudio, type AudiobookAudio } from "./native-audiobook";
import { PlaylistAudio } from "./PlaylistAudio";
import { findAudioChapterIndex } from "../lib/audiobook-sync";

const SKIP_SECONDS = 15;
const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const SLEEP_MINUTES = [15, 30, 45];
const PROGRESS_SAVE_INTERVAL_MS = 5000;
const KEYBOARD_SEEK_SECONDS = 5;
/** A recording saved this close to the end counts as finished and restarts. */
const RESTART_WITHIN_SECONDS = 3;

function updateMediaPosition(audio: AudiobookAudio): void {
    if (!("mediaSession" in navigator) || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
    if (!Number.isFinite(audio.currentTime) || !Number.isFinite(audio.playbackRate) || audio.playbackRate <= 0) return;
    try {
        navigator.mediaSession.setPositionState?.({
            duration: audio.duration,
            position: Math.max(0, Math.min(audio.currentTime, audio.duration)),
            playbackRate: audio.playbackRate,
        });
    } catch { /* Some webviews expose only part of MediaSession. */ }
}

function describeMediaError(audio: AudiobookAudio): string {
    // MEDIA_ERR_SRC_NOT_SUPPORTED also covers a file that moved or never existed on this device.
    return audio.error?.code === 4
        ? "Can't play this file here. It may have moved, or this device can't decode the format. Detach and attach it again from the library menu."
        : "Playback failed. Close the player and try again.";
}

function formatTime(totalSec: number): string {
    const safe = Number.isFinite(totalSec) && totalSec > 0 ? totalSec : 0;
    const s = Math.floor(safe);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
    return (h > 0 ? `${h}:${mm}` : mm) + ":" + String(sec).padStart(2, "0");
}

interface AudiobookBarProps {
    bookId: string;
    bookTitle?: string;
    bookAuthor?: string;
    audioTrack: BookAudioTrack;
    /** Chrome visible (auto-hide aware); playback continues while hidden. */
    visible?: boolean;
    /** Docked directly in the reader's bottom toolbar slot instead of floating above it. */
    docked?: boolean;
    /** Opens the Table of Contents drawer from the unified bottom bar. */
    onToggleToc?: () => void;
    /** Exposes seek-by-second handler for external TOC chapter navigation. */
    seekRef?: MutableRefObject<((sec: number) => void) | null>;
    /** The book also has its own synced narration, which the audiobook takes priority over. */
    replacesBookNarration?: boolean;
    onPlayingChange?: (playing: boolean) => void;
    /** Fired when playback crosses into a different chapter (including resume/seek). */
    onChapterChange?: (chapter: AudioChapter | null) => void;
    onClose?: () => void;
}

function browserCanPlayOggOpus(): boolean {
    if (typeof document === "undefined") return true;
    const probe = document.createElement("audio");
    if (typeof probe.canPlayType !== "function") return true;
    return probe.canPlayType('audio/ogg; codecs="opus"') !== "";
}

export function AudiobookBar({
    bookId,
    bookTitle,
    bookAuthor,
    audioTrack,
    visible = true,
    docked = false,
    onToggleToc,
    seekRef,
    replacesBookNarration = false,
    onPlayingChange,
    onChapterChange,
    onClose,
}: AudiobookBarProps) {
    const bookCover = useLibraryStore(s => s.getBook(bookId)?.coverPath);
    const audioRef = useRef<AudiobookAudio | null>(null);
    const mediaHostRef = useRef<HTMLDivElement | null>(null);
    const [playing, setPlaying] = useState(false);
    const [buffering, setBuffering] = useState(false);
    const [muted, setMuted] = useState(false);

    useEffect(() => {
        onPlayingChange?.(playing);
        return () => {
            onPlayingChange?.(false);
        };
    }, [playing, onPlayingChange]);
    const [ready, setReady] = useState(false);
    const initialPosition = Number.isFinite(audioTrack.currentPositionSec) && audioTrack.currentPositionSec > 0
        ? audioTrack.currentPositionSec
        : 0;
    const initialDuration = Number.isFinite(audioTrack.durationSec) && audioTrack.durationSec > 0
        ? audioTrack.durationSec
        : 0;
    const initialSpeed = Number.isFinite(audioTrack.playbackSpeed) && audioTrack.playbackSpeed > 0
        ? audioTrack.playbackSpeed
        : 1;
    const [currentTime, setCurrentTime] = useState(initialPosition);
    const [duration, setDuration] = useState(initialDuration);
    const [speed, setSpeed] = useState(initialSpeed);
    const [chapterMenuOpen, setChapterMenuOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [sleepDeadline, setSleepDeadline] = useState<number | null>(null);
    /** Pause when playback reaches this position (end-of-chapter sleep), independent of speed. */
    const sleepAtPositionRef = useRef<number | null>(null);
    const [sleepAtChapterEnd, setSleepAtChapterEnd] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const lastSaveRef = useRef(0);
    const lastReportedChapterRef = useRef<string | null>(null);
    const resumeRef = useRef(initialPosition);
    const trackRef = useRef(audioTrack);
    trackRef.current = audioTrack;
    const chapters = audioTrack.chapters ?? [];

    const saveProgress = useCallback((positionSec: number, playbackSpeed: number) => {
        useLibraryStore.getState().updateAudiobookProgress(bookId, {
            currentPositionSec: Math.floor(positionSec),
            playbackSpeed,
            lastListenedAt: new Date().toISOString(),
        });
    }, [bookId]);

    // Create the audio element once per recording and resume at the saved position.
    const filePath = audioTrack.filePath;
    const parts = audioTrack.parts;
    const partsRef = useRef(parts);
    partsRef.current = parts;
    const partsKey = useMemo(
        () => (parts ? parts.map((p) => `${p.url}|${p.durationSec ?? 0}`).join("\n") : ""),
        [parts],
    );
    const hasChapters = chapters.length > 0;
    useEffect(() => {
        const currentParts = partsRef.current;
        const isRemoteUrl = /^(?:https?|blob):/i.test(filePath);
        const isBlobUrl = /^blob:/i.test(filePath);
        const useAndroidNative = !isBlobUrl && isTauri() && isAndroid();
        const useNativeOpus = !isRemoteUrl && isTauri() && !isWebKitGTK() && !useAndroidNative && (audioTrack.format === "opus" || /\.og[ga]$/i.test(filePath)) && !browserCanPlayOggOpus();
        const savedPosition = Number.isFinite(trackRef.current.currentPositionSec) && trackRef.current.currentPositionSec > 0
            ? trackRef.current.currentPositionSec
            : 0;
        const audio: AudiobookAudio = useAndroidNative
            ? new NativeAudiobookAudio(filePath, "android_audiobook", {
                parts: currentParts && currentParts.length > 0 ? currentParts.map((p) => p.url) : undefined,
                title: bookTitle,
                author: bookAuthor,
                startPositionSec: savedPosition || undefined,
            })
            : currentParts && currentParts.length > 1
                ? new PlaylistAudio(currentParts)
                : isRemoteUrl
                    ? new Audio(filePath)
                    : isWebKitGTK()
                        ? new NativeAudiobookAudio(filePath, "linux_audiobook", { startPositionSec: savedPosition || undefined })
                        : useNativeOpus
                            ? new NativeAudiobookAudio(filePath, "opus_audiobook", { startPositionSec: savedPosition || undefined })
                            : new Audio(isTauri() ? convertFileSrc(filePath) : filePath);
        audio.preload = "auto";
        audio.playbackRate = (Number.isFinite(trackRef.current.playbackSpeed) && trackRef.current.playbackSpeed > 0 ? trackRef.current.playbackSpeed : 1);
        if ("muted" in audio) (audio as HTMLAudioElement).muted = false;
        if ("volume" in audio) (audio as HTMLAudioElement).volume = 1;
        if ("setAttribute" in audio && typeof (audio as HTMLAudioElement).setAttribute === "function") {
            (audio as HTMLAudioElement).setAttribute("playsinline", "");
        }
        audioRef.current = audio;
        const domEl = audio instanceof PlaylistAudio ? audio.element : audio;
        if (typeof Node !== "undefined" && domEl instanceof Node && mediaHostRef.current) {
            mediaHostRef.current.appendChild(domEl);
        }
        resumeRef.current = savedPosition;
        // Until the file has loaded, currentTime is 0 and says nothing about where the
        // listener was: closing early must not overwrite the saved position with it.
        let loaded = false;
        setReady(false);
        setBuffering(false);
        setError(null);
        setPlaying(false);
        setMuted(false);
        setSettingsOpen(false);
        setChapterMenuOpen(false);
        lastReportedChapterRef.current = null;

        const onLoadedMetadata = () => {
            loaded = true;
            setBuffering(false);
            // Prefer the real decoded duration over the container estimate.
            const known = Number.isFinite(audio.duration) && audio.duration > 0;
            if (known) setDuration(audio.duration);
            // Resume at the saved position (only settable after metadata); a finished
            // recording starts over rather than playing its last second.
            let start = resumeRef.current;
            if (known && start >= audio.duration - RESTART_WITHIN_SECONDS) start = 0;
            const targetStart = start > 0 && known
                ? Math.min(start, Math.max(0, audio.duration - 1))
                : 0;
            if (known && Math.abs(audio.currentTime - targetStart) > 0.5) {
                audio.currentTime = targetStart;
            }
            setCurrentTime(known ? audio.currentTime : 0);
            setReady(true);
            updateMediaPosition(audio);
        };
        const onDurationChange = () => {
            if (Number.isFinite(audio.duration) && audio.duration > 0) {
                setDuration(audio.duration);
            }
        };
        const onPlay = () => {
            setPlaying(true);
            if ("readyState" in audio && typeof (audio as HTMLAudioElement).readyState === "number") {
                setBuffering((audio as HTMLAudioElement).readyState < 3);
            }
        };
        const onPlaying = () => {
            setPlaying(true);
            setBuffering(false);
        };
        const onWaiting = () => setBuffering(true);
        const onCanPlay = () => setBuffering(false);
        const onPause = () => {
            setPlaying(false);
            setBuffering(false);
            updateMediaPosition(audio);
            if (loaded) saveProgress(audio.currentTime, audio.playbackRate);
        };
        const onEnded = () => {
            setPlaying(false);
            setBuffering(false);
            updateMediaPosition(audio);
            if (loaded) saveProgress(Number.isFinite(audio.duration) ? audio.duration : audio.currentTime, audio.playbackRate);
        };
        const onError = () => {
            setPlaying(false);
            setBuffering(false);
            setReady(false);
            setError(isRemoteUrl ? "Couldn't load this audio stream. Check your connection or tap retry." : describeMediaError(audio));
        };
        const onTimeUpdate = () => {
            setBuffering(false);
            setCurrentTime(audio.currentTime);
            updateMediaPosition(audio);
            const stopAt = sleepAtPositionRef.current;
            if (stopAt !== null && audio.currentTime >= stopAt) {
                sleepAtPositionRef.current = null;
                setSleepAtChapterEnd(false);
                audio.pause();
            }
            const now = Date.now();
            if (loaded && now - lastSaveRef.current > PROGRESS_SAVE_INTERVAL_MS) {
                lastSaveRef.current = now;
                saveProgress(audio.currentTime, audio.playbackRate);
            }
        };
        audio.addEventListener("loadedmetadata", onLoadedMetadata);
        audio.addEventListener("durationchange", onDurationChange);
        audio.addEventListener("play", onPlay);
        audio.addEventListener("playing", onPlaying);
        audio.addEventListener("waiting", onWaiting);
        audio.addEventListener("canplay", onCanPlay);
        audio.addEventListener("pause", onPause);
        audio.addEventListener("ended", onEnded);
        audio.addEventListener("error", onError);
        audio.addEventListener("timeupdate", onTimeUpdate);
        const onPositionChange = () => updateMediaPosition(audio);
        audio.addEventListener("seeked", onPositionChange);
        audio.addEventListener("ratechange", onPositionChange);
        const saveCurrentProgress = () => {
            if (loaded) saveProgress(audio.currentTime, audio.playbackRate);
        };
        const onVisibility = () => {
            if (document.visibilityState === "hidden") saveCurrentProgress();
        };
        window.addEventListener("pagehide", saveCurrentProgress);
        document.addEventListener("visibilitychange", onVisibility);

        return () => {
            window.removeEventListener("pagehide", saveCurrentProgress);
            document.removeEventListener("visibilitychange", onVisibility);
            audio.removeEventListener("pause", onPause);
            audio.pause();
            if (loaded) saveProgress(audio.currentTime, audio.playbackRate);
            audio.removeEventListener("loadedmetadata", onLoadedMetadata);
            audio.removeEventListener("durationchange", onDurationChange);
            audio.removeEventListener("play", onPlay);
            audio.removeEventListener("playing", onPlaying);
            audio.removeEventListener("waiting", onWaiting);
            audio.removeEventListener("canplay", onCanPlay);
            audio.removeEventListener("ended", onEnded);
            audio.removeEventListener("error", onError);
            audio.removeEventListener("timeupdate", onTimeUpdate);
            audio.removeEventListener("seeked", onPositionChange);
            audio.removeEventListener("ratechange", onPositionChange);
            audio.src = "";
            if (typeof Node !== "undefined" && domEl instanceof Node) {
                (domEl as Element).remove?.();
            }
            audioRef.current = null;
        };
    }, [bookId, filePath, partsKey, saveProgress]);

    // Sleep timer: pause and clear once the deadline passes.
    useEffect(() => {
        if (sleepDeadline === null) return;
        const timer = setInterval(() => {
            if (Date.now() >= sleepDeadline) {
                setSleepDeadline(null);
                audioRef.current?.pause();
            }
        }, 1000);
        return () => clearInterval(timer);
    }, [sleepDeadline]);

    // System media controls (lock screen, headphones).
    useEffect(() => {
        if (!("mediaSession" in navigator)) return;
        const session = navigator.mediaSession;
        try {
            if (typeof MediaMetadata !== "undefined") {
                session.metadata = new MediaMetadata({
                    title: bookTitle ?? "Audiobook",
                    artist: bookAuthor ?? "",
                    album: bookTitle ?? "Audiobook",
                    artwork: bookCover && isSafeImageUrl(bookCover) ? [{ src: bookCover }] : [],
                });
            }
        } catch { /* Metadata support varies by webview. */ }
        const changeChapter = (next: boolean) => {
            const audio = audioRef.current;
            if (!audio || !Number.isFinite(audio.duration) || !Number.isFinite(audio.currentTime)) return;
            const chapters = trackRef.current.chapters;
            let chapter: AudioChapter | undefined = chapters[0];
            if (next) {
                chapter = chapters.find(ch => ch.startSec > audio.currentTime);
            } else {
                for (const candidate of chapters) {
                    if (candidate.startSec >= audio.currentTime - RESTART_WITHIN_SECONDS) break;
                    chapter = candidate;
                }
            }
            if (chapter) seek(chapter.startSec);
        };
        const systemSkip = (details: MediaSessionActionDetails, direction: number) => {
            const offset = details.seekOffset;
            skip(direction * (typeof offset === "number" && Number.isFinite(offset) && offset > 0 ? offset : SKIP_SECONDS));
        };
        const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
            ["play", () => { void audioRef.current?.play().catch(() => { /* A rejected play request leaves playback paused. */ }); }],
            ["pause", () => audioRef.current?.pause()],
            ["seekbackward", details => systemSkip(details, -1)],
            ["seekforward", details => systemSkip(details, 1)],
            ["seekto", details => {
                if (typeof details.seekTime === "number" && Number.isFinite(details.seekTime)) seek(details.seekTime);
            }],
        ];
        if (hasChapters) actions.push(
            ["nexttrack", () => changeChapter(true)],
            ["previoustrack", () => changeChapter(false)],
        );
        for (const [action, handler] of actions) {
            try { session.setActionHandler(action, handler); }
            catch { /* One unsupported action must not prevent the others. */ }
        }
        if (audioRef.current) updateMediaPosition(audioRef.current);
        return () => {
            for (const [action] of actions) {
                try { session.setActionHandler(action, null); }
                catch { /* unsupported action */ }
            }
            try { session.metadata = null; session.playbackState = "none"; session.setPositionState?.(); }
            catch { /* partial MediaSession support */ }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [bookId, filePath, bookTitle, bookAuthor, bookCover, hasChapters]);

    useEffect(() => {
        if (!("mediaSession" in navigator)) return;
        try { navigator.mediaSession.playbackState = ready && !error ? (playing ? "playing" : "paused") : "none"; }
        catch { /* partial MediaSession support */ }
    }, [playing, ready, error, bookId, filePath, bookTitle, bookAuthor, bookCover, hasChapters]);

    const togglePlay = useCallback(() => {
        const audio = audioRef.current;
        if (!audio) return;
        if (audio.paused) {
            if ("muted" in audio) (audio as HTMLAudioElement).muted = muted;
            if ("volume" in audio && (audio as HTMLAudioElement).volume === 0) (audio as HTMLAudioElement).volume = 1;
            setBuffering(true);
            void audio.play().catch((err: unknown) => {
                setBuffering(false);
                if (err instanceof Error && err.name === "AbortError") return;
                setError("Could not start audio playback. Tap Play again or check your audio output.");
            });
        } else {
            audio.pause();
            saveProgress(audio.currentTime, audio.playbackRate);
        }
    }, [muted, saveProgress]);

    const toggleMute = useCallback(() => {
        setMuted((prev) => {
            const next = !prev;
            if (audioRef.current && "muted" in audioRef.current) {
                (audioRef.current as HTMLAudioElement).muted = next;
            }
            return next;
        });
    }, []);

    const reanchorSleepAtChapterEnd = useCallback((pos: number, maxDuration: number) => {
        if (!sleepAtChapterEnd) return;
        const next = chapters.find((c) => c.startSec > pos);
        sleepAtPositionRef.current = next ? next.startSec : maxDuration;
    }, [sleepAtChapterEnd, chapters]);

    const skip = useCallback((seconds: number) => {
        const audio = audioRef.current;
        if (!audio) return;
        const maxDuration = Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : (duration > 0 ? duration : 0);
        if (maxDuration <= 0) return;
        const clamped = Math.max(0, Math.min(audio.currentTime + seconds, maxDuration));
        audio.currentTime = clamped;
        setCurrentTime(clamped);
        reanchorSleepAtChapterEnd(clamped, maxDuration);
        updateMediaPosition(audio);
    }, [duration, reanchorSleepAtChapterEnd]);

    const seek = useCallback((sec: number) => {
        const audio = audioRef.current;
        if (!audio || !Number.isFinite(sec)) return;
        const maxDuration = Number.isFinite(audio.duration) && audio.duration > 0
            ? audio.duration
            : (duration > 0 ? duration : 0);
        if (maxDuration <= 0) return;
        const clamped = Math.max(0, Math.min(sec, maxDuration));
        audio.currentTime = clamped;
        setCurrentTime(clamped);
        reanchorSleepAtChapterEnd(clamped, maxDuration);
        updateMediaPosition(audio);
    }, [duration, reanchorSleepAtChapterEnd]);

    useEffect(() => {
        if (!seekRef) return;
        seekRef.current = seek;
        return () => {
            seekRef.current = null;
        };
    }, [seekRef, seek]);

    /** Click or drag on the scrubber: map the pointer to a position in the recording. */
    const seekFromPointer = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        if (rect.width <= 0 || !(duration > 0)) return;
        const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
        seek(ratio * duration);
    }, [duration, seek]);

    const changeSpeed = useCallback((next: number) => {
        setSpeed(next);
        const audio = audioRef.current;
        if (audio) {
            audio.playbackRate = next;
            updateMediaPosition(audio);
        }
        // Before metadata loads `currentTime` is 0 and says nothing about the
        // saved position; keep it while recording the new speed.
        const position = ready && audio ? audio.currentTime : (trackRef.current.currentPositionSec ?? 0);
        saveProgress(position, next);
    }, [ready, saveProgress]);

    const currentChapterIndex = useMemo(
        () => findAudioChapterIndex(chapters, currentTime),
        [chapters, currentTime],
    );
    const currentChapter = currentChapterIndex >= 0 ? chapters[currentChapterIndex] : null;
    const currentChapterId = currentChapter?.id ?? null;
    const chapterSyncRef = useRef({ chapter: currentChapter, onChapterChange });
    chapterSyncRef.current = { chapter: currentChapter, onChapterChange };
    useEffect(() => {
        if (lastReportedChapterRef.current === currentChapterId) return;
        lastReportedChapterRef.current = currentChapterId;
        chapterSyncRef.current.onChapterChange?.(chapterSyncRef.current.chapter);
    }, [currentChapterId]);

    const durationSafe = duration > 0 ? duration : 1;
    const progressPct = Math.min(100, (currentTime / durationSafe) * 100);
    const effectiveSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
    const remainingAdjusted = Number.isFinite(duration) && duration > 0
        ? Math.max(0, (duration - currentTime) / effectiveSpeed)
        : 0;
    const showRemaining = Number.isFinite(duration) && duration > 0;

    const close = useCallback(() => {
        const audio = audioRef.current;
        if (audio) {
            const position = ready ? audio.currentTime : (trackRef.current.currentPositionSec ?? 0);
            saveProgress(position, audio.playbackRate);
        }
        onClose?.();
    }, [onClose, ready, saveProgress]);

    return (
        <div
            data-audiobook-bar=""
            className={cn(
                "flex flex-col gap-0.5 px-3 py-1 sm:px-4",
                "border-t border-[var(--color-border)] bg-[var(--color-surface)]",
                docked
                    ? "fixed bottom-0 left-0 right-0 z-[var(--z-reader-bar)]"
                    : "absolute left-0 right-0 z-[calc(var(--z-reader-bar)-1)]",
                "transition-transform duration-150 ease-out",
                visible ? "translate-y-0" : docked ? "translate-y-full pointer-events-none" : "translate-y-[150%] pointer-events-none",
            )}
            style={
                docked
                    ? { paddingBottom: "max(0.25rem, var(--safe-area-bottom))" }
                    : { bottom: "calc(var(--reader-navbar-height, 3.5rem) + var(--safe-area-bottom))" }
            }
        >
            <div ref={mediaHostRef} className="sr-only" aria-hidden="true" />
            {/* Slim full-width position scrubber, matching the reader's progress styling. */}
            <div
                className="absolute inset-x-0 top-0 z-10 h-2 -translate-y-1/2 cursor-pointer touch-none select-none"
                role="slider"
                tabIndex={0}
                aria-label="Playback position"
                aria-valuemin={0}
                aria-valuemax={Math.floor(duration)}
                aria-valuenow={Math.floor(currentTime)}
                aria-valuetext={`${formatTime(currentTime)} of ${formatTime(duration)}`}
                onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                    seekFromPointer(e);
                }}
                onPointerMove={(e) => { if (e.buttons & 1) seekFromPointer(e); }}
                onKeyDown={(e) => {
                    if (e.key === "ArrowLeft" || e.key === "ArrowDown") skip(-KEYBOARD_SEEK_SECONDS);
                    else if (e.key === "ArrowRight" || e.key === "ArrowUp") skip(KEYBOARD_SEEK_SECONDS);
                    else if (e.key === "Home") seek(0);
                    else if (e.key === "End") seek(duration);
                    else return;
                    e.preventDefault();
                }}
            >
                <div className="absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 overflow-hidden bg-[var(--color-surface-variant)]">
                    <div
                        className="h-full bg-[var(--color-accent)]"
                        style={{ width: `${progressPct}%` }}
                    />
                </div>
                <div
                    className="pointer-events-none absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 border border-[var(--color-surface)] bg-[var(--color-accent)]"
                    style={{ left: `${progressPct}%` }}
                />
            </div>
            {replacesBookNarration && (
                <p className="truncate text-[10px] text-[color:var(--color-text-muted)]">
                    Playing your audiobook instead of the book's narration
                </p>
            )}
            <div className="flex items-center gap-1.5">
                {onToggleToc && (
                    <button
                        onClick={onToggleToc}
                        className="flex items-center justify-center p-1 -ml-1 text-[color:var(--color-text-secondary)] transition-colors h-7 w-7 hover:text-[color:var(--color-accent)]"
                        aria-label="Table of Contents"
                    >
                        <List size={16} />
                    </button>
                )}
                <div className="flex-1 flex items-center gap-1.5 min-w-0">
                    <Headphones className={cn(
                        "w-3.5 h-3.5 shrink-0 transition-colors",
                        buffering || playing ? "text-[color:var(--color-accent)]" : "text-[color:var(--color-text-muted)]",
                    )} />
                    {buffering && (
                        <Spinner size="sm" tone="accent" label="Buffering audio" className="shrink-0" />
                    )}
                    {!buffering && playing && !muted && (
                        <div className="flex items-end gap-[2px] h-3.5 shrink-0" aria-hidden="true" data-audio-visualizer="">
                            {[0, 1, 2].map((i) => (
                                <div
                                    key={i}
                                    className="w-[2.5px] bg-[var(--color-accent)]"
                                    style={{
                                        animation: `tts-bar-bounce 0.6s ease-in-out ${i * 0.12}s infinite alternate`,
                                        height: `${50 + i * 25}%`,
                                    }}
                                />
                            ))}
                        </div>
                    )}
                    <button
                        onClick={() => setChapterMenuOpen(v => !v)}
                        disabled={chapters.length === 0}
                        className="min-w-0 flex-1 text-left"
                        title={chapters.length > 0 ? "Jump to chapter" : undefined}
                    >
                        <span className={cn("block text-[10px] sm:text-xs text-[color:var(--color-text-muted)]", !error && "truncate")}>
                            {error ? (
                                <span role="alert" className="text-[color:var(--color-error)] whitespace-normal">{error}</span>
                            ) : buffering ? (
                                `Loading ${currentChapter ? currentChapter.title : "audio"}…`
                            ) : (
                                <>
                                    {currentChapter ? currentChapter.title : "Audiobook"}
                                    {showRemaining && (
                                        <span className="ml-1.5 opacity-80">
                                            · {formatTime(remainingAdjusted)} left at {effectiveSpeed}×
                                        </span>
                                    )}
                                </>
                            )}
                        </span>
                    </button>
                    <div className="flex items-center gap-1 ml-auto shrink-0">
                        <div className="relative">
                            <button
                                type="button"
                                onClick={() => setSettingsOpen(v => !v)}
                                className={cn(
                                    "flex items-center justify-center w-10 h-10 sm:w-7 sm:h-7 transition-colors active:scale-90",
                                    settingsOpen || sleepDeadline !== null || sleepAtChapterEnd
                                        ? "ui-selected"
                                        : "bg-[var(--color-surface-muted)] text-[var(--color-text-secondary)] hover:bg-[var(--color-overlay-subtle)]",
                                )}
                                title="Playback settings"
                                aria-label="Audiobook settings"
                                aria-expanded={settingsOpen}
                            >
                                <SlidersHorizontal className="w-3 h-3" />
                            </button>
                            {settingsOpen && (
                                <>
                                    <div className="fixed inset-0 z-[var(--z-reader-menu-backdrop)]" onClick={() => setSettingsOpen(false)} />
                                    <div className="absolute bottom-11 sm:bottom-9 right-0 z-[var(--z-reader-menu)] w-64 max-w-[calc(100vw-1.5rem)] border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
                                        <div className="text-[10px] text-[var(--color-text-muted)] mb-1.5">Speed</div>
                                        <div className="grid grid-cols-5 gap-1">
                                            {SPEEDS.map((s) => (
                                                <button
                                                    key={s}
                                                    onClick={() => changeSpeed(s)}
                                                    aria-pressed={speed === s}
                                                    aria-label={`Speed ${s}x`}
                                                    className={cn(
                                                        "h-7 text-[10px] transition-colors",
                                                        speed === s
                                                            ? "ui-selected"
                                                            : "bg-[var(--color-surface-muted)] text-[color:var(--color-text-secondary)] hover:bg-[var(--color-overlay-subtle)]",
                                                    )}
                                                >
                                                    {s}×
                                                </button>
                                            ))}
                                        </div>
                                        <div className="text-[10px] text-[var(--color-text-muted)] mt-2.5 mb-1.5">Skip</div>
                                        <div className="flex gap-1">
                                            <button
                                                onClick={() => { skip(-SKIP_SECONDS); setSettingsOpen(false); }}
                                                disabled={!ready || error !== null}
                                                className="flex h-7 flex-1 items-center justify-center gap-1 bg-[var(--color-surface-muted)] text-[10px] text-[color:var(--color-text-secondary)] transition-colors hover:bg-[var(--color-overlay-subtle)] hover:text-[color:var(--color-accent)] active:scale-90 disabled:cursor-not-allowed disabled:opacity-40"
                                                title={`Back ${SKIP_SECONDS}s`}
                                                aria-label={`Back ${SKIP_SECONDS} seconds`}
                                            >
                                                <Rewind className="w-3 h-3" /> {SKIP_SECONDS}s
                                            </button>
                                            <button
                                                onClick={() => { skip(SKIP_SECONDS); setSettingsOpen(false); }}
                                                disabled={!ready || error !== null}
                                                className="flex h-7 flex-1 items-center justify-center gap-1 bg-[var(--color-surface-muted)] text-[10px] text-[color:var(--color-text-secondary)] transition-colors hover:bg-[var(--color-overlay-subtle)] hover:text-[color:var(--color-accent)] active:scale-90 disabled:cursor-not-allowed disabled:opacity-40"
                                                title={`Forward ${SKIP_SECONDS}s`}
                                                aria-label={`Forward ${SKIP_SECONDS} seconds`}
                                            >
                                                {SKIP_SECONDS}s <FastForward className="w-3 h-3" />
                                            </button>
                                        </div>
                                        <div className="text-[10px] text-[var(--color-text-muted)] mt-2.5 mb-1.5">Sleep timer</div>
                                        <div className="flex flex-wrap gap-1">
                                            {(sleepDeadline !== null || sleepAtChapterEnd) && (
                                                <button
                                                    onClick={() => {
                                                        setSleepDeadline(null);
                                                        sleepAtPositionRef.current = null;
                                                        setSleepAtChapterEnd(false);
                                                        setSettingsOpen(false);
                                                    }}
                                                    className="h-7 px-2 text-[10px] transition-colors ui-selected"
                                                >
                                                    Off
                                                </button>
                                            )}
                                            {SLEEP_MINUTES.map((min) => (
                                                <button
                                                    key={min}
                                                    onClick={() => {
                                                        sleepAtPositionRef.current = null;
                                                        setSleepAtChapterEnd(false);
                                                        setSleepDeadline(Date.now() + min * 60_000);
                                                        setSettingsOpen(false);
                                                    }}
                                                    className="h-7 px-2 text-[10px] bg-[var(--color-surface-muted)] text-[color:var(--color-text-secondary)] transition-colors hover:bg-[var(--color-overlay-subtle)]"
                                                >
                                                    {min} min
                                                </button>
                                            ))}
                                            <button
                                                onClick={() => {
                                                    const next = chapters.find((c) => c.startSec > currentTime);
                                                    sleepAtPositionRef.current = next ? next.startSec : duration;
                                                    setSleepAtChapterEnd(true);
                                                    setSleepDeadline(null);
                                                    setSettingsOpen(false);
                                                }}
                                                disabled={!ready || !(duration > 0) || chapters.length === 0}
                                                className="h-7 px-2 text-[10px] bg-[var(--color-surface-muted)] text-[color:var(--color-text-secondary)] transition-colors hover:bg-[var(--color-overlay-subtle)] disabled:opacity-40"
                                            >
                                                End of chapter
                                            </button>
                                        </div>
                                        <div className="text-[10px] text-[var(--color-text-muted)] mt-2.5 mb-1.5">Audio</div>
                                        <button
                                            onClick={toggleMute}
                                            className="flex h-7 w-full items-center justify-center gap-1.5 bg-[var(--color-surface-muted)] text-[10px] text-[color:var(--color-text-secondary)] transition-colors hover:bg-[var(--color-overlay-subtle)] hover:text-[color:var(--color-accent)] active:scale-90"
                                            title={muted ? "Unmute" : "Mute"}
                                            aria-label={muted ? "Unmute" : "Mute"}
                                        >
                                            {muted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
                                            {muted ? "Unmute" : "Mute"}
                                        </button>
                                    </div>
                                </>
                            )}
                        </div>
                        {playing ? (
                            <>
                                <button
                                    onClick={togglePlay}
                                    className="flex items-center justify-center w-7 h-7 text-[var(--color-text-primary)] active:scale-90 transition-colors hover:text-[color:var(--color-accent)]"
                                    aria-label="Pause"
                                    title="Pause"
                                >
                                    <Pause className="w-3 h-3 fill-current" />
                                </button>
                                {onClose && (
                                    <button
                                        onClick={close}
                                        className="flex items-center justify-center w-7 h-7 text-[var(--color-text-secondary)] hover:text-[color:var(--color-error)] active:scale-90 transition-colors"
                                        title="Close player"
                                        aria-label="Close player"
                                    >
                                        <Square className="w-3 h-3 fill-current" />
                                    </button>
                                )}
                            </>
                        ) : (
                            <button
                                onClick={togglePlay}
                                disabled={error !== null}
                                className="flex items-center justify-center w-7 h-7 bg-[var(--color-accent)] text-[var(--color-accent-contrast)] hover:bg-[var(--color-accent-hover)] active:scale-90 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                                aria-label="Play"
                                title="Play"
                            >
                                <Play className="w-3 h-3 fill-current" />
                            </button>
                        )}
                    </div>
                </div>
            </div>

            {/* Chapter menu */}
            {chapterMenuOpen && chapters.length > 0 && (
                <>
                    <div className="fixed inset-0 z-[var(--z-reader-menu-backdrop)]" onClick={() => setChapterMenuOpen(false)} />
                    <div className="absolute right-3 bottom-[calc(100%+8px)] z-[var(--z-reader-menu)] w-72 max-h-72 overflow-y-auto border border-[var(--color-border)] bg-[var(--color-surface)] p-1.5 shadow-[0_8px_32px_rgba(0,0,0,0.18)]">
                        {chapters.map((ch) => {
                            const active = currentChapter?.id === ch.id;
                            return (
                                <button
                                    key={ch.id}
                                    onClick={() => { seek(ch.startSec + 0.05); setChapterMenuOpen(false); }}
                                    className={cn(
                                        "w-full flex items-center gap-2 px-2 py-1.5 text-left text-[11px] transition-colors",
                                        active
                                            ? "bg-[var(--color-accent)]/10 text-[color:var(--color-accent)]"
                                            : "text-[color:var(--color-text-primary)] hover:bg-[var(--color-overlay-subtle)]",
                                    )}
                                >
                                    <span className="truncate flex-1">{ch.title}</span>
                                    <span className="font-mono text-[10px] text-[color:var(--color-text-muted)] shrink-0">
                                        {formatTime(ch.startSec)}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </>
            )}
        </div>
    );
}

export default AudiobookBar;
