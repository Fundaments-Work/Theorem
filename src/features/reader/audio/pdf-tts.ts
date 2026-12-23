export interface PdfTextLayerItemLike {
    str?: string;
    hasEOL?: boolean;
    transform?: number[];
}

export interface PdfPageTtsResult {
    text: string;
    isScanned: boolean;
}

const STANDALONE_PAGE_NUMBER_RE = /^(?:[-–—]\s*)?(?:page\s+)?\d{1,5}(?:\s*(?:of|\/)\s*\d{1,5})?(?:\s*[-–—])?$/i;
const ROMAN_NUMERAL_PAGE_RE = /^[ivxlcdm]{1,7}$/i;

function normalizeEdgeKey(line: string): string {
    return line.replace(/\d+/g, "#").replace(/\s+/g, " ").trim().toLowerCase();
}

function isEdgePageMarker(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed) return false;
    return STANDALONE_PAGE_NUMBER_RE.test(trimmed) || ROMAN_NUMERAL_PAGE_RE.test(trimmed);
}

function getEdgeLines(lines: string[]): string[] {
    if (lines.length === 0) return [];
    const top = lines.slice(0, 2);
    const bottom = lines.slice(Math.max(2, lines.length - 2));
    return [...top, ...bottom];
}

/**
 * Group PDF.js TextContent items into trimmed visual lines using Y-coordinates
 * and explicit `hasEOL` markers.
 */
export function extractPdfPageLines(items: readonly PdfTextLayerItemLike[]): string[] {
    const lines: string[] = [];
    let currentLine = "";
    let lastY: number | null = null;

    const flush = () => {
        const cleaned = currentLine.replace(/\s+/g, " ").trim();
        if (cleaned) lines.push(cleaned);
        currentLine = "";
    };

    for (const item of items) {
        const raw = item.str ?? "";
        const y = Array.isArray(item.transform) && item.transform.length >= 6
            ? item.transform[5]
            : null;

        if (y !== null && lastY !== null && Math.abs(y - lastY) > 2.5) {
            flush();
        }

        if (raw) {
            if (!currentLine) {
                currentLine = raw;
            } else if (
                currentLine.endsWith("-")
                && /^[a-z]/.test(raw)
                && !currentLine.endsWith(" -")
            ) {
                currentLine = currentLine.slice(0, -1) + raw;
            } else if (/\s$/.test(currentLine) || /^\s|^[,.;:!?)}\]]/.test(raw)) {
                currentLine += raw;
            } else {
                currentLine += ` ${raw}`;
            }
        }

        if (y !== null) {
            lastY = y;
        }
        if (item.hasEOL) {
            flush();
            lastY = null;
        }
    }

    flush();
    return lines;
}

/**
 * Strip repeated running headers/footers detected at the top/bottom 2 lines
 * across adjacent pages, as well as standalone page numbers.
 */
export function stripPdfRunningHeadersAndFooters(
    pageLines: readonly string[],
    neighborPagesLines: readonly (readonly string[])[] = [],
): string[] {
    const trimmed = pageLines.map((l) => l.trim()).filter(Boolean);
    if (trimmed.length === 0) return [];

    const neighborEdgeCounts = new Map<string, number>();
    for (const neighbor of neighborPagesLines) {
        const cleanedNeighbor = neighbor.map((l) => l.trim()).filter(Boolean);
        const seenOnPage = new Set<string>();
        for (const edge of getEdgeLines(cleanedNeighbor)) {
            const key = normalizeEdgeKey(edge);
            if (key && key.length <= 120 && !seenOnPage.has(key)) {
                seenOnPage.add(key);
                neighborEdgeCounts.set(key, (neighborEdgeCounts.get(key) ?? 0) + 1);
            }
        }
    }

    const edgeIndices = new Set<number>();
    for (let i = 0; i < Math.min(2, trimmed.length); i++) edgeIndices.add(i);
    for (let i = Math.max(0, trimmed.length - 2); i < trimmed.length; i++) edgeIndices.add(i);

    return trimmed.filter((line, idx) => {
        if (!edgeIndices.has(idx)) return true;
        if (isEdgePageMarker(line)) return false;
        const key = normalizeEdgeKey(line);
        if ((neighborEdgeCounts.get(key) ?? 0) >= 1 && line.length <= 120) {
            return false;
        }
        return true;
    });
}

export function isLikelyScannedPdfPage(lines: readonly string[]): boolean {
    return lines.join(" ").trim().length === 0;
}

/**
 * Build clean narration text for one or more visible PDF pages after filtering
 * running headers/footers, returning `isScanned: true` when no text layer exists.
 */
export function extractPdfPageTextForTts(
    pageLines: readonly string[],
    neighborPagesLines: readonly (readonly string[])[] = [],
): PdfPageTtsResult {
    const rawTrimmed = pageLines.map((l) => l.trim()).filter(Boolean);
    if (isLikelyScannedPdfPage(rawTrimmed)) {
        return { text: "", isScanned: true };
    }
    const bodyLines = stripPdfRunningHeadersAndFooters(rawTrimmed, neighborPagesLines);
    const text = bodyLines.join(" ").replace(/\s+/g, " ").trim();
    return {
        text,
        isScanned: text.length === 0,
    };
}
