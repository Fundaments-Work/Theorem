// @vitest-environment jsdom
/** Suspect 9, desktop/mobile: cloud_sync.rs merges pulled `book:*` entries into SQLite without this
 *  device's deletion records, so the row of a deleted book can be back. What does the next launch show? */
import { expect, it, vi } from "vitest";

const now = new Date().toISOString();
const row = (id: string) => JSON.stringify({ id, title: id, author: "a", format: "epub", filePath: "", fileSize: 1, addedAt: now, progress: 0.5, tags: [], isFavorite: false, readingTime: 0, syncedWithoutFile: true });
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/api/core", () => ({
    convertFileSrc: (p: string) => p,
    invoke: async (cmd: string, args: Record<string, unknown>) => {
        if (cmd === "sqlite_get_kv" && args.key === "zustand:theorem-library") {
            return JSON.stringify({ version: 99, state: { books: [], annotations: [], collections: [], recentBooksCache: [],
                deletionTombstones: [{ entityType: "book", entityId: "deleted", deletedAt: now }] } });
        }
        if (cmd === "sqlite_load_all_books") return [row("deleted"), row("kept")];
        if (cmd.includes("load") || cmd.includes("list") || cmd.includes("get_")) return cmd === "sqlite_get_kv" ? null : [];
        return null;
    },
}));
vi.mock("../src/core/lib/env", async (o) => ({ ...(await o<typeof import("../src/core/lib/env")>()), isTauri: () => true }));

it("a launch does not show a book this device has a deletion record for", async () => {
    const { useLibraryStore } = await import("../src/core/store/libraryStore");
    await vi.waitFor(() => expect(useLibraryStore.getState().books.some((b) => b.id === "kept")).toBe(true));
    expect(useLibraryStore.getState().deletionTombstones.map((t) => t.entityId)).toEqual(["deleted"]);
    expect(useLibraryStore.getState().books.map((b) => b.id)).toEqual(["kept"]);
});
