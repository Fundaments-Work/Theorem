import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { immersionSource, immersionUsesTts } from "../src/features/reader/lib/immersion-source";

describe("immersion source: which audio plays in immersion mode", () => {
    it("plays an attached audiobook first, even on a book with its own narration", () => {
        expect(immersionSource({ hasAudiobook: true, hasMediaOverlay: true })).toBe("audiobook");
        expect(immersionSource({ hasAudiobook: true, hasMediaOverlay: false })).toBe("audiobook");
    });

    it("plays the book's own narration when no audiobook is attached", () => {
        expect(immersionSource({ hasAudiobook: false, hasMediaOverlay: true })).toBe("book-narration");
    });

    it("falls back to generated speech", () => {
        expect(immersionSource({ hasAudiobook: false, hasMediaOverlay: false })).toBe("tts");
    });

    it("needs the TTS setting for every source except the book's own narration", () => {
        expect(immersionUsesTts("book-narration")).toBe(false);
        expect(immersionUsesTts("tts")).toBe(true);
        // Unchanged behaviour: the audiobook path has always turned TTS on.
        expect(immersionUsesTts("audiobook")).toBe(true);
    });
});

describe("Reader keeps the saved TTS setting for books with their own narration", () => {
    const readerSource = readFileSync(resolve("src/features/reader/Reader.tsx"), "utf-8");

    it("only turns TTS on when the chosen source needs it", () => {
        expect(readerSource).toMatch(/if \(!ttsEnabled && immersionUsesTts\(bookImmersionSource\)\) \{\s*updateTtsSettings\(\{ enabled: true \}\);/);
    });

    it("does not leave immersion over TTS being off while the book's narration plays", () => {
        expect(readerSource).toContain("if (!ttsEnabled && immersionMode && immersionUsesTts(bookImmersionSource))");
    });

    it("looks up the overlay again for each book and gives each book its own bar", () => {
        expect(readerSource).toMatch(/const bookMediaOverlay = useMemo\([\s\S]*?\[currentBookId, isBookReady\]/);
        expect(readerSource).toMatch(/<MediaOverlayBar\s+key=\{currentBook\.id\}/);
    });

    it("shows generated speech controls only when no recorded narration plays", () => {
        expect(readerSource).toContain("immersionMode={immersionMode && !audioTrack && !mediaOverlay}");
    });

    it("keeps a direct Listen action from being cancelled by the TTS-disabled guard", () => {
        expect(readerSource).toMatch(
            /ui\.pendingReaderListen[\s\S]*?if \(!useSettingsStore\.getState\(\)\.settings\.tts\.enabled\) \{\s*useSettingsStore\.getState\(\)\.updateTtsSettings\(\{ enabled: true \}\);\s*\}\s*setImmersionMode\(true\);/,
        );
    });

    it("does not re-run audiobook stop wiring on every progress save", () => {
        expect(readerSource).toMatch(/useEffect\(\(\) => \{\s*if \(immersionMode && \(hasAudioTrack \|\| mediaOverlay\)\)/);
        expect(readerSource).toContain("}, [immersionMode, hasAudioTrack, mediaOverlay]);");
    });

    it("wires audiobook chapter changes and TOC navigation to the text location", () => {
        expect(readerSource).toContain("mapAudiobookChaptersToToc(audioTrackChapters");
        expect(readerSource).toContain("onChapterChange={syncReaderToAudiobookChapter}");
        expect(readerSource).toContain("onNavigate={handleTocNavigate}");
        expect(readerSource).toContain("audiobookTocSync.byHref.get(target)");
    });

    it("remembers audiobook mode per book so reopening resumes there", () => {
        expect(readerSource).toContain("shouldResumeAudiobook(currentBookId)");
        expect(readerSource).toContain("rememberAudiobookResume(currentBookId, true)");
        expect(readerSource).toContain("rememberAudiobookResume(currentBookId, false)");
        expect(readerSource).toContain("onClose={leaveImmersionMode}");
    });
});
