import { invoke } from "@tauri-apps/api/core";

/** The controls used by the audiobook bar, shared by HTML and native audio. */
export interface AudiobookAudio extends EventTarget {
    preload: string;
    src: string;
    currentTime: number;
    duration: number;
    playbackRate: number;
    readonly paused: boolean;
    readonly error: { readonly code: number } | null;
    play(): Promise<void>;
    pause(): void;
}

interface Snapshot {
    ready: boolean;
    playing: boolean;
    finished: boolean;
    position: number;
    duration: number;
}

const POLL_MS = 250;
/** Poll faster until duration/metadata is ready so Play is not delayed by a tick. */
const FAST_POLL_MS = 60;

export type NativeAudiobookPrefix = "linux_audiobook" | "opus_audiobook" | "android_audiobook";

export interface NativeAudiobookOptions {
    parts?: string[];
    title?: string;
    author?: string;
    /** Start position (seconds) when resuming; Android passes it to ExoPlayer at open. */
    startPositionSec?: number;
}

/** Native playback handles Linux (WebKitGTK lacks asset URL audio) and Android Media3. */
export class NativeAudiobookAudio extends EventTarget implements AudiobookAudio {
    preload = "";
    duration = Number.NaN;
    error: { code: number } | null = null;
    paused = true;
    private path: string;
    private readonly commandPrefix: NativeAudiobookPrefix;
    private id: number | null = null;
    private readonly onPageHide = () => {
        if (this.id !== null) {
            const id = this.id;
            this.id = null;
            void invoke(`${this.commandPrefix}_close`, { id }).catch(() => undefined);
        }
    };
    private position = 0;
    private positionRevision = 0;
    private readonly startPositionSec: number;
    private rate = 1;
    private metadataReady = false;
    private ended = false;
    private disposed = false;
    private wantsPlayback = false;
    private playbackRevision = 0;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private queue: Promise<void> = Promise.resolve();
    private readyResolve!: () => void;
    private readyReject!: (error: Error) => void;
    private ready = new Promise<void>((resolve, reject) => {
        this.readyResolve = resolve;
        this.readyReject = reject;
    });
    private openedResolve!: () => void;
    private openedReject!: (error: Error) => void;
    private opened = new Promise<void>((resolve, reject) => {
        this.openedResolve = resolve;
        this.openedReject = reject;
    });

    constructor(
        path: string,
        commandPrefix: NativeAudiobookPrefix = "linux_audiobook",
        options?: NativeAudiobookOptions,
    ) {
        super();
        this.path = path;
        this.commandPrefix = commandPrefix;
        this.startPositionSec = Number.isFinite(options?.startPositionSec) && (options?.startPositionSec ?? 0) > 0
            ? options!.startPositionSec!
            : 0;
        if (typeof window !== "undefined") {
            window.addEventListener("pagehide", this.onPageHide);
        }
        // The player may fail before a play request is made.
        void this.ready.catch(() => undefined);
        void this.opened.catch(() => undefined);
        const openArgs: Record<string, unknown> = { path };
        if (commandPrefix === "android_audiobook") {
            if (options?.parts && options.parts.length > 0) openArgs.parts = options.parts;
            if (options?.title) openArgs.title = options.title;
            if (options?.author) openArgs.author = options.author;
            if (this.startPositionSec > 0) openArgs.startPositionSec = this.startPositionSec;
        }
        void invoke<number>(`${this.commandPrefix}_open`, openArgs).then(async id => {
            if (this.disposed) {
                await invoke(`${this.commandPrefix}_close`, { id });
                return;
            }
            this.id = id;
            this.openedResolve();
            this.schedulePoll(0);
        }).catch(() => this.fail());
    }

    get src(): string { return this.path; }
    set src(value: string) {
        this.path = value;
        if (value !== "" || this.disposed) return;
        this.disposed = true;
        if (typeof window !== "undefined") {
            window.removeEventListener("pagehide", this.onPageHide);
        }
        this.wantsPlayback = false;
        this.playbackRevision += 1;
        if (this.timer !== null) clearTimeout(this.timer);
        this.readyReject(new Error("Audiobook player closed"));
        this.openedReject(new Error("Audiobook player closed"));
        const id = this.id;
        this.id = null;
        if (id !== null) void this.enqueue(() => invoke(`${this.commandPrefix}_close`, { id })).catch(() => undefined);
    }

    get currentTime(): number { return this.position; }
    set currentTime(seconds: number) {
        if (!Number.isFinite(seconds) || seconds < 0 || this.disposed) return;
        this.position = seconds;
        this.positionRevision += 1;
        if (!this.metadataReady || this.id === null) return;
        const id = this.id;
        void this.enqueue(() => invoke(`${this.commandPrefix}_seek`, { id, seconds }))
            .then(() => { if (!this.disposed) this.dispatchEvent(new Event("seeked")); })
            .catch(() => this.fail());
    }

    get playbackRate(): number { return this.rate; }
    set playbackRate(rate: number) {
        if (!Number.isFinite(rate) || rate <= 0 || this.disposed) return;
        this.rate = rate;
        if (!this.metadataReady || this.id === null) return;
        const id = this.id;
        void this.enqueue(() => invoke(`${this.commandPrefix}_set_rate`, { id, rate }))
            .then(() => { if (!this.disposed) this.dispatchEvent(new Event("ratechange")); })
            .catch(() => this.fail());
    }

    async play(): Promise<void> {
        this.wantsPlayback = true;
        const revision = ++this.playbackRevision;
        if (this.disposed) throw new Error("Audiobook player closed");
        if (this.error) throw new Error("Cannot load audiobook");
        // Android gets the resume position at open and can start immediately.
        // Linux needs metadata before its seek, so resuming waits for ready;
        // fresh starts do not.
        if (this.commandPrefix === "android_audiobook" || this.startPositionSec <= 0) {
            await this.opened;
        } else {
            await this.ready;
        }
        if (this.disposed || this.id === null) throw new Error("Audiobook player closed");
        if (this.error) throw new Error("Cannot load audiobook");
        if (!this.wantsPlayback || revision !== this.playbackRevision) return;
        const id = this.id;
        try {
            await this.enqueue(() => invoke(`${this.commandPrefix}_play`, { id }));
            if (this.disposed || this.error || !this.wantsPlayback || revision !== this.playbackRevision) return;
            this.ended = false;
            this.paused = false;
            this.dispatchEvent(new Event("play"));
        } catch (error) {
            this.fail();
            throw error;
        }
    }

    pause(): void {
        if (this.disposed) return;
        const wasRequested = this.wantsPlayback || !this.paused;
        this.wantsPlayback = false;
        const revision = ++this.playbackRevision;
        if (this.id === null || !wasRequested) return;
        this.paused = true;
        const id = this.id;
        void this.enqueue(() => invoke(`${this.commandPrefix}_pause`, { id }))
            .then(() => { if (!this.disposed && revision === this.playbackRevision) this.dispatchEvent(new Event("pause")); })
            .catch(() => this.fail());
    }

    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.queue.then(operation);
        this.queue = result.then(() => undefined, () => undefined);
        return result;
    }

    private schedulePoll(delay: number): void {
        if (this.disposed || this.error) return;
        this.timer = setTimeout(() => { void this.poll(); }, delay);
    }

    private async poll(): Promise<void> {
        if (this.disposed || this.id === null) return;
        const id = this.id;
        try {
            const revision = this.positionRevision;
            const playbackRevision = this.playbackRevision;
            const status = await this.enqueue(() => invoke<Snapshot>(`${this.commandPrefix}_snapshot`, { id }));
            if (this.disposed) return;
            if (revision === this.positionRevision) this.position = status.position;
            if (status.ready && !this.metadataReady) {
                this.duration = status.duration;
                this.metadataReady = true;
                if (this.rate !== 1) await this.enqueue(() => invoke(`${this.commandPrefix}_set_rate`, { id, rate: this.rate }));
                if (this.disposed) return;
                this.readyResolve();
                this.dispatchEvent(new Event("loadedmetadata"));
            }
            if (this.metadataReady) {
                if (
                    this.commandPrefix === "android_audiobook" &&
                    playbackRevision === this.playbackRevision &&
                    !status.finished
                ) {
                    const shouldBePaused = !status.playing;
                    if (shouldBePaused !== this.paused) {
                        this.paused = shouldBePaused;
                        this.wantsPlayback = status.playing;
                        this.dispatchEvent(new Event(status.playing ? "play" : "pause"));
                    }
                }
                this.dispatchEvent(new Event("timeupdate"));
            }
            if (status.finished && !this.ended && playbackRevision === this.playbackRevision) {
                this.ended = true;
                this.paused = true;
                this.wantsPlayback = false;
                this.dispatchEvent(new Event("ended"));
            }
            this.schedulePoll(this.metadataReady ? POLL_MS : FAST_POLL_MS);
        } catch {
            this.fail();
        }
    }

    private fail(): void {
        if (this.disposed || this.error) return;
        this.error = { code: 4 };
        this.paused = true;
        this.wantsPlayback = false;
        if (this.timer !== null) clearTimeout(this.timer);
        if (typeof window !== "undefined") {
            window.removeEventListener("pagehide", this.onPageHide);
        }
        const id = this.id;
        this.id = null;
        if (id !== null) {
            void this.enqueue(() => invoke(`${this.commandPrefix}_close`, { id })).catch(() => undefined);
        }
        this.readyReject(new Error("Cannot load audiobook"));
        this.openedReject(new Error("Cannot load audiobook"));
        this.dispatchEvent(new Event("error"));
    }
}
