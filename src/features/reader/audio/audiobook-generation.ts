import { toast } from "sonner";
import { useLibraryStore } from "../../../core/store";
import type { AudioChapter } from "../../../core/types";

/**
 * Audiobook generation started from the reader. It runs natively for minutes
 * and goes on after the reader closes, so its listeners live here and not in
 * the reader: the finished file is attached to the book either way.
 */
export interface AudiobookGenerationProgress {
    current: number;
    total: number;
}

export interface AudiobookGenerationRequest {
    bookId: string;
    sections: unknown[];
    voice: string;
    speed: number;
    lang: string;
}

interface AudiobookGenerationResult {
    bookId: string;
    path: string | null;
    durationSec: number;
    chapters: AudioChapter[];
    error: string | null;
}

const running = new Map<string, AudiobookGenerationProgress>();
const watchers = new Set<() => void>();

function setProgress(bookId: string, progress: AudiobookGenerationProgress | null): void {
    if (progress) running.set(bookId, progress);
    else running.delete(bookId);
    for (const watcher of [...watchers]) watcher();
}

/** Progress of the book's generation, or null when none is running. */
export function getAudiobookGeneration(bookId: string | undefined): AudiobookGenerationProgress | null {
    return (bookId && running.get(bookId)) || null;
}

export function isGeneratingAudiobook(): boolean {
    return running.size > 0;
}

/** Called on every progress change. An open reader always watches. */
export function watchAudiobookGeneration(watcher: () => void): () => void {
    watchers.add(watcher);
    return () => { watchers.delete(watcher); };
}

function finish(result: AudiobookGenerationResult): void {
    if (result.error === "cancelled") {
        toast("Audiobook generation cancelled");
    } else if (result.error) {
        toast.error(`Audiobook generation failed: ${result.error}`);
    } else if (result.path) {
        useLibraryStore.getState().attachAudiobook(result.bookId, {
            filePath: result.path,
            format: "opus",
            durationSec: result.durationSec,
            currentPositionSec: 0,
            playbackSpeed: 1,
            chapters: result.chapters,
        });
        toast.success("Audiobook ready — open immersion mode to listen");
    }
}

/** Starts generating; resolves once the native side has accepted or refused it. */
export async function startAudiobookGeneration(request: AudiobookGenerationRequest): Promise<void> {
    const { bookId } = request;
    if (running.has(bookId)) return;
    setProgress(bookId, { current: 0, total: request.sections.length });

    const unlisteners: Array<() => void> = [];
    const stop = () => {
        for (const unlisten of unlisteners.splice(0)) unlisten();
        setProgress(bookId, null);
    };
    const { invoke } = await import("@tauri-apps/api/core");
    try {
        const { listen } = await import("@tauri-apps/api/event");
        // Events are broadcast app-wide: only react to this book's generation.
        unlisteners.push(await listen<AudiobookGenerationProgress & { bookId?: string }>("audiobook-gen-progress", (e) => {
            if (e.payload.bookId === bookId) {
                setProgress(bookId, { current: e.payload.current, total: e.payload.total });
            }
        }));
        unlisteners.push(await listen<AudiobookGenerationResult>("audiobook-gen-done", (e) => {
            if (e.payload.bookId !== bookId) return;
            stop();
            finish(e.payload);
            // The reader leaves the voice model loaded for a running generation
            // when it closes, so the last one to finish frees it.
            if (watchers.size === 0 && running.size === 0) {
                invoke("tts_engine_unload").catch(() => { /* best effort */ });
            }
        }));
        await invoke("generate_audiobook", { ...request });
    } catch (err) {
        stop();
        toast.error(`Audiobook generation failed: ${err}`);
    }
}
