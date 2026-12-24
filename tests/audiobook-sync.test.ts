import { describe, expect, it } from "vitest";
import {
    findAudioChapterIndex,
    mapAudiobookChaptersToToc,
} from "../src/features/reader/lib/audiobook-sync";
import type { AudioChapter, TocItem } from "../src/core/types";

const chapter = (id: string, title: string, startSec: number, endSec = startSec + 100): AudioChapter => ({
    id,
    title,
    startSec,
    endSec,
});

const toc = (...items: TocItem[]): TocItem[] => items;

describe("audiobook chapter to text location sync", () => {
    it("matches chapter titles across numbering, zero padding and Roman numerals", () => {
        const chapters = [
            chapter("c1", "Chapter 01: Loomings", 0),
            chapter("c2", "Chapter IV: The Counterpane", 300),
        ];
        const items = toc(
            { label: "1. Loomings", href: "text/ch1.xhtml" },
            { label: "Part 4 - The Counterpane", href: "text/ch4.xhtml" },
        );

        const mapping = mapAudiobookChaptersToToc(chapters, items);
        expect(mapping.byChapterId.get("c1")?.href).toBe("text/ch1.xhtml");
        expect(mapping.byChapterId.get("c2")?.href).toBe("text/ch4.xhtml");
        expect(mapping.byHref.get("text/ch1.xhtml")?.id).toBe("c1");
        expect(mapping.byHref.get("text/ch4.xhtml")?.id).toBe("c2");
    });

    it("falls back to reading order when both lists have the same length and titles differ", () => {
        const chapters = [chapter("a", "Opening", 0), chapter("b", "Closing", 250)];
        const items = toc(
            { label: "Part One", href: "part1.xhtml", subitems: [
                { label: "Alpha", href: "alpha.xhtml" },
                { label: "Beta", href: "beta.xhtml" },
            ] },
        );

        const mapping = mapAudiobookChaptersToToc(chapters, items);
        // Leaves are used for ordering when the parent has children.
        expect(mapping.byChapterId.get("a")?.href).toBe("alpha.xhtml");
        expect(mapping.byChapterId.get("b")?.href).toBe("beta.xhtml");
    });

    it("does not guess a text location when counts differ and no title matches", () => {
        const chapters = [chapter("a", "Opening", 0)];
        const items = toc(
            { label: "Alpha", href: "alpha.xhtml" },
            { label: "Beta", href: "beta.xhtml" },
        );
        expect(mapAudiobookChaptersToToc(chapters, items).byChapterId.size).toBe(0);
    });

    it("finds the active chapter by start time, including beyond the last marker", () => {
        const chapters = [chapter("c1", "One", 0), chapter("c2", "Two", 100), chapter("c3", "Three", 250)];
        expect(findAudioChapterIndex(chapters, 0)).toBe(0);
        expect(findAudioChapterIndex(chapters, 99.9)).toBe(0);
        expect(findAudioChapterIndex(chapters, 100)).toBe(1);
        expect(findAudioChapterIndex(chapters, 260)).toBe(2);
        expect(findAudioChapterIndex(chapters, 9999)).toBe(2);
        expect(findAudioChapterIndex(chapters, Number.NaN)).toBe(0);
        expect(findAudioChapterIndex([], 10)).toBe(-1);
    });
});
