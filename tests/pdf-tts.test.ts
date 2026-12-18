import { describe, expect, it } from "vitest";
import {
    extractPdfPageLines,
    extractPdfPageTextForTts,
    isLikelyScannedPdfPage,
    stripPdfRunningHeadersAndFooters,
} from "../src/features/reader/audio/pdf-tts";

describe("pdf-tts", () => {
    it("groups PDF text items into lines by Y coordinate and hasEOL", () => {
        const lines = extractPdfPageLines([
            { str: "THEOREM JOURNAL", transform: [1, 0, 0, 1, 72, 740], hasEOL: true },
            { str: "Signal theory explains how", transform: [1, 0, 0, 1, 72, 680] },
            { str: "noisy", transform: [1, 0, 0, 1, 220, 680], hasEOL: true },
            { str: "channels preserve infor-", transform: [1, 0, 0, 1, 72, 662], hasEOL: true },
            { str: "mation over time.", transform: [1, 0, 0, 1, 72, 644] },
        ]);

        expect(lines).toEqual([
            "THEOREM JOURNAL",
            "Signal theory explains how noisy",
            "channels preserve infor-",
            "mation over time.",
        ]);
    });

    it("strips repeated running headers/footers and page numbers while keeping body text", () => {
        const page11 = [
            "4 · SIGNAL THEORY",
            "Theorem Journal",
            "First sentence of the main body.",
            "Second sentence continues cleanly.",
            "Page 11 of 40",
        ];
        const page12 = [
            "5 · SIGNAL THEORY",
            "Theorem Journal",
            "Next page starts with fresh content.",
            "And keeps another body line.",
            "12",
        ];

        const filtered = stripPdfRunningHeadersAndFooters(page11, [page12]);
        expect(filtered).toEqual([
            "First sentence of the main body.",
            "Second sentence continues cleanly.",
        ]);
    });

    it("preserves numbers inside real body lines when stripping edge markers", () => {
        const page = [
            "14",
            "There were 1984 observations in the sample.",
            "No repeated neighbor header here.",
        ];
        const filtered = stripPdfRunningHeadersAndFooters(page, []);
        expect(filtered).toEqual([
            "There were 1984 observations in the sample.",
            "No repeated neighbor header here.",
        ]);
    });

    it("identifies scanned pages with empty text layers", () => {
        expect(isLikelyScannedPdfPage([])).toBe(true);
        expect(isLikelyScannedPdfPage(["   ", "\n"])).toBe(true);
        expect(extractPdfPageTextForTts([], [])).toEqual({
            text: "",
            isScanned: true,
        });
    });

    it("formats extracted body text cleanly for narration", () => {
        const result = extractPdfPageTextForTts(
            ["Chapter 1", "Hello world.", "More text here.", "iv"],
            [["Chapter 2", "Other text.", "v"]],
        );
        expect(result).toEqual({
            text: "Hello world. More text here.",
            isScanned: false,
        });
    });
});
