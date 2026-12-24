import { convertFileSrc } from "@tauri-apps/api/core";
import type { AudioTrackPart } from "../../../core/types";
import { isTauri } from "../../../core/lib/env";
import { isSafeWebUrl } from "../../../core/lib/url-safety";
import type { AudiobookAudio } from "./native-audiobook";

/**
 * Multi-part streaming HTML5 audio adapter for OPDS/LibriVox companion audiobooks.
 * Presents cumulative time and duration across `parts` through the shared AudiobookAudio
 * interface so transport, chapter seeks, sleep timers and MediaSession behave like a single file.
 */
export class PlaylistAudio extends EventTarget implements AudiobookAudio {
    preload = "auto";
    duration = Number.NaN;
    error: { code: number } | null = null;
    paused = true;

    private readonly parts: AudioTrackPart[];
    private readonly partOffsets: number[];
    private readonly partDurations: number[];
    readonly element: HTMLAudioElement;
    private partIndex = 0;
    private rate = 1;
    private readyDispatched = false;
    private wantsPlay = false;
    /** Ignore the pause event the media element emits while loading a new src. */
    private ignoreLoadPause = false;
    private disposed = false;

    constructor(parts: AudioTrackPart[]) {
        super();
        this.parts = parts;
        this.partDurations = parts.map((p) => (Number.isFinite(p.durationSec) && p.durationSec > 0 ? p.durationSec : 0));
        this.partOffsets = [];
        let acc = 0;
        for (const d of this.partDurations) {
            this.partOffsets.push(acc);
            acc += d;
        }
        if (acc > 0) this.duration = acc;

        this.element = new Audio();
        this.element.preload = "auto";
        this.element.muted = false;
        this.element.volume = 1;
        this.element.setAttribute?.("playsinline", "");
        this.bindEvents();
        this.loadPart(0, 0, false);
    }

    private recomputeOffsets(): void {
        let acc = 0;
        for (let i = 0; i < this.partDurations.length; i++) {
            this.partOffsets[i] = acc;
            acc += this.partDurations[i];
        }
        if (acc > 0) this.duration = acc;
    }

    private bindEvents(): void {
        this.element.addEventListener("loadedmetadata", () => {
            if (this.disposed) return;
            this.ignoreLoadPause = false;
            const d = this.element.duration;
            if (Number.isFinite(d) && d > 0) {
                this.partDurations[this.partIndex] = d;
                const previousDuration = this.duration;
                this.recomputeOffsets();
                if (this.duration !== previousDuration) {
                    this.dispatchEvent(new Event("durationchange"));
                }
            }
            if (!this.readyDispatched) {
                this.readyDispatched = true;
                this.dispatchEvent(new Event("loadedmetadata"));
            }
            if (this.wantsPlay && this.element.paused) {
                void this.element.play().catch(() => {
                    this.paused = true;
                    this.wantsPlay = false;
                    this.dispatchEvent(new Event("pause"));
                });
            }
        });
        this.element.addEventListener("canplay", () => {
            if (!this.disposed) this.dispatchEvent(new Event("canplay"));
        });
        this.element.addEventListener("waiting", () => {
            if (!this.disposed) this.dispatchEvent(new Event("waiting"));
        });
        this.element.addEventListener("playing", () => {
            if (this.disposed) return;
            this.paused = false;
            this.dispatchEvent(new Event("playing"));
        });
        this.element.addEventListener("play", () => {
            if (this.disposed) return;
            this.paused = false;
            this.dispatchEvent(new Event("play"));
        });
        this.element.addEventListener("pause", () => {
            if (this.disposed) return;
            if (!this.ignoreLoadPause) {
                this.wantsPlay = false;
                this.paused = true;
                this.dispatchEvent(new Event("pause"));
            }
        });
        this.element.addEventListener("timeupdate", () => {
            if (this.disposed) return;
            this.dispatchEvent(new Event("timeupdate"));
        });
        this.element.addEventListener("seeked", () => {
            if (!this.disposed) this.dispatchEvent(new Event("seeked"));
        });
        this.element.addEventListener("ratechange", () => {
            if (!this.disposed) this.dispatchEvent(new Event("ratechange"));
        });
        this.element.addEventListener("volumechange", () => {
            if (!this.disposed) this.dispatchEvent(new Event("volumechange"));
        });
        this.element.addEventListener("ended", () => {
            if (this.disposed) return;
            if (this.partIndex + 1 < this.parts.length) {
                this.loadPart(this.partIndex + 1, 0, true);
            } else {
                this.wantsPlay = false;
                this.paused = true;
                this.dispatchEvent(new Event("ended"));
            }
        });
        this.element.addEventListener("error", () => {
            if (this.disposed) return;
            this.ignoreLoadPause = false;
            this.error = this.element.error ? { code: this.element.error.code } : { code: 4 };
            this.wantsPlay = false;
            this.paused = true;
            this.dispatchEvent(new Event("error"));
        });
    }

    private loadPart(index: number, offsetSec: number, autoPlay: boolean): void {
        const clampedIndex = Math.max(0, Math.min(index, this.parts.length - 1));
        this.partIndex = clampedIndex;
        this.wantsPlay = autoPlay;
        this.error = null;
        const rawUrl = this.parts[clampedIndex].url;
        const targetUrl = isSafeWebUrl(rawUrl)
            ? rawUrl
            : isTauri() && rawUrl && !rawUrl.startsWith("javascript:") && !rawUrl.startsWith("data:")
                ? convertFileSrc(rawUrl)
                : "";
        if (!targetUrl) {
            this.error = { code: 4 };
            this.wantsPlay = false;
            this.paused = true;
            this.dispatchEvent(new Event("error"));
            return;
        }
        // Loading a new src resets the media element and queues a pause event.
        // It is part of the load, not the listener pausing playback.
        this.ignoreLoadPause = true;
        this.element.src = targetUrl;
        this.element.playbackRate = this.rate;
        if (offsetSec > 0) {
            const seekWhenReady = () => {
                this.element.removeEventListener("loadedmetadata", seekWhenReady);
                if (!this.disposed) {
                    const max = Number.isFinite(this.element.duration) && this.element.duration > 0 ? this.element.duration : offsetSec;
                    this.element.currentTime = Math.max(0, Math.min(offsetSec, max));
                }
            };
            this.element.addEventListener("loadedmetadata", seekWhenReady);
        }
        if (autoPlay) {
            void this.element.play().catch(() => {
                // Will retry on loadedmetadata or surface pause cleanly.
            });
        }
    }

    get src(): string {
        return this.parts[this.partIndex]?.url ?? "";
    }

    set src(value: string) {
        if (value === "" && !this.disposed) {
            this.disposed = true;
            this.wantsPlay = false;
            this.paused = true;
            this.element.pause();
            this.element.src = "";
            this.element.remove?.();
        }
    }

    get currentTime(): number {
        const base = this.partOffsets[this.partIndex] ?? 0;
        const local = Number.isFinite(this.element.currentTime) ? this.element.currentTime : 0;
        return base + local;
    }

    set currentTime(globalSec: number) {
        if (!Number.isFinite(globalSec) || globalSec < 0 || this.disposed) return;
        let targetIndex = 0;
        for (let i = 0; i < this.parts.length; i++) {
            const start = this.partOffsets[i] ?? 0;
            const end = start + (this.partDurations[i] ?? 0);
            if (globalSec < end || i === this.parts.length - 1) {
                targetIndex = i;
                break;
            }
        }
        const localOffset = Math.max(0, globalSec - (this.partOffsets[targetIndex] ?? 0));
        if (targetIndex === this.partIndex) {
            this.element.currentTime = localOffset;
            this.dispatchEvent(new Event("seeked"));
        } else {
            this.loadPart(targetIndex, localOffset, this.wantsPlay || !this.paused);
        }
    }

    get playbackRate(): number {
        return this.rate;
    }

    set playbackRate(next: number) {
        this.rate = next;
        this.element.playbackRate = next;
    }

    get muted(): boolean {
        return this.element.muted;
    }

    set muted(value: boolean) {
        this.element.muted = value;
    }

    get volume(): number {
        return this.element.volume;
    }

    set volume(value: number) {
        this.element.volume = Math.max(0, Math.min(1, value));
    }

    async play(): Promise<void> {
        this.wantsPlay = true;
        if (this.element.volume === 0) this.element.volume = 1;
        this.dispatchEvent(new Event("waiting"));
        try {
            await this.element.play();
        } catch (error) {
            this.paused = true;
            this.wantsPlay = false;
            throw error;
        }
    }

    pause(): void {
        this.wantsPlay = false;
        this.ignoreLoadPause = false;
        this.paused = true;
        this.element.pause();
    }
}
