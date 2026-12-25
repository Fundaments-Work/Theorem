// @vitest-environment jsdom
/** Undo after a bulk Mark Read or Mark Unread, through the real Library and Shelves pages. */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/core/types";

const h = vi.hoisted(() => ({ undo: null as null | (() => void) }));
vi.mock("sonner", () => ({
    toast: Object.assign(vi.fn(), {
        success: (_m: string, o?: { action?: { onClick: () => void } }) => { h.undo = o?.action?.onClick ?? null; },
        info: vi.fn(), error: vi.fn(),
    }),
    Toaster: () => null,
}));

import { LibraryPage } from "../src/features/library/Library";
import { ShelvesPage } from "../src/features/library/Shelves";
import { SELECT_ALL_EVENT } from "../src/core/lib/keyboard-shortcuts";
import { useLibraryStore, useUIStore } from "../src/core/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const book = (id: string, extra: Partial<Book>): Book => ({ id, title: id, author: "A", filePath: id, format: "epub",
    fileSize: 1, addedAt: new Date(), progress: 0, readingTime: 0, tags: [], isFavorite: false, ...extra });
const finishedAt = new Date("2025-03-01T00:00:00Z");
const finished = { progress: 1, completedAt: finishedAt, manualCompletionState: "read", progressBeforeFinish: 0.8 } as const;
const reading = { progress: 0.4, completedAt: undefined, manualCompletionState: undefined, progressBeforeFinish: undefined };
const markedUnread = { progress: 0.2, completedAt: undefined, manualCompletionState: "unread", progressBeforeFinish: undefined } as const;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
    h.undo = null;
    useUIStore.getState().clearSelection();
    useLibraryStore.setState({
        books: [book("finished", finished), book("reading", reading), book("unread", markedUnread)],
        collections: [{ id: "s1", name: "Shelf", description: "", bookIds: ["finished", "reading", "unread"], kind: "general" as const, createdAt: new Date() }],
    });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function openAndSelectAll(page: "library" | "shelves") {
    useUIStore.setState({ currentRoute: page, searchQuery: "" });
    act(() => root.render(page === "library" ? <LibraryPage /> : <ShelvesPage />));
    if (page === "shelves") {
        act(() => { host.querySelector("button.block.w-full")?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    }
    act(() => { window.dispatchEvent(new Event(SELECT_ALL_EVENT)); });
}

function click(label: RegExp) {
    const button = [...document.querySelectorAll("button")].find((b) => label.test(b.textContent ?? ""));
    act(() => button!.click());
}

const state = (id: string) => {
    const b = useLibraryStore.getState().getBook(id)!;
    return {
        progress: b.progress, completedAt: b.completedAt,
        manualCompletionState: b.manualCompletionState, progressBeforeFinish: b.progressBeforeFinish,
    };
};

describe.each(["library", "shelves"] as const)("bulk read and unread in %s", (page) => {
    it("Undo of Mark Read returns every book to its earlier state", () => {
        openAndSelectAll(page);
        click(/Mark Read/);
        expect(state("reading").progress).toBe(1);

        act(() => h.undo!());

        expect(state("finished")).toEqual(finished);
        expect(state("reading")).toEqual(reading);
        expect(state("unread")).toEqual(markedUnread);
    });

    it("Undo of Mark Unread returns every book to its earlier state", () => {
        const olderFinish = { ...finished, completedAt: new Date("2024-01-01T00:00:00Z"), progressBeforeFinish: undefined };
        useLibraryStore.setState({ books: [book("finished", finished), book("reading", olderFinish)] });
        openAndSelectAll(page);
        click(/Mark Unread/);
        expect(state("finished").completedAt).toBeUndefined();

        act(() => h.undo!());

        expect(state("finished")).toEqual(finished);
        expect(state("reading")).toEqual(olderFinish);
    });
});

describe("restoreBooksCompletion", () => {
    it("stamps the restored book as newer than the mark, so the undo syncs", () => {
        const before = useLibraryStore.getState().markBooksCompleted(["reading"]);
        const marked = useLibraryStore.getState().getBook("reading")!.metadataUpdatedAt!;
        useLibraryStore.getState().restoreBooksCompletion(before);
        expect(useLibraryStore.getState().getBook("reading")!.metadataUpdatedAt! > marked).toBe(true);
    });

    it("does not bring back a book deleted after the mark", () => {
        const before = useLibraryStore.getState().markBooksCompleted(["reading"]);
        useLibraryStore.setState((s) => ({ books: s.books.filter((b) => b.id !== "reading") }));
        useLibraryStore.getState().restoreBooksCompletion(before);
        expect(useLibraryStore.getState().getBook("reading")).toBeUndefined();
    });
});
