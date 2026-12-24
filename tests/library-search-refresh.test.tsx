// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Book } from "../src/core/types";

const mocks = vi.hoisted(() => ({
    isTauri: true,
    queryWindow: vi.fn(),
    twoTier: vi.fn(),
}));

vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => mocks.isTauri,
    isTauriDesktop: () => mocks.isTauri,
    isTauriMobile: () => false,
    isMobile: () => false,
}));

vi.mock("../src/core/lib/sqlite-storage", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/sqlite-storage")>()),
    sqliteQueryBooksWindow: (...args: unknown[]) => mocks.queryWindow(...args),
    twoTierSearchBooks: (...args: unknown[]) => mocks.twoTier(...args),
}));

vi.mock("../src/core/lib/useSmartShelves", () => ({
    useSmartShelves: (_books: unknown[], collections: unknown[]) => ({
        collections,
        ready: true,
        error: undefined,
    }),
}));

vi.mock("@tanstack/react-virtual", () => ({
    useVirtualizer: ({ count }: { count: number }) => ({
        getTotalSize: () => count * 100,
        getVirtualItems: () => Array.from({ length: count }, (_, index) => ({
            index,
            key: index,
            start: index * 100,
            size: 100,
        })),
        measure: vi.fn(),
        scrollToOffset: vi.fn(),
    }),
}));

import { LibraryPage } from "../src/features/library/Library";
import { useLibraryStore, useSettingsStore, useUIStore } from "../src/core/store";
import { notifyLibrarySearchIndexUpdated } from "../src/core/lib/sqlite-storage";

function makeBook(id: string, title: string): Book {
    return {
        id,
        title,
        author: "Author",
        filePath: `/books/${id}.epub`,
        format: "epub",
        fileSize: 1024,
        addedAt: new Date("2026-01-01T00:00:00Z"),
        progress: 0,
        isFavorite: false,
        tags: [],
        readingTime: 0,
    };
}

const settle = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 320));
});

describe("library search refresh after import/index update", () => {
    let container: HTMLDivElement;
    let root: Root | null = null;

    beforeEach(() => {
        (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
        mocks.isTauri = true;
        mocks.queryWindow.mockReset();
        mocks.twoTier.mockReset();
        container = document.createElement("div");
        document.body.appendChild(container);
        useUIStore.setState({
            currentRoute: "library",
            searchQuery: "",
            selectedBooks: [],
        });
        useSettingsStore.setState((s) => ({
            settings: {
                ...s.settings,
                librarySortBy: "title",
                librarySortOrder: "asc",
                libraryViewMode: "list",
            },
        }));
        useLibraryStore.setState({
            books: [makeBook("b0", "Other Book")],
            collections: [],
            annotations: [],
            recentBooksCache: [],
            deletionTombstones: [],
            coversHydrated: true,
        });
    });

    afterEach(() => {
        if (root) {
            act(() => root!.unmount());
            root = null;
        }
        container.remove();
    });

    it("re-runs an active query when a newly imported book is indexed", async () => {
        let indexedIds: string[] = [];
        mocks.twoTier.mockImplementation(async () => indexedIds.map((id) => ({
            bookId: id,
            title: "The Idiot",
            author: "Fyodor Dostoyevsky",
            score: 1,
            titleIndices: [],
            authorIndices: [],
        })));

        root = createRoot(container);
        useUIStore.setState({ searchQuery: "the idiot" });
        await act(async () => {
            root!.render(<LibraryPage />);
        });
        await settle();
        expect(container.textContent).not.toContain("The Idiot");
        expect(mocks.twoTier).toHaveBeenCalledWith("the idiot", 200);

        const callsBefore = mocks.twoTier.mock.calls.length;
        act(() => {
            useLibraryStore.setState((state) => ({
                books: [...state.books, makeBook("b1", "The Idiot")],
            }));
            indexedIds = ["b1"];
            notifyLibrarySearchIndexUpdated();
        });
        await settle();

        expect(mocks.twoTier.mock.calls.length).toBeGreaterThan(callsBefore);
        expect(container.textContent).toContain("The Idiot");
    });
});
