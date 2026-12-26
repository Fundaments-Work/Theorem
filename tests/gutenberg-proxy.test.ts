// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { onRequestGet } from "../functions/api/gutenberg";
import { browserCatalogUrl } from "../src/core/lib/catalog-fetch-url";

const requestFor = (url: string, headers: HeadersInit = { "sec-fetch-site": "same-origin" }) =>
    new Request(`https://read.fundaments.work/api/gutenberg?url=${encodeURIComponent(url)}`, { headers });

afterEach(() => vi.unstubAllGlobals());

describe("Gutenberg browser proxy", () => {
    it("routes Gutenberg requests through the app while leaving other catalogs alone", () => {
        expect(browserCatalogUrl("https://www.gutenberg.org/ebooks/1342.epub.noimages"))
            .toBe("/api/gutenberg?url=https%3A%2F%2Fwww.gutenberg.org%2Febooks%2F1342.epub.noimages");
        expect(browserCatalogUrl("https://www.gutenberg.org/ebooks.opds/"))
            .toBe("/api/gutenberg?url=https%3A%2F%2Fwww.gutenberg.org%2Febooks.opds%2F");
        expect(browserCatalogUrl("https://standardebooks.org/feeds/atom/new-releases"))
            .toBe("https://standardebooks.org/feeds/atom/new-releases");
    });

    it("does not proxy Gutenberg URLs in Tauri environment", () => {
        (window as any).__TAURI_INTERNALS__ = {};
        expect(browserCatalogUrl("https://www.gutenberg.org/ebooks.opds/"))
            .toBe("https://www.gutenberg.org/ebooks.opds/");
        delete (window as any).__TAURI_INTERNALS__;
    });

    it("allows Gutenberg OPDS root catalog requests and forwards cache-control", async () => {
        const fetchMock = vi.fn().mockResolvedValue(new Response("<feed></feed>", {
            status: 200,
            headers: {
                "content-type": "application/atom+xml",
                "cache-control": "no-cache, must-revalidate",
            },
        }));
        vi.stubGlobal("fetch", fetchMock);

        const response = await onRequestGet({ request: requestFor("https://www.gutenberg.org/ebooks.opds/") });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("application/atom+xml");
        expect(response.headers.get("cache-control")).toBe("no-cache, must-revalidate");
        expect(await response.text()).toBe("<feed></feed>");
    });

    it("follows Gutenberg redirects and streams the EPUB", async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(new Response(null, {
                status: 302,
                headers: { location: "/cache/epub/1342/pg1342.epub" },
            }))
            .mockResolvedValueOnce(new Response(new Uint8Array([80, 75, 3, 4]), {
                headers: { "content-type": "application/epub+zip" },
            }));
        vi.stubGlobal("fetch", fetchMock);

        const response = await onRequestGet({ request: requestFor("https://www.gutenberg.org/ebooks/1342.epub.noimages") });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("application/epub+zip");
        expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([80, 75, 3, 4]);
        expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
            "https://www.gutenberg.org/ebooks/1342.epub.noimages",
            "https://www.gutenberg.org/cache/epub/1342/pg1342.epub",
        ]);
    });

    it("rejects external URLs and redirects before fetching them", async () => {
        const fetchMock = vi.fn().mockResolvedValue(new Response(null, {
            status: 302,
            headers: { location: "https://example.com/private" },
        }));
        vi.stubGlobal("fetch", fetchMock);

        expect((await onRequestGet({ request: requestFor("https://example.com/private") })).status).toBe(400);
        expect((await onRequestGet({ request: requestFor("http://www.gutenberg.org/ebooks/1342") })).status).toBe(400);
        expect(fetchMock).toHaveBeenCalledTimes(0);

        expect((await onRequestGet({ request: requestFor("https://www.gutenberg.org/ebooks/1342") })).status).toBe(400);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        const missingOrigin = await onRequestGet({
            request: requestFor("https://www.gutenberg.org/ebooks.opds/", {}),
        });
        expect(missingOrigin.status).toBe(403);
    });
});
