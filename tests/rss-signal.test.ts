import { beforeEach, describe, expect, it } from "vitest";
import type { RssArticle } from "../src/core/types";
import {
    evaluateRssIntelligence,
    recordRssSignalFeedback,
} from "../src/core/lib/rss-intelligence";

function makeArticle(overrides: Partial<RssArticle> & { id: string; feedId: string; title: string }): RssArticle {
    return {
        url: `https://example.com/${overrides.id}`,
        content: "",
        fetchedAt: new Date("2026-12-18T10:00:00Z"),
        isRead: false,
        isFavorite: false,
        isSaved: false,
        ...overrides,
    };
}

describe("rss-intelligence (#204)", () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it("clusters near-duplicate cross-feed stories and keeps distinct topics separate", async () => {
        const hn = makeArticle({
            id: "hn-1",
            feedId: "feed-hn",
            title: "Rust 1.95 stabilizes parallel frontend compilation across Linux targets",
            summary: "The Rust compiler team announced faster parallel compilation pipelines in 1.95.",
        });
        const ars = makeArticle({
            id: "ars-1",
            feedId: "feed-ars",
            title: "Rust 1.95 stabilizes parallel frontend compilation across Linux targets!",
            summary: "The Rust compiler team announced faster parallel compilation pipelines in 1.95.",
        });
        const db = makeArticle({
            id: "db-1",
            feedId: "feed-lwn",
            title: "Deep dive into PostgreSQL vacuum freeze wraparound internals",
            summary: "Understanding transaction ID horizons in multi-terabyte databases.",
        });

        const evalRes = await evaluateRssIntelligence([hn, ars, db]);
        expect(evalRes.clusters).toHaveLength(1);
        expect(evalRes.clusters[0].duplicateIds).toHaveLength(1);
        const primary = evalRes.clusters[0].primaryId;
        const dup = evalRes.clusters[0].duplicateIds[0];
        expect([hn.id, ars.id]).toContain(primary);
        expect([hn.id, ars.id]).toContain(dup);
    });

    it("updates on-device Passive-Aggressive weights and flags high-signal items", async () => {
        const wanted = makeArticle({
            id: "sys-1",
            feedId: "feed-systems",
            title: "Zero-copy WebAssembly component sandboxing in Rust",
            author: "Alice",
            summary: "Evaluating memory-mapped WASM plugins for sub-millisecond cold starts.",
        });
        const unwanted = makeArticle({
            id: "gossip-1",
            feedId: "feed-celeb",
            title: "Celebrity red carpet fashion recap from last night",
            author: "Bob",
            summary: "Photos and interviews from the evening gala.",
        });

        for (let i = 0; i < 3; i++) {
            await recordRssSignalFeedback(wanted, true);
            await recordRssSignalFeedback(unwanted, false);
        }

        const evalRes = await evaluateRssIntelligence([unwanted, wanted]);
        expect(evalRes.trainedUpdates).toBe(6);
        const byId = new Map(evalRes.articles.map((a) => [a.id, a]));
        expect(byId.get(wanted.id)!.score).toBeGreaterThan(byId.get(unwanted.id)!.score);
        expect(byId.get(wanted.id)!.highSignal).toBe(true);
        expect(byId.get(unwanted.id)!.highSignal).toBe(false);
    });
});
