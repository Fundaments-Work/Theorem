
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { normalizeTextForAudio } from "./text-normalization";
import type { TtsEngine } from "./tts-errors";

let _isAndroid: boolean | null = null;

function isAndroid(): boolean {
    if (_isAndroid !== null) return _isAndroid;
    try {
        _isAndroid = !!(window as any).__TAURI_INTERNALS__ &&
            navigator.userAgent.toLowerCase().includes('android');
    } catch { _isAndroid = false; }
    return _isAndroid;
}

function isTauri(): boolean {
    try { return !!(window as any).__TAURI_INTERNALS__; }
    catch { return false; }
}

export type PlaybackState = 'idle' | 'loading' | 'playing' | 'paused';

/** Payload of the Android plugin's utterance events. */
interface UtteranceEvent {
    /** The `utteranceId` passed to `tts_speak`. */
    utteranceId?: string;
    /** The engine's id for the piece (long pages are spoken as several). */
    id?: string;
}

export interface SentenceInfo {
    text: string;
    index: number;
    startChar: number;
    endChar: number;
}

export interface PlaybackCallbacks {
    onStateChange?: (state: PlaybackState) => void;
    /** Real playback position, reported while the neural buffer plays. */
    onProgress?: (elapsedSec: number, durationSec: number) => void;
    /** Emitted when the currently narrated sentence changes (or null on stop). */
    onSentenceChange?: (sentence: SentenceInfo | null, totalSentences: number) => void;
    /** Emitted when nearing the end of current page audio to prefetch the next. */
    onNearEnd?: () => void;
    /** Narration failed; `engine` says which path (so the UI can offer the other one). */
    onError?: (message: string, engine: TtsEngine) => void;
    /** Narration goes on, but not as asked (e.g. no voice for the book's language). */
    onWarning?: (message: string) => void;
    onComplete?: () => void;
}

export function segmentSentences(text: string): SentenceInfo[] {
    const trimmed = text.trim();
    if (!trimmed) return [];

    if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
        try {
            const segmenter = new (Intl as any).Segmenter('en', { granularity: 'sentence' });
            const segments = Array.from(segmenter.segment(text)) as { segment: string; index: number }[];
            const result: SentenceInfo[] = [];
            let idx = 0;
            for (const s of segments) {
                const sText = s.segment.trim();
                if (!sText) continue;
                result.push({
                    text: sText,
                    index: idx++,
                    startChar: s.index,
                    endChar: s.index + s.segment.length,
                });
            }
            if (result.length > 0) return result;
        } catch { /* fallback to regex */ }
    }

    const sentenceRegex = /[^.!?\s][^.!?]*(?:[.!?]+['"”’)]?|\s*$)/g;
    const result: SentenceInfo[] = [];
    let match: RegExpExecArray | null;
    let idx = 0;
    while ((match = sentenceRegex.exec(text)) !== null) {
        const sText = match[0].trim();
        if (sText) {
            result.push({
                text: sText,
                index: idx++,
                startChar: match.index,
                endChar: match.index + match[0].length,
            });
        }
    }
    if (result.length === 0 && trimmed) {
        result.push({
            text: trimmed,
            index: 0,
            startChar: 0,
            endChar: text.length,
        });
    }
    return result;
}

export interface SpeakOptions {
    voice?: string | null;
    speed?: number;
    /** ISO language hint used by the Supertonic text wrapper (default "en"). */
    lang?: string;
    /** "platform" skips the neural voice even when it is installed (retry after a neural failure). */
    engine?: "auto" | "platform";
    /** Metadata shown in mobile lock-screen notification controls. */
    title?: string;
    author?: string;
    /** Upcoming page texts for background chapter/page auto-advance on Android. */
    queuedPages?: string[];
}

export interface NeuralStatus {
    runtimeReady: boolean;
    modelsReady: boolean;
    engineLoaded: boolean;
    available: boolean;
    /** This OS/CPU has a neural runtime at all (false on Intel Macs, ARM Windows/Linux). */
    supported: boolean;
}

export const NEURAL_VOICES = ["F1", "F2", "F3", "F4", "F5", "M1", "M2", "M3", "M4", "M5"] as const;
export type NeuralVoice = (typeof NEURAL_VOICES)[number];

export const NEURAL_VOICE_LABELS: Record<NeuralVoice, string> = {
    F1: "Female 1", F2: "Female 2", F3: "Female 3", F4: "Female 4", F5: "Female 5",
    M1: "Male 1", M2: "Male 2", M3: "Male 3", M4: "Male 4", M5: "Male 5",
};

/** Map a stored voice selection to an installed neural voice file. */
export function resolveNeuralVoice(voice: string | null | undefined): NeuralVoice {
    return (NEURAL_VOICES as readonly string[]).includes(voice ?? "")
        ? (voice as NeuralVoice)
        : "F1";
}

/** Availability of the desktop Supertonic engine. Never available on Android —
 *  there the neural voice comes from the companion TTS engine app instead. */
export async function getNeuralStatus(): Promise<NeuralStatus> {
    const unavailable: NeuralStatus = {
        runtimeReady: false, modelsReady: false, engineLoaded: false, available: false, supported: false,
    };
    if (!isTauri() || isAndroid()) return unavailable;
    try {
        const status = await invoke<Partial<NeuralStatus>>("tts_neural_status");
        return { ...unavailable, ...status };
    } catch {
        return unavailable;
    }
}

function errorMessage(err: unknown): string {
    if (err instanceof Error) return err.message;
    return typeof err === "string" ? err : String(err);
}

/** Neural audio is always synthesized at normal speed; the native player applies the
 *  listener's speed (instant changes, and one cache entry per sentence for every speed). */
const NEURAL_SYNTH_SPEED = 1;

// Duration estimate for desktop OS voices: drives the sentence highlight, and ends
// the page only when the backend cannot report the real end of speech.
const BASE_CHARS_PER_SEC = (158 * 5.1) / 60;

/** When the backend reports the real end of speech (`completionEvents`), the
 *  estimate only guards against a lost event, so it is allowed to run long. */
function fallbackCompletionMs(estimatedMs: number): number {
    return estimatedMs * 2 + 5000;
}

class ImmersionPlayer {
    private callbacks: PlaybackCallbacks = {};
    private _state: PlaybackState = 'idle';

    // ── Neural session (desktop Supertonic, native Rust playback) ───────────
    private nativeSession = false;
    /** Seconds of synthesized audio queued for the page, at normal speed. */
    private durationSec = 0;
    /** Speed the native player time-stretches the page to. Synthesis always runs at
     *  1x: applying the speed in both places compounded it (1.5x played at 2.25x). */
    private nativeSpeed = 1;
    private lastPosSec = 0;
    private streamDone = false;
    private progressTimer: ReturnType<typeof setInterval> | null = null;
    /** Bumped by every speak()/stop()/completion; stale async work compares against it.
     *  (Comparing page text is not enough: replaying the same page must not revive
     *  the previous run.) */
    private session = 0;
    private polling = false;
    private platformSession = false;
    private earlyCompletedUtteranceId: string | null = null;

    // ── Sentence tracking & prefetch coordination ───────────────────────────
    private activeChunks: string[] = [];
    private lastChunkIndex = -1;
    private platformSentences: SentenceInfo[] = [];
    private lastSentenceIndex = -1;
    private nearEndEmitted = false;
    private platformFallbackTimer: ReturnType<typeof setInterval> | null = null;

    // ── Platform session (Android engine app / desktop OS voice) ────────────
    private voice: string | null = null;
    private platformSpeed = 1;
    private platformLang: string | undefined;
    private platformTitle: string | undefined;
    private platformAuthor: string | undefined;
    private platformQueuedPages: string[] | undefined;
    private webSession = false;
    /** Id of the utterance the platform engine is speaking; its events carry it.
     *  Events from any other (stopped or replaced) utterance are ignored. */
    private platformUtteranceId: string | null = null;
    private utteranceCounter = 0;
    private lastLanguageWarning: string | null = null;
    private fullText = '';
    private fullWords: string[] = [];
    private lastRangeEnd = 0;
    private startTime = 0;
    private completeTimer: ReturnType<typeof setTimeout> | null = null;
    private platformEventsBound = false;
    /** Unlisten handles for the utterance events; released by destroy(). */
    private platformUnlisteners: Array<() => void> = [];
    /** Bumped on unbind so a listen() still in flight is undone when it lands. */
    private platformBindGeneration = 0;

    private unloadTimer: ReturnType<typeof setTimeout> | null = null;

    get state(): PlaybackState { return this._state; }

    private setState(s: PlaybackState) {
        if (this._state === s) return;
        this._state = s;
        this.callbacks.onStateChange?.(s);
    }

    private scheduleEngineUnload() {
        this.cancelEngineUnload();
        this.unloadTimer = setTimeout(() => {
            this.unloadTimer = null;
            if (this._state === 'idle' && isTauri()) {
                invoke("tts_engine_unload").catch(() => {});
            }
        }, 60_000);
    }

    private cancelEngineUnload() {
        if (this.unloadTimer) {
            clearTimeout(this.unloadTimer);
            this.unloadTimer = null;
        }
    }

    init(callbacks: PlaybackCallbacks = {}) { this.callbacks = callbacks; }

    async speak(text: string, opts: SpeakOptions = {}) {
        this._clearAll();
        this.cancelEngineUnload();
        const trimmed = text.trim();
        if (!trimmed) return;

        const normalized = normalizeTextForAudio(trimmed, opts.lang);
        const sid = this.session;
        if (!isTauri()) {
            await this.speakWeb(normalized, opts.voice ?? null, opts.speed ?? 1, opts.lang, sid);
            return;
        }

        const neural = await getNeuralStatus();
        // Superseded by a newer speak()/stop() while awaiting the status probe.
        if (sid !== this.session) return;
        if (neural.available && opts.engine !== "platform") {
            await this.speakNeural(normalized, opts, sid);
        } else {
            await this.speakPlatform(normalized, opts.voice ?? null, opts.speed ?? 1, opts.lang, {
                title: opts.title,
                author: opts.author,
                queuedPages: opts.queuedPages,
            });
        }
    }

    private async speakWeb(
        text: string,
        voiceName: string | null,
        speed: number,
        lang: string | undefined,
        sid: number,
    ) {
        if (typeof window === "undefined" || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") {
            this._onError("Browser speech synthesis is unavailable. Attach a companion audiobook from Discover to listen.", "platform");
            return;
        }
        const synth = window.speechSynthesis;
        let voices = synth.getVoices();
        if (voices.length === 0) {
            await new Promise<void>((resolve) => {
                let done = false;
                const finish = () => {
                    if (done) return;
                    done = true;
                    synth.removeEventListener?.("voiceschanged", finish);
                    resolve();
                };
                synth.addEventListener?.("voiceschanged", finish);
                setTimeout(finish, 200);
            });
            if (sid !== this.session) return;
            voices = synth.getVoices();
        }
        if (voices.length === 0) {
            this._onError("No speech voice is installed in this browser. Attach a companion audiobook from Discover to listen.", "platform");
            return;
        }

        try { synth.cancel(); } catch { /* ignore */ }
        this.fullText = text;
        this.fullWords = text.trim().split(/\s+/);
        this.platformSentences = segmentSentences(text);
        this.lastSentenceIndex = -1;
        this.nearEndEmitted = false;
        this.voice = voiceName;
        this.platformSpeed = speed > 0 ? speed : 1;
        this.platformLang = lang;
        this.webSession = true;

        const utterance = new SpeechSynthesisUtterance(text);
        utterance.rate = Math.max(0.5, Math.min(3, this.platformSpeed));
        if (lang) utterance.lang = lang;
        const pickedVoice = (voiceName && voices.find((v) => v.name === voiceName))
            || (lang && voices.find((v) => v.lang.toLowerCase().startsWith(lang.toLowerCase())))
            || voices[0];
        if (pickedVoice) utterance.voice = pickedVoice;

        utterance.onstart = () => {
            if (sid !== this.session || !this.webSession) return;
            this.setState("playing");
            if (this.platformSentences.length > 0) {
                this.lastSentenceIndex = 0;
                this.callbacks.onSentenceChange?.(this.platformSentences[0], this.platformSentences.length);
            }
        };
        utterance.onend = () => {
            if (sid !== this.session || !this.webSession) return;
            this._onDone();
        };
        utterance.onerror = (ev) => {
            if (sid !== this.session || !this.webSession) return;
            const errCode = (ev as { error?: string })?.error;
            if (errCode === "canceled" || errCode === "interrupted") return;
            this._onError(`Browser speech error (${errCode || "unknown"})`, "platform");
        };

        this.setState("loading");
        synth.speak(utterance);
    }

    // ── Neural: synthesize to WAV, play through the native Rust player ──────

    private async speakNeural(text: string, opts: SpeakOptions, sid: number) {
        const voice = resolveNeuralVoice(opts.voice);
        const speed = opts.speed && opts.speed > 0 ? opts.speed : 1;
        const lang = opts.lang || "en";
        this.nativeSpeed = speed;
        this.setState('loading');
        try {
            // Streaming: synthesize only the first sentence chunk, start
            // playback, then synthesize and queue the rest while audio plays.
            const chunks = (await invoke<string[]>("tts_text_chunks", { text, lang })).filter((c) => c.trim());
            if (sid !== this.session) return;
            if (chunks.length === 0) {
                // Nothing speakable (symbols, a blank page): treat as read so the reader moves on.
                this._onDone();
                return;
            }
            this.activeChunks = chunks;
            this.lastChunkIndex = 0;
            this.nearEndEmitted = false;

            const first = await invoke<{ path: string; duration_sec: number; cached: boolean }>(
                "tts_synthesize", { text: chunks[0], voice, speed: NEURAL_SYNTH_SPEED, lang },
            );
            if (sid !== this.session || this._state !== 'loading') return;
            // The native player keeps its speed between pages (and starts at 1x after a
            // restart), so every page sets it explicitly before playing.
            await invoke("tts_audio_set_speed", { speed });
            if (sid !== this.session || this._state !== 'loading') return;
            // Native playback (rodio/cpal in Rust) — bypasses webview audio,
            // which could stay silently suspended outside a gesture stack.
            await invoke("tts_audio_play", { path: first.path });
            if (sid !== this.session || this._state !== 'loading') {
                // Stopped while the player was starting: don't leave audio running
                // behind an idle UI (but never cut off a newer session that took over).
                if ((this._state as PlaybackState) === 'idle') invoke("tts_audio_stop").catch(() => { /* already stopped */ });
                return;
            }
            this.nativeSession = true;
            this.durationSec = first.duration_sec;
            this.lastPosSec = 0;
            this.streamDone = chunks.length <= 1;

            if (chunks.length > 0) {
                this.callbacks.onSentenceChange?.({
                    text: chunks[0],
                    index: 0,
                    startChar: 0,
                    endChar: chunks[0].length,
                }, chunks.length);
            }

            this.startProgressTimer();
            this.setState('playing');

            if (chunks.length > 1) {
                void this.streamChunks(sid, chunks.slice(1), voice, lang);
            }
        } catch (err: unknown) {
            this._onError(errorMessage(err), "neural");
        }
    }

    /** Synthesize the remaining chunks one by one and append to the queue.
     *  The engine serializes synthesis behind a mutex, so this loop already
     *  keeps it saturated; if playback outpaces it, the native player's
     *  append-on-drain resumes seamlessly (see the underrun handling above). */
    private async streamChunks(
        sid: number,
        chunks: string[],
        voice: NeuralVoice,
        lang: string,
    ) {
        for (const chunk of chunks) {
            if (sid !== this.session || !this.nativeSession) return;
            try {
                const result = await invoke<{ path: string; duration_sec: number; cached: boolean }>(
                    "tts_synthesize", { text: chunk, voice, speed: NEURAL_SYNTH_SPEED, lang },
                );
                if (sid !== this.session || !this.nativeSession) return;
                await invoke("tts_audio_append", { path: result.path });
                this.durationSec += result.duration_sec;
            } catch (err: unknown) {
                if (sid === this.session && this.nativeSession) {
                    this._onError(errorMessage(err), "neural");
                }
                return;
            }
        }
        this.streamDone = true;
    }

    private startProgressTimer() {
        this.stopProgressTimer();
        this.progressTimer = setInterval(async () => {
            // One status request in flight at a time, so a slow IPC can't pile up ticks.
            if (this.polling || this._state !== 'playing' || !this.nativeSession) return;
            this.polling = true;
            const sid = this.session;
            try {
                const status = await invoke<{
                    position: number;
                    duration: number;
                    chunk_index: number;
                    finished: boolean;
                }>("tts_audio_status");
                // The session ended (stop, page change) while the request was in flight.
                if (sid !== this.session || !this.nativeSession) return;

                this.lastPosSec = status.position;
                this.callbacks.onProgress?.(status.position, this.listeningDuration());

                if (
                    status.chunk_index !== this.lastChunkIndex &&
                    this.activeChunks.length > 0 &&
                    status.chunk_index < this.activeChunks.length
                ) {
                    this.lastChunkIndex = status.chunk_index;
                    const chunkText = this.activeChunks[status.chunk_index];
                    this.callbacks.onSentenceChange?.({
                        text: chunkText,
                        index: status.chunk_index,
                        startChar: 0,
                        endChar: chunkText.length,
                    }, this.activeChunks.length);
                }

                if (!this.nearEndEmitted && this.activeChunks.length > 0 && status.chunk_index >= this.activeChunks.length - 1) {
                    this.nearEndEmitted = true;
                    this.callbacks.onNearEnd?.();
                }

                if (status.finished && !this.streamDone && this._state === 'playing' && this.nativeSession) {
                    // Underrun: the queue drained while later chunks are still
                    // synthesizing. Not a completion — hold the playing state;
                    // the native player reports the end of synthesized audio as
                    // the position, and appending the next chunk resumes it.
                    if (import.meta.env.DEV) {
                        console.debug("[tts] queue underrun, waiting for synthesis");
                    }
                } else if (status.finished && this.streamDone && this._state === 'playing' && this.nativeSession) {
                    this._onDone();
                }
            } catch { /* transient IPC error; next tick retries */ }
            finally { this.polling = false; }
        }, 100);
    }

    private stopProgressTimer() {
        if (this.progressTimer) {
            clearInterval(this.progressTimer);
            this.progressTimer = null;
        }
    }

    /** Queued audio as heard at the current speed (the player's own time scale). */
    private listeningDuration(): number {
        return this.durationSec / (this.nativeSpeed > 0 ? this.nativeSpeed : 1);
    }

    /** Real seek over the native player (seconds from the start of the page, at the current speed). */
    async seek(seconds: number) {
        if (!this.nativeSession) return;
        const target = Math.max(0, Math.min(seconds, this.listeningDuration() - 0.05));
        try {
            await invoke("tts_audio_seek", { seconds: target });
            this.lastPosSec = target;
            if (this._state === 'paused') {
                this.callbacks.onProgress?.(target, this.listeningDuration());
            }
        } catch { /* seek unsupported for the current source */ }
    }

    // ── Platform: OS/engine voice with estimated or event-driven timing ─────

    private async speakPlatform(
        text: string,
        voice: string | null,
        speed: number = 1,
        lang?: string,
        meta?: { title?: string; author?: string; queuedPages?: string[] },
    ) {
        const sid = this.session;
        this.platformSpeed = speed > 0 ? speed : 1;
        this.platformLang = lang;
        this.platformTitle = meta?.title;
        this.platformAuthor = meta?.author;
        this.platformQueuedPages = meta?.queuedPages;
        const utteranceId = `theorem-${Date.now().toString(36)}-${++this.utteranceCounter}`;
        this.platformUtteranceId = utteranceId;
        this.fullText = text;
        this.fullWords = text.trim().split(/\s+/);
        this.platformSentences = segmentSentences(text);
        this.lastSentenceIndex = -1;
        this.nearEndEmitted = false;
        this.voice = voice;
        this.lastRangeEnd = 0;
        this.startTime = performance.now();
        this.platformSession = true;
        this.earlyCompletedUtteranceId = null;
        this.setState('loading');
        await this.bindPlatformEvents();
        if (sid !== this.session) return;
        try {
            const result = await invoke<{ languageWarning?: string | null; completionEvents?: boolean } | null>("tts_speak", {
                text,
                voice: voice || "",
                speed: this.platformSpeed,
                lang: lang || null,
                utteranceId,
                title: this.platformTitle ?? null,
                author: this.platformAuthor ?? null,
                queuedPages: this.platformQueuedPages ?? null,
            });
            if (sid !== this.session) return;
            if (this.earlyCompletedUtteranceId === utteranceId) {
                this._onDone();
                return;
            }
            this.setState('playing');
            const warning = result?.languageWarning;
            if (warning && warning !== this.lastLanguageWarning) {
                this.lastLanguageWarning = warning;
                this.callbacks.onWarning?.(warning);
            }

            if (this.platformSentences.length > 0) {
                this.lastSentenceIndex = 0;
                this.callbacks.onSentenceChange?.(this.platformSentences[0], this.platformSentences.length);
            }

            if (!isAndroid()) {
                // Desktop OS voices report no word ranges; estimate progress from the speed.
                const safeSpeed = speed > 0 ? speed : 1;
                const charsPerSec = BASE_CHARS_PER_SEC * safeSpeed;
                const estimatedMs = Math.max(2000, (text.length / charsPerSec) * 1000);

                this.startPlatformFallbackTimer(charsPerSec);

                // The page ends on `tts-utterance-done` when the narration process
                // exits; the timer only covers a backend without that event.
                const completionMs = result?.completionEvents ? fallbackCompletionMs(estimatedMs) : estimatedMs;
                this.completeTimer = setTimeout(() => {
                    this.completeTimer = null;
                    this._onDone();
                }, completionMs);
            }
        } catch (err: unknown) {
            if (sid === this.session) this._onError(errorMessage(err), "platform");
        }
    }

    /** Listeners for the utterance events (the Android plugin, and the end of a
     *  desktop OS voice), bound once until destroy(). */
    private async bindPlatformEvents() {
        if (this.platformEventsBound || !isTauri()) return;
        this.platformEventsBound = true;
        const generation = this.platformBindGeneration;
        const keep = (unlisten: () => void) => {
            if (generation === this.platformBindGeneration) this.platformUnlisteners.push(unlisten);
            else unlisten();
        };
        const unlisteners = await Promise.all([
            listen<UtteranceEvent>("tts-utterance-done", (event) => {
                if (!this.isCurrentUtterance(event.payload)) return;
                if (this._state === 'loading' && !this.nativeSession) {
                    this.earlyCompletedUtteranceId = event.payload?.utteranceId ?? this.platformUtteranceId;
                    return;
                }
                if (this._state === 'playing' && !this.nativeSession) this._onDone();
            }),
            listen<UtteranceEvent>("tts-utterance-error", (event) => {
                if (!this.isCurrentUtterance(event.payload)) return;
                if (!this.nativeSession && (this._state === 'playing' || this._state === 'loading')) {
                    this._onError("Speech engine error", "platform");
                }
            }),
            listen<UtteranceEvent & { start: number; end: number }>("tts-utterance-range", (event) => {
                if (!this.isCurrentUtterance(event.payload)) return;
                this.lastRangeEnd = event.payload.end;
                this.handlePlatformRange(event.payload.start, event.payload.end);
            }),
            listen<{ action?: "play" | "pause" | "next" | "previous" }>("tts-remote-action", (event) => {
                const action = event.payload?.action;
                if (!action) return;
                if (action === "pause" && this.platformSession && this._state === 'playing') {
                    void this.pause(true);
                } else if (action === "play" && this._state === 'paused') {
                    void this.resume();
                } else if (action === "next" && (this._state === 'playing' || this._state === 'paused')) {
                    this._onDone();
                }
            }),
        ]);
        for (const unlisten of unlisteners) keep(unlisten);
    }

    /** An event belongs to the utterance being spoken now (not a stopped or replaced one). */
    private isCurrentUtterance(payload: UtteranceEvent | null | undefined): boolean {
        if (this.nativeSession || !this.platformUtteranceId) return false;
        return payload?.utteranceId === this.platformUtteranceId;
    }

    private unbindPlatformEvents() {
        this.platformBindGeneration++;
        this.platformEventsBound = false;
        for (const unlisten of this.platformUnlisteners.splice(0)) {
            try {
                unlisten();
            } catch (err) {
                console.error("[ImmersionPlayer] Removing a speech event listener failed:", err);
            }
        }
    }

    private handlePlatformRange(start: number, _end: number) {
        if (!this.platformSentences || this.platformSentences.length === 0) return;
        let foundIdx = -1;
        for (let i = 0; i < this.platformSentences.length; i++) {
            const s = this.platformSentences[i];
            if (start >= s.startChar && start < s.endChar) {
                foundIdx = i;
                break;
            }
        }
        if (foundIdx === -1) {
            for (let i = this.platformSentences.length - 1; i >= 0; i--) {
                if (start >= this.platformSentences[i].startChar) {
                    foundIdx = i;
                    break;
                }
            }
        }
        if (foundIdx !== -1 && foundIdx !== this.lastSentenceIndex && foundIdx < this.platformSentences.length) {
            this.lastSentenceIndex = foundIdx;
            this.callbacks.onSentenceChange?.(this.platformSentences[foundIdx], this.platformSentences.length);
            if (!this.nearEndEmitted && foundIdx >= this.platformSentences.length - 1) {
                this.nearEndEmitted = true;
                this.callbacks.onNearEnd?.();
            }
        }
    }

    private startPlatformFallbackTimer(charsPerSec: number) {
        this.stopPlatformFallbackTimer();
        this.platformFallbackTimer = setInterval(() => {
            if (this._state !== 'playing' || this.nativeSession || isAndroid()) {
                this.stopPlatformFallbackTimer();
                return;
            }
            const elapsedSec = (performance.now() - this.startTime) / 1000;
            const charsSpoken = elapsedSec * charsPerSec;
            let foundIdx = 0;
            for (let i = 0; i < this.platformSentences.length; i++) {
                if (charsSpoken >= this.platformSentences[i].startChar) {
                    foundIdx = i;
                }
            }
            if (foundIdx !== this.lastSentenceIndex && foundIdx < this.platformSentences.length) {
                this.lastSentenceIndex = foundIdx;
                this.callbacks.onSentenceChange?.(this.platformSentences[foundIdx], this.platformSentences.length);
                if (!this.nearEndEmitted && foundIdx >= this.platformSentences.length - 1) {
                    this.nearEndEmitted = true;
                    this.callbacks.onNearEnd?.();
                }
            }
        }, 120);
    }

    private stopPlatformFallbackTimer() {
        if (this.platformFallbackTimer) {
            clearInterval(this.platformFallbackTimer);
            this.platformFallbackTimer = null;
        }
    }

    // ── Transport ────────────────────────────────────────────────────────────

    async pause(skipPlatformStop = false) {
        if (this._state !== 'playing') return;
        if (this.webSession) {
            if (typeof window !== "undefined" && "speechSynthesis" in window) {
                window.speechSynthesis.pause();
            }
            this.setState('paused');
            return;
        }
        if (this.nativeSession) {
            await invoke("tts_audio_pause").catch(e => console.error("[catch]", e));
            if (import.meta.env.DEV) {
                console.debug("[tts] paused at", this.lastPosSec.toFixed(1), "s");
            }
            this.stopProgressTimer();
            this.setState('paused');
            return;
        }

        if (this.completeTimer) { clearTimeout(this.completeTimer); this.completeTimer = null; }
        if (!skipPlatformStop) {
            await invoke("tts_stop").catch(e => console.error("[catch]", e));
        }

        // Resume from the last real word boundary when the engine reports
        // ranges (Android), otherwise estimate from elapsed time.
        this.platformSession = false;
        let wordsToDrop = 0;
        if (isAndroid() && this.lastRangeEnd > 0) {
            let boundary = Math.min(this.lastRangeEnd, this.fullText.length);
            if (
                boundary > 0 &&
                boundary < this.fullText.length &&
                /\S/.test(this.fullText[boundary - 1]) &&
                /\S/.test(this.fullText[boundary])
            ) {
                while (boundary > 0 && /\S/.test(this.fullText[boundary - 1])) {
                    boundary--;
                }
            }
            const spoken = this.fullText.slice(0, boundary).trim();
            wordsToDrop = spoken ? spoken.split(/\s+/).length : 0;
        } else {
            const elapsedSec = (performance.now() - this.startTime) / 1000;
            const charsSpoken = Math.floor(elapsedSec * BASE_CHARS_PER_SEC * this.platformSpeed);
            let charCount = 0;
            for (let i = 0; i < this.fullWords.length; i++) {
                charCount += this.fullWords[i].length + (i > 0 ? 1 : 0);
                if (charCount >= charsSpoken) { wordsToDrop = i + 1; break; }
            }
            if (charCount < charsSpoken) {
                wordsToDrop = this.fullWords.length;
            }
        }
        this.fullText = this.fullWords.slice(wordsToDrop).join(" ");
        this.fullWords = this.fullWords.slice(wordsToDrop);
        this.startTime = performance.now();
        this.setState('paused');
    }

    async resume() {
        if (this._state !== 'paused') return;
        if (this.webSession) {
            if (typeof window !== "undefined" && "speechSynthesis" in window) {
                window.speechSynthesis.resume();
                this.setState('playing');
            }
            return;
        }
        if (!isTauri()) return;
        if (this.nativeSession) {
            await invoke("tts_audio_resume").catch(e => console.error("[catch]", e));
            this.startProgressTimer();
            this.setState('playing');
            return;
        }
        const remaining = this.fullText.trim();
        if (!remaining) { this._onDone(); return; }
        await this.speakPlatform(remaining, this.voice, this.platformSpeed, this.platformLang, {
            title: this.platformTitle,
            author: this.platformAuthor,
            queuedPages: this.platformQueuedPages,
        });
    }

    async stop() {
        const hadPlatform = this.platformSession;
        this._clearAll(true);
        if (hadPlatform && isTauri()) await invoke("tts_stop").catch(e => console.error("[catch]", e));
        this.setState('idle');
        this.scheduleEngineUnload();
    }

    /** Change the speed of the playing neural page (the native player time-stretches it;
     *  nothing is re-synthesized). Platform voices pick the new speed up on the next page. */
    async setSpeed(speed: number) {
        if (!isTauri() || !(speed > 0)) return;
        if (this.nativeSession) {
            this.nativeSpeed = speed;
            await invoke("tts_audio_set_speed", { speed }).catch((e) => console.error("[catch]", e));
        }
    }

    async enqueueUpcomingPages(pages: string[]) {
        if (!isTauri() || !isAndroid() || pages.length === 0) return;
        const normalizedPages = pages
            .map((page) => normalizeTextForAudio(page.trim(), this.platformLang))
            .filter(Boolean);
        if (normalizedPages.length === 0) return;
        try {
            await invoke("tts_set_narration_queue", { pages: normalizedPages });
        } catch { /* best-effort background queue */ }
    }

    /** Fire-and-forget synthesis of the next page's first chunk so it plays back instantly. */
    async prefetch(text: string, opts: SpeakOptions = {}) {
        if (!isTauri() || !text.trim()) return;
        const neural = await getNeuralStatus();
        if (!neural.available) return;
        const normalized = normalizeTextForAudio(text.trim(), opts.lang);
        const voice = resolveNeuralVoice(opts.voice);
        const lang = opts.lang || "en";
        try {
            const chunks = await invoke<string[]>("tts_text_chunks", { text: normalized, lang });
            if (chunks.length > 0) {
                await invoke("tts_prefetch", { text: chunks[0], voice, speed: NEURAL_SYNTH_SPEED, lang });
            }
        } catch { /* prefetch is best-effort */ }
    }

    private _clearAll(skipPlatformStop = false) {
        this.session++;
        if (this.webSession) {
            this.webSession = false;
            if (typeof window !== "undefined" && "speechSynthesis" in window) {
                try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
            }
        }
        if (this.nativeSession) {
            invoke("tts_audio_stop").catch(() => { /* already stopped */ });
        }
        const hadPlatform = this.platformSession;
        this.platformSession = false;
        this.earlyCompletedUtteranceId = null;
        if (!skipPlatformStop && hadPlatform && isTauri()) {
            invoke("tts_stop").catch(() => { /* already stopped */ });
        }
        this.nativeSession = false;
        this.streamDone = false;
        this.stopProgressTimer();
        this.stopPlatformFallbackTimer();
        this.durationSec = 0;
        this.lastPosSec = 0;
        this.activeChunks = [];
        this.lastChunkIndex = -1;
        this.platformSentences = [];
        this.lastSentenceIndex = -1;
        this.nearEndEmitted = false;
        if (this.completeTimer) { clearTimeout(this.completeTimer); this.completeTimer = null; }
        this.fullText = ''; this.fullWords = []; this.voice = null; this.lastRangeEnd = 0;
        this.platformTitle = undefined;
        this.platformAuthor = undefined;
        this.platformQueuedPages = undefined;
        this.platformUtteranceId = null;
        this.callbacks.onSentenceChange?.(null, 0);
    }

    private _onDone() {
        this._clearAll();
        this.setState('idle');
        this.callbacks.onComplete?.();
        this.scheduleEngineUnload();
    }

    private _onError(msg: string, engine: TtsEngine) {
        this._clearAll();
        this.setState('idle');
        this.callbacks.onError?.(msg, engine);
        this.scheduleEngineUnload();
    }

    static async getVoices(): Promise<{ name: string; lang: string }[]> {
        if (isAndroid()) {
            try {
                const v = await invoke<Array<{ name: string; locale: string }>>("tts_get_voices");
                if (v.length > 0) return v.map(x => ({ name: x.name, lang: x.locale }));
            } catch {  }
        }
        if (typeof window !== "undefined" && window.speechSynthesis) {
            const voices = window.speechSynthesis.getVoices();
            if (voices.length > 0) return voices.map(v => ({ name: v.name, lang: v.lang }));
        }
        return [];
    }

    static async loadVoices(): Promise<{ name: string; lang: string }[]> {
        return ImmersionPlayer.getVoices();
    }

    destroy() {
        const hadPlatform = this.platformSession;
        this._clearAll(true);
        this.cancelEngineUnload();
        this.unbindPlatformEvents();
        if (isTauri()) {
            if (hadPlatform) {
                Promise.resolve(invoke("tts_stop")).catch(e => console.error("[catch]", e));
            }
            Promise.resolve(invoke("tts_engine_unload")).catch(e => console.error("[catch]", e));
        }
        this.callbacks = {};
    }
}

export const immersionPlayer = new ImmersionPlayer();
