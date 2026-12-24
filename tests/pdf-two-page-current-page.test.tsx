// @vitest-environment jsdom
/** Current page while scrolling a PDF in two-page mode. jsdom has no layout, so the
 *  geometry the browser gives `.pdf-spread-row` (rows [1,2],[3,4],...) is supplied here. */
import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pdf = vi.hoisted(() => ({ numPages: 20 }));
vi.mock("../src/features/reader/engines/pdf/PdfPageCanvas", () => ({ PageCanvas: () => null }));
vi.mock("../src/core/lib/pdfjs-runtime", () => ({
    configurePdfJsWorker: () => {}, getSharedPdfJsWorker: () => null, PDFJS_ASSET_OPTIONS: {},
}));
vi.mock("pdfjs-dist", () => {
    const page = (n: number) => ({
        pageNumber: n, rotate: 0, cleanup: () => true,
        getViewport: ({ scale }: { scale: number }) => ({ width: 816 * scale, height: 1056 * scale, scale }),
        getTextContent: async () => ({ items: [] }), getAnnotations: async () => [],
    });
    return {
        GlobalWorkerOptions: {}, PDFDataRangeTransport: class {}, PixelsPerInch: { PDF_TO_CSS_UNITS: 96 / 72 },
        getDocument: () => ({
            destroy: async () => {},
            promise: Promise.resolve({
                get numPages() { return pdf.numPages; }, getPage: async (n: number) => page(n), cleanup: () => {}, destroy: () => {},
                getMetadata: async () => ({ info: {} }), getOutline: async () => null, getPageLabels: async () => null, getAttachments: async () => null,
            }),
        }),
    };
});

import { PDFJsEngine, type PDFJsEngineRef } from "../src/features/reader/engines/pdfjs-engine";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const VIEW = 1000, GAP = 16, TOP = 24; // as measured in a browser at the sm breakpoint
let scale = 1;
const pageH = () => Math.round(792 * (96 / 72) * scale) + 2;
const pageW = () => Math.round(612 * (96 / 72) * scale) + 2;
const num = (el: HTMLElement) => Number(el.dataset.pageNumber);
const rowTop = (row: number) => TOP + row * (pageH() + GAP);

let saved: Record<string, PropertyDescriptor | undefined>;
function stub(name: string, get: (this: HTMLElement) => number) {
    saved[name] = Object.getOwnPropertyDescriptor(HTMLElement.prototype, name);
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get });
}
let host: HTMLDivElement; let root: Root;
const ref = createRef<PDFJsEngineRef>();
const settle = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

beforeEach(() => {
    saved = {}; scale = 1;
    stub("offsetTop", function () { return num(this) ? rowTop(Math.floor((num(this) - 1) / 2)) : 0; });
    stub("offsetHeight", function () { return num(this) ? pageH() : 0; });
    stub("offsetWidth", function () { return num(this) ? pageW() : 0; });
    stub("offsetLeft", function () { return num(this) ? (num(this) % 2 ? 0 : pageW() + 16) : 0; });
    stub("clientWidth", () => 2000);
    stub("clientHeight", () => VIEW);
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => {
    act(() => root.unmount()); host.remove();
    for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(HTMLElement.prototype, k, d); else delete (HTMLElement.prototype as never)[k];
    }
});

async function open(pages: number) {
    pdf.numPages = pages;
    act(() => root.render(<PDFJsEngine ref={ref} pdfPath="" pdfData={new Uint8Array([1])} initialPage={1} initialZoom={1}
        initialZoomMode={"custom" as never} presentationMode="two-page" onPageChange={(_p, _t, s) => { scale = s; }} />));
    await settle(1200);
    expect(document.querySelectorAll(".pdf-page-wrapper")).toHaveLength(pages);
}
async function scrollToRow(row: number) {
    const container = document.querySelector<HTMLElement>(".pdf-zoom-container")!.parentElement!;
    container.scrollTop = rowTop(row) - 8;
    container.dispatchEvent(new Event("scroll"));
    await settle(60);
    return container;
}

describe("two-page mode", () => {
    it("20 pages: scrolling to each spread reports a page of that spread", async () => {
        await open(20);
        const got: Record<number, number> = {};
        for (const row of [1, 2, 3, 4, 5, 6, 7, 8]) { await scrollToRow(row); got[row] = ref.current!.getCurrentPage(); }
        const wrong = Object.entries(got).filter(([row, p]) => Math.floor((p - 1) / 2) !== Number(row))
            .map(([row, p]) => `spread [${Number(row) * 2 + 1},${Number(row) * 2 + 2}] reported page ${p}`);
        expect(wrong).toEqual([]);
    }, 30000);

    it("20 pages: Next from any scrolled-to spread moves to the following spread", async () => {
        await open(20);
        const wrong: string[] = [];
        for (const row of [1, 2, 3, 4, 5, 6, 7]) {
            const container = await scrollToRow(row);
            act(() => ref.current!.nextPage());
            await settle(450);
            if (container.scrollTop !== rowTop(row + 1) - 8) wrong.push(`Next on spread [${row * 2 + 1},${row * 2 + 2}] stayed at page ${ref.current!.getCurrentPage()}`);
        }
        expect(wrong).toEqual([]);
    }, 30000);

    it("8 pages (measured layout): each spread reports a page of that spread", async () => {
        await open(8);
        for (const row of [1, 2, 3]) {
            await scrollToRow(row);
            expect(Math.floor((ref.current!.getCurrentPage() - 1) / 2)).toBe(row);
        }
    }, 30000);
});
