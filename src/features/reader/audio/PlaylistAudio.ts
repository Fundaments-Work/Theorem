import type { AudioTrackPart } from "../../../core/types";
import { isSafeWebUrl } from "../../../core/lib/url-safety";
import type { AudiobookAudio } from "./native-audiobook";

/**
 * Multi-part streaming HTML5 audio adapter for OPDS/LibriVox companion audiobooks.
 * Presents cumulative time and duration across `parts` through the shared AudiobookAudio
 * interface so transport, chapter seeks, sleep timers and MediaSession behave like a single file.
 */
export class PlaylistAudio extends EventTarget implements AudiobookAudio {
    preload = "metadata";
    duration = Number.NaN;
    error: { code: number } | null = null;
    paused = true;

    private readonly parts: AudioTrackPart[];
    private readonly partOffsets: number[];
    private readonly partDurations: number[];
    private readonly el: HTMLAudioElement;
    private partIndex = 0;
    private rate = 1;
    private readyDispatched = false;
    private wantsPlay = false;
    private switching = false;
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

        this.el = new Audio();
        this.el.preload = "metadata";
        this.el.muted = false;
        this.el.volume = 1;
        this.el.setAttribute?.("playsinline", "");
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
        this.el.addEventListener("loadedmetadata", () => {
            if (this.disposed) return;
            const d = this.el.duration;
            if (Number.isFinite(d) && d > 0) {
                this.partDurations[this.partIndex] = d;
                this.recomputeOffsets();
            }
            if (!this.readyDispatched) {
                this.readyDispatched = true;
                this.dispatchEvent(new Event("loadedmetadata"));
            }
            if (this.wantsPlay && this.el.paused) {
                void this.el.play().catch(() => {
                    this.paused = true;
                    this.wantsPlay = false;
                    this.dispatchEvent(new Event("pause"));
                });
            }
        });
        this.el.addEventListener("canplay", () => {
            if (!this.disposed) this.dispatchEvent(new Event("canplay"));
        });
        this.el.addEventListener("waiting", () => {
            if (!this.disposed) this.dispatchEvent(new Event("waiting"));
        });
        this.el.addEventListener("playing", () => {
            if (this.disposed) return;
            this.paused = false;
            this.dispatchEvent(new Event("playing"));
        });
        this.el.addEventListener("play", () => {
            if (this.disposed) return;
            this.paused = false;
            this.dispatchEvent(new Event("play"));
        });
        this.el.addEventListener("pause", () => {
            if (this.disposed) return;
            if (!this.switching) {
                this.wantsPlay = false;
                this.paused = true;
                this.dispatchEvent(new Event("pause"));
            }
        });
        this.el.addEventListener("timeupdate", () => {
            if (this.disposed) return;
            this.dispatchEvent(new Event("timeupdate"));
        });
        this.el.addEventListener("seeked", () => {
            if (!this.disposed) this.dispatchEvent(new Event("seeked"));
        });
        this.el.addEventListener("ratechange", () => {
            if (!this.disposed) this.dispatchEvent(new Event("ratechange"));
        });
        this.el.addEventListener("volumechange", () => {
            if (!this.disposed) this.dispatchEvent(new Event("volumechange"));
        });
        this.el.addEventListener("ended", () => {
            if (this.disposed) return;
            if (this.partIndex + 1 < this.parts.length) {
                this.loadPart(this.partIndex + 1, 0, true);
            } else {
                this.wantsPlay = false;
                this.paused = true;
                this.dispatchEvent(new Event("ended"));
            }
        });
        this.el.addEventListener("error", () => {
            if (this.disposed) return;
            this.error = this.el.error ? { code: this.el.error.code } : { code: 4 };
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
        const targetUrl = this.parts[clampedIndex].url;
        if (!isSafeWebUrl(targetUrl)) {
            this.error = { code: 4 };
            this.wantsPlay = false;
            this.paused = true;
            this.dispatchEvent(new Event("error"));
            return;
        }
        this.switching = true;
        this.el.src = targetUrl;
        this.el.playbackRate = this.rate;
        this.switching = false;
        if (offsetSec > 0) {
            const seekWhenReady = () => {
                this.el.removeEventListener("loadedmetadata", seekWhenReady);
                if (!this.disposed) {
                    const max = Number.isFinite(this.el.duration) && this.el.duration > 0 ? this.el.duration : offsetSec;
                    this.el.currentTime = Math.max(0, Math.min(offsetSec, max));
                }
            };
            this.el.addEventListener("loadedmetadata", seekWhenReady);
        }
        if (autoPlay) {
            void this.el.play().catch(() => {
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
            this.el.pause();
            this.el.src = "";
        }
    }

    get currentTime(): number {
        const base = this.partOffsets[this.partIndex] ?? 0;
        const local = Number.isFinite(this.el.currentTime) ? this.el.currentTime : 0;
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
            this.el.currentTime = localOffset;
            this.dispatchEvent(new Event("seeked"));
        } else {
            this.loadPart(targetIndex, localOffset, !this.paused);
        }
    }

    get playbackRate(): number {
        return this.rate;
    }

    set playbackRate(next: number) {
        this.rate = next;
        this.el.playbackRate = next;
    }

    get muted(): boolean {
        return this.el.muted;
    }

    set muted(value: boolean) {
        this.el.muted = value;
    }

    get volume(): number {
        return this.el.volume;
    }

    set volume(value: number) {
        this.el.volume = Math.max(0, Math.min(1, value));
    }

    async play(): Promise<void> {
        this.wantsPlay = true;
        this.el.muted = false;
        if (this.el.volume === 0) this.el.volume = 1;
        this.dispatchEvent(new Event("waiting"));
        await this.el.play();
    }

    pause(): void {
        this.wantsPlay = false;
        this.paused = true;
        this.el.pause();
    }
}
