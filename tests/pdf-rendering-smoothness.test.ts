import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { freeCanvas } from "../src/features/reader/engines/pdf/pdf-helpers";

const engine = readFileSync(
    resolve("src/features/reader/engines/pdfjs-engine.tsx"),
    "utf-8",
);
const pageCanvas = readFileSync(
    resolve("src/features/reader/engines/pdf/PdfPageCanvas.tsx"),
    "utf-8",
);
const runtime = readFileSync(
    resolve("src/core/lib/pdfjs-runtime.ts"),
    "utf-8",
);

describe("PDF rendering smoothness & memory invariants", () => {
    it("persists and reuses the PDFWorker singleton", () => {
        expect(runtime).toContain("export function getSharedPdfJsWorker(");
        expect(runtime).toContain("sharedWorker = new module.PDFWorker();");
        expect(engine).toContain("const sharedWorker = getSharedPdfJsWorker(pdfjsLib);");
        expect(engine).toMatch(/commonPdfOptions\s*=\s*\{[\s\S]*?\.\.\.\(sharedWorker \? \{ worker: sharedWorker \} : \{\}\)/);
    });

    it("preserves text layers during zoom by scaling via CSS total-scale-factor without teardown", () => {
        // layerKey must NOT include scale so zooming does not invalidate and destroy text layer DOM
        expect(pageCanvas).toContain("const layerKey = `${page.pageNumber}:${rotation}`;");
        expect(pageCanvas).not.toContain("const layerKey = `${page.pageNumber}:${scale.toFixed(4)}:${rotation}`;");
        // useEffect must depend on [page, rotation, textLayerActive], not scale
        expect(pageCanvas).toMatch(/useEffect\(\(\) => \{[\s\S]*?buildTextLayer\(\);[\s\S]*?\}, \[page, rotation, textLayerActive\]\);/);
    });

    it("analytically computes page layout for continuous documents to prevent layout thrashing", () => {
        expect(engine).toContain("const rebuildPageLayout = useCallback(");
        // Does not query and read offsetTop on hundreds of nodes when page count is high
        expect(engine).toMatch(/if \(pageNodes\.length > 0 && pageNodes\.length <= 8\)/);
        expect(engine).toContain("const defaultH = Math.max(1, getCssDimension(defHeightPt * PDF_TO_CSS_UNITS * currentScale, isDesktopWebKit)) + 2;");
        expect(engine).toContain("currentY += defaultH + gap;");
    });

    it("freeCanvas zeroes width and height immediately to reclaim GPU texture memory", () => {
        const mockCanvas = { width: 1920, height: 1080 } as HTMLCanvasElement;
        freeCanvas(mockCanvas);
        expect(mockCanvas.width).toBe(0);
        expect(mockCanvas.height).toBe(0);

        // Handles null/undefined safely
        expect(() => freeCanvas(null)).not.toThrow();
        expect(() => freeCanvas(undefined)).not.toThrow();
    });
});
