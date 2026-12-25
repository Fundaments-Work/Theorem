// @vitest-environment jsdom
/** Saving a PDF page turned just before the reader closes. Real ReaderPage, stubbed PDF view. */
import React, { act, forwardRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/core/types";

const h = vi.hoisted(() => ({ props: null as null | Record<string, (...a: unknown[]) => void> }));
vi.mock("../src/features/reader/components/PDFReader", () => ({
    default: forwardRef((props: never, _ref) => { h.props = props; return null; }),
}));
vi.mock("../src/core/lib/storage", async (o) => ({
    ...(await o<typeof import("../src/core/lib/storage")>()),
    getBookData: async () => new Uint8Array([1, 2, 3]).buffer,
}));

import { ReaderPage } from "../src/features/reader/Reader";
import { useLibraryStore, useUIStore } from "../src/core/store";
import { flushAllPersistence } from "../src/core/lib/persist-storage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const page = (id = "p1") => useLibraryStore.getState().getBook(id)?.pdfViewState?.page;
const pdf = (id: string): Book => ({ id, title: id, author: "a", format: "pdf", filePath: `browser://${id}`, fileSize: 1,
    addedAt: new Date(), progress: 0, tags: [], isFavorite: false, readingTime: 0 });

async function finishLoading(currentPage: number, totalPages: number) {
    for (let i = 0; i < 100 && !h.props; i++) await wait(50);
    expect(h.props).not.toBeNull();
    act(() => h.props!.onLoad({ title: "P", totalPages, filename: "p", hasOutline: false, toc: [] }));
    act(() => h.props!.onPageChange(currentPage, totalPages, 1));
}

describe("PDF position", () => {
    beforeEach(async () => {
        h.props = null;
        useLibraryStore.setState({ books: [pdf("p1"), pdf("p2")] });
        useUIStore.setState({ currentRoute: "reader", currentBookId: "p1" });
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
        act(() => root.render(<ReaderPage />));
        await finishLoading(4, 10);
        await wait(1100);
        expect(page()).toBe(4);
        act(() => h.props!.onPageChange(7, 10, 1));
    });
    afterEach(() => { act(() => root.unmount()); host.remove(); });

    it("saves the last page turn when the reader closes right away", () => {
        act(() => root.unmount());
        root = createRoot(host);
        expect(page()).toBe(7);
    });

    it("saves the last page turn in the flush that runs on hide and quit", async () => {
        await act(async () => { await flushAllPersistence(); });
        expect(page()).toBe(7);
    });

    it("saves the last page turn when another book opens, without giving that book the page", async () => {
        h.props = null;
        act(() => { useUIStore.setState({ currentBookId: "p2" }); });
        expect(page("p1")).toBe(7);
        await finishLoading(2, 5);
        act(() => root.unmount());
        root = createRoot(host);
        expect(page("p1")).toBe(7);
        expect(page("p2")).toBe(2);
    });

    it("does not give a book that never loaded the previous book's page", () => {
        act(() => { useUIStore.setState({ currentBookId: "p2" }); });
        act(() => root.unmount());
        root = createRoot(host);
        expect(page("p2")).toBeUndefined();
    });
});
