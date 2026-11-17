// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("@tanstack/react-virtual", () => ({
    useVirtualizer: ({ count }: { count: number }) => ({
        getTotalSize: () => count * 100,
        getVirtualItems: () =>
            Array.from({ length: count }, (_, index) => ({
                index,
                start: index * 100,
                size: 100,
                key: index,
            })),
        measureElement: vi.fn(),
        measure: vi.fn(),
    }),
}));

import { BookCard } from "../src/features/library/components/BookCard";
import { ShelvesPage } from "../src/features/library/Shelves";
import { useLibraryStore, useUIStore } from "../src/core/store";
import type { Book } from "../src/core/types";

// @ts-expect-error React 19 act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const testBook: Book = {
    id: "b1",
    title: "Test Book",
    author: "Test Author",
    filePath: "/test/book.epub",
    format: "epub",
    fileSize: 1024,
    addedAt: new Date(),
    progress: 0,
    readingTime: 0,
    tags: [],
    isFavorite: false,
};

let host: HTMLDivElement;
let root: Root;

describe("Shelves remove book from shelf context menu", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
    });

    afterEach(() => {
        act(() => root.unmount());
        host.remove();
        document.body.innerHTML = "";
    });

    it("renders 'Remove from this Shelf' when onRemoveFromShelf is provided", () => {
        const onRemoveFromShelf = vi.fn();

        act(() => {
            root.render(
                <BookCard
                    book={testBook}
                    viewMode="grid"
                    onOpenBook={vi.fn()}
                    onToggleFavorite={vi.fn()}
                    onDeleteBook={vi.fn()}
                    onShowInfo={vi.fn()}
                    onAddToShelf={vi.fn()}
                    onRemoveFromShelf={onRemoveFromShelf}
                    onRename={vi.fn()}
                    onExport={vi.fn()}
                    onMarkAsRead={vi.fn()}
                    onMarkAsUnread={vi.fn()}
                />
            );
        });

        const card = host.querySelector('div[role="button"]');
        expect(card).not.toBeNull();

        // Right-click to open context menu
        act(() => {
            card?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 50, clientY: 50 }));
        });

        const menuItems = Array.from(document.body.querySelectorAll('[role="menuitem"]'));
        const removeItem = menuItems.find((el) => el.textContent?.includes("Remove from this Shelf"));
        expect(removeItem).toBeDefined();

        // Clicking the item triggers onRemoveFromShelf
        act(() => {
            removeItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(onRemoveFromShelf).toHaveBeenCalledWith("b1");
    });

    it("does not render 'Remove from this Shelf' when onRemoveFromShelf is not provided", () => {
        act(() => {
            root.render(
                <BookCard
                    book={testBook}
                    viewMode="grid"
                    onOpenBook={vi.fn()}
                    onToggleFavorite={vi.fn()}
                    onDeleteBook={vi.fn()}
                    onShowInfo={vi.fn()}
                    onAddToShelf={vi.fn()}
                    onRename={vi.fn()}
                    onExport={vi.fn()}
                    onMarkAsRead={vi.fn()}
                    onMarkAsUnread={vi.fn()}
                />
            );
        });

        const card = host.querySelector('div[role="button"]');
        act(() => {
            card?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 50, clientY: 50 }));
        });

        const menuItems = Array.from(document.body.querySelectorAll('[role="menuitem"]'));
        const removeItem = menuItems.find((el) => el.textContent?.includes("Remove from this Shelf"));
        expect(removeItem).toBeUndefined();
    });

    it("removes book from shelf when chosen in ShelvesPage shelf detail", () => {
        useLibraryStore.setState({
            books: [testBook],
            collections: [
                {
                    id: "s1",
                    name: "Sci-Fi",
                    description: "",
                    bookIds: ["b1"],
                    kind: "general" as const,
                    createdAt: new Date(),
                },
            ],
        });
        useUIStore.setState({ currentRoute: "shelves", searchQuery: "" });

        act(() => {
            root.render(<ShelvesPage />);
        });

        // Click to open the shelf
        const shelfCard = host.querySelector("button.block.w-full");
        act(() => {
            shelfCard?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        // Find the book card inside the shelf
        const card = host.querySelector('div[role="button"]');
        expect(card).not.toBeNull();

        // Right-click on the book card
        act(() => {
            card?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 50, clientY: 50 }));
        });

        const menuItems = Array.from(document.body.querySelectorAll('[role="menuitem"]'));
        const removeItem = menuItems.find((el) => el.textContent?.includes("Remove from this Shelf"));
        expect(removeItem).toBeDefined();

        // Click remove from this shelf
        act(() => {
            removeItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        // Check that the book was removed from the collection
        const updatedCollections = useLibraryStore.getState().collections;
        const targetShelf = updatedCollections.find((c) => c.id === "s1");
        expect(targetShelf?.bookIds).toEqual([]);
    });
});
