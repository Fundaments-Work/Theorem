import type { AudioChapter, TocItem } from "../../../core/types";

/**
 * Maps human-narrated audiobook chapters to the reader's table of contents.
 * There is no word-level timing metadata in arbitrary M4B/MP3 audiobooks, so
 * sync is chapter-level: match titles first, then numbering, then direct
 * index when both sides have the same size.
 */
export interface AudiobookChapterSync {
    byChapterId: Map<string, TocItem>;
    byHref: Map<string, AudioChapter>;
}

interface FlatTocEntry {
    item: TocItem;
    index: number;
    leaf: boolean;
}

function flattenTocEntries(items: readonly TocItem[], out: FlatTocEntry[]): void {
    for (const item of items) {
        const children = item.subitems ?? [];
        const entry: FlatTocEntry = {
            item,
            index: out.length,
            leaf: children.length === 0,
        };
        out.push(entry);
        if (children.length > 0) {
            flattenTocEntries(children, out);
            // A parent item with children is still a possible title match, but
            // fallback ordering should use the leaf chapters.
        }
    }
}

const ROMAN_RE = /^m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/;
const ROMAN_VALUES: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };

function romanToNumber(token: string): number | null {
    if (!token || !ROMAN_RE.test(token)) return null;
    let total = 0;
    let previous = 0;
    for (let i = token.length - 1; i >= 0; i--) {
        const value = ROMAN_VALUES[token[i]];
        if (value < previous) total -= value;
        else {
            total += value;
            previous = value;
        }
    }
    return total > 0 ? total : null;
}

function normalizeLabel(label: string): { full: string; withoutLeadingNumber: string | null } {
    let text = (label ?? "")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
    // Strip leading "Chapter 1", "Ch. 1", "Part II", "Track 03" markers.
    text = text.replace(/(?:^|\s)(?:chapter|ch\.?|part|pt\.?|section|book|track|disc)\s*(?=[0-9ivxlcdm])/g, " ");
    const tokens = text
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((token) => {
            if (/^\d+$/.test(token)) {
                const numeric = Number.parseInt(token, 10);
                return Number.isFinite(numeric) ? String(numeric) : token;
            }
            const roman = romanToNumber(token);
            return roman !== null ? String(roman) : token;
        });
    if (tokens.length === 0) return { full: "", withoutLeadingNumber: null };
    const full = tokens.join(" ");
    if (/^\d+$/.test(tokens[0]) && tokens.length > 1) {
        return { full, withoutLeadingNumber: tokens.slice(1).join(" ") };
    }
    return { full, withoutLeadingNumber: null };
}

function titleKeys(label: string): string[] {
    const { full, withoutLeadingNumber } = normalizeLabel(label);
    const keys: string[] = [];
    if (full) keys.push(full);
    if (withoutLeadingNumber) keys.push(`title:${withoutLeadingNumber}`);
    return keys;
}

export function mapAudiobookChaptersToToc(
    chapters: readonly AudioChapter[],
    toc: readonly TocItem[],
): AudiobookChapterSync {
    const byChapterId = new Map<string, TocItem>();
    const byHref = new Map<string, AudioChapter>();
    const flat: FlatTocEntry[] = [];
    flattenTocEntries(toc, flat);
    if (chapters.length === 0 || flat.length === 0) {
        return { byChapterId, byHref };
    }

    const keysByFlatIndex = new Map<number, Set<string>>();
    for (const entry of flat) {
        keysByFlatIndex.set(entry.index, new Set(titleKeys(entry.item.label)));
    }
    const used = new Set<number>();
    let cursor = 0;

    // Pass 1: title matches, keeping the TOC order monotonic where possible.
    for (const chapter of chapters) {
        const keys = titleKeys(chapter.title);
        let found = -1;
        for (const key of keys) {
            const candidates: number[] = [];
            for (const entry of flat) {
                if (!used.has(entry.index) && keysByFlatIndex.get(entry.index)?.has(key)) {
                    candidates.push(entry.index);
                }
            }
            found = candidates.find((index) => index >= cursor) ?? candidates[0] ?? -1;
            if (found >= 0) break;
        }
        if (found >= 0) {
            used.add(found);
            cursor = found;
            byChapterId.set(chapter.id, flat[found].item);
        }
    }

    // Pass 2: if the audiobook and TOC have the same number of chapters, use
    // the reading order for any unmatched titles (e.g. "Chapter 01" vs a
    // localized or differently worded TOC).
    const ordered = flat.filter((entry) => entry.leaf);
    const fallback = ordered.length > 0 ? ordered : flat;
    if (fallback.length === chapters.length) {
        chapters.forEach((chapter, index) => {
            if (!byChapterId.has(chapter.id)) {
                byChapterId.set(chapter.id, fallback[index].item);
            }
        });
    }

    for (const chapter of chapters) {
        const item = byChapterId.get(chapter.id);
        if (!item?.href) continue;
        const existing = byHref.get(item.href);
        if (!existing || chapter.startSec < existing.startSec) {
            byHref.set(item.href, chapter);
        }
    }

    return { byChapterId, byHref };
}

/** Index of the chapter containing `positionSec`, or -1 when there are no chapters. */
export function findAudioChapterIndex(
    chapters: readonly AudioChapter[],
    positionSec: number,
): number {
    if (chapters.length === 0) return -1;
    const position = Number.isFinite(positionSec) && positionSec > 0 ? positionSec : 0;
    let active = 0;
    for (let i = 0; i < chapters.length; i++) {
        const start = Number.isFinite(chapters[i].startSec) && chapters[i].startSec > 0
            ? chapters[i].startSec
            : 0;
        if (start <= position) {
            active = i;
        }
    }
    return active;
}
