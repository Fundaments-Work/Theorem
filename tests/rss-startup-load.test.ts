import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/lib/env", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/core/lib/env")>()),
    isTauri: () => true,
}));
vi.mock("../src/core/lib/sync-orchestrator", () => ({ scheduleMutationSync: () => {} }));

const { db, order } = vi.hoisted(() => ({
    db: { feeds: [] as Array<{ id: string }>, articles: [] as Array<{ id: string }>, kv: {} as Record<string, string> },
    order: [] as string[],
}));
vi.mock("@tauri-apps/api/core", () => ({
    invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
        order.push(cmd);
        if (cmd === "sqlite_get_kv") return db.kv[args.key as string] ?? null;
        if (cmd === "sqlite_get_rss_feeds") return db.feeds;
        if (cmd === "sqlite_get_rss_articles") return db.articles;
        if (cmd === "sqlite_save_rss_feed") db.feeds.push(args.feed as { id: string });
        if (cmd === "sqlite_cleanup_old_rss_articles") {
            await new Promise((r) => setTimeout(r, 5));
            db.articles = db.articles.filter((a) => a.id !== "expired");
            order.push("cleaned");
        }
        return null;
    }),
    convertFileSrc: (p: string) => p,
}));

const feed = (id: string) => ({ id, title: id, url: `https://${id}.example/rss`, addedAt: 1, unreadCount: 0 });
const article = (id: string) => ({
    id, feedId: "stored", title: id, url: `https://e.x/${id}`, content: "", fetchedAt: 1,
    isRead: false, isFavorite: false, isSaved: false,
});

/** Issue #267: deleted and cleaned up items came back at every start. */
describe("loading feeds at startup", () => {
    beforeEach(() => {
        vi.resetModules();
        order.length = 0;
    });

    it("takes SQLite's word over the persisted copy", async () => {
        db.feeds = [feed("stored"), feed("removed")];
        db.articles = [article("kept"), article("expired")];
        db.kv = {
            "zustand:theorem-rss": JSON.stringify({
                state: { feeds: [feed("stored"), feed("synced-only")], articles: [article("kept"), article("deleted-elsewhere")] },
                version: 1,
            }),
            "zustand:theorem-library": JSON.stringify({
                state: {
                    books: [], annotations: [], collections: [], recentBooksCache: [],
                    deletionTombstones: [{ entityId: "removed", entityType: "feed", deletedAt: new Date().toISOString() }],
                },
                version: 11,
            }),
        };
        const { useRssStore, useSettingsStore } = await import("../src/core/store");
        expect(useSettingsStore.getState().settings.rssRetentionDays).toBeGreaterThan(0);
        await vi.waitFor(() => expect(db.feeds.map((f) => f.id)).toContain("synced-only"));
        const { nativeLoadsSettled } = await import("../src/core/lib/native-hydration");
        await nativeLoadsSettled();

        expect(order.indexOf("cleaned")).toBeLessThan(order.indexOf("sqlite_get_rss_articles"));
        expect(useRssStore.getState().articles.map((a) => a.id)).toEqual(["kept"]);
        expect(useRssStore.getState().feeds.map((f) => f.id)).toEqual(["stored", "synced-only"]);
    });
});
