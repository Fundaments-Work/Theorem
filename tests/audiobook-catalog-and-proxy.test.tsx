// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import type { Book, BookAudioTrack, OpdsAcquisition, OpdsEntry } from "../src/core/types";
import { applyCatalogFacets, collectCatalogFacets } from "../src/features/catalogs/catalog-facets";
import { entryAction, entryFormatBadge } from "../src/features/catalogs/opds/opds-ui-utils";
import { browserOpdsProxyUrl } from "../src/core/lib/catalog-fetch-url";
import { isAllowedPublicOpdsUrl, onRequestGet } from "../functions/api/opds";
import { OpdsService } from "../src/core/services/OpdsService";
import { useLibraryStore } from "../src/core/store";
import { OpdsEntrySheet } from "../src/features/catalogs/opds/OpdsEntrySheet";
import { flush, render, unmountAll } from "./helpers/opds-browser-harness";

const librivoxAcq = (): OpdsAcquisition => ({
    href: "https://catalog.fundaments.work/opds/audio?lv=42",
    kind: "openAccess",
    mime: "application/audiobook+json",
    format: "audiobook",
    title: "Audiobook · 5h 12m",
    drm: false,
    downloadable: true,
});

const epubAcq = (): OpdsAcquisition => ({
    href: "https://catalog.fundaments.work/opds/books/1342.epub",
    kind: "openAccess",
    mime: "application/epub+zip",
    format: "epub",
    drm: false,
    downloadable: true,
});

const standaloneAudioEntry = (): OpdsEntry => ({
    id: "urn:librivox:42",
    title: "The Adventures of Sherlock Holmes",
    authors: ["Arthur Conan Doyle"],
    language: "en",
    categories: ["Detective Fiction"],
    acquisitions: [librivoxAcq()],
    audiobookPrimary: 0,
});

const sampleTrack: BookAudioTrack = {
    filePath: "https://archive.org/download/adventures_holmes/holmes_01.mp3",
    format: "mp3",
    durationSec: 18720,
    currentPositionSec: 0,
    playbackSpeed: 1,
    chapters: [{ id: "part-1", title: "A Scandal in Bohemia", startSec: 0, endSec: 3600 }],
    parts: [{ title: "A Scandal in Bohemia", url: "https://archive.org/download/adventures_holmes/holmes_01.mp3", durationSec: 3600 }],
};

describe("standalone audiobook catalog & proxy support", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        useLibraryStore.setState({ books: [] } as never);
    });

    afterEach(() => {
        unmountAll();
    });

    it("detects standalone audiobook entries in UI helpers and facets", () => {
        const audioOnly = standaloneAudioEntry();
        const hybrid: OpdsEntry = {
            ...audioOnly,
            id: "urn:gutenberg:1342",
            acquisitions: [epubAcq(), librivoxAcq()],
            primary: 0,
            audiobookPrimary: 1,
        };

        expect(entryAction(audioOnly)).toEqual({ kind: "download", acquisition: librivoxAcq() });
        expect(entryFormatBadge(audioOnly)).toBe("Audiobook");
        expect(entryAction(hybrid)).toEqual({ kind: "download", acquisition: epubAcq() });

        const facets = collectCatalogFacets([audioOnly, hybrid]);
        expect(facets.formats).toEqual(expect.arrayContaining(["audiobook", "epub"]));

        const audioFiltered = applyCatalogFacets([audioOnly, { ...hybrid, acquisitions: [epubAcq()], audiobookPrimary: undefined }], {
            format: "audiobook",
            language: null,
            sortOrder: "catalog",
        });
        expect(audioFiltered.map((e) => e.id)).toEqual(["urn:librivox:42"]);
    });

    it("adds a standalone audiobook directly to library without Add Ebook Only", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(
                JSON.stringify({
                    readingOrder: [
                        {
                            href: sampleTrack.filePath,
                            type: "audio/mpeg",
                            title: "A Scandal in Bohemia",
                            duration: 3600,
                        },
                    ],
                }),
                {
                    status: 200,
                    headers: { "content-type": "application/audiobook+json" },
                },
            ),
        );
        vi.stubGlobal("fetch", fetchMock);

        useLibraryStore.setState({
            books: [],
            addBook: (book: Book) => useLibraryStore.setState((s) => ({ books: [...s.books, book] } as never)),
        } as never);

        const onClose = vi.fn();
        render(<OpdsEntrySheet entry={standaloneAudioEntry()} onClose={onClose} />);
        await flush();

        const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
        const buttons = Array.from(dialog.querySelectorAll("button")).map((b) => b.textContent?.trim() ?? "");
        expect(buttons.some((b) => b.includes("Add Ebook Only"))).toBe(false);

        const addBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent?.includes("Add Audiobook"));
        expect(addBtn).toBeTruthy();

        await act(async () => addBtn!.click());
        await flush();

        const added = useLibraryStore.getState().books;
        expect(added).toHaveLength(1);
        expect(added[0].format).toBe("audiobook");
        expect(added[0].fileSize).toBe(0);
        expect(added[0].audioTrack?.filePath).toBe(sampleTrack.filePath);
        expect(onClose).toHaveBeenCalled();
    });

    it("automatically attaches a found audiobook to a matching Library ebook without duplicating", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(
                JSON.stringify({
                    readingOrder: [
                        {
                            href: sampleTrack.filePath,
                            type: "audio/mpeg",
                            title: "A Scandal in Bohemia",
                            duration: 3600,
                        },
                    ],
                }),
                {
                    status: 200,
                    headers: { "content-type": "application/audiobook+json" },
                },
            ),
        );
        vi.stubGlobal("fetch", fetchMock);

        const existingEbook: Book = {
            id: "epub-holmes",
            title: "The Adventures of Sherlock Holmes",
            author: "Sir Arthur Conan Doyle",
            filePath: "/books/holmes.epub",
            format: "epub",
            fileSize: 120000,
            addedAt: new Date("2026-01-01T00:00:00Z"),
            progress: 0.25,
            readingTime: 100,
            tags: [],
            isFavorite: false,
        };
        const attachAudiobook = vi.fn((bookId: string, track: BookAudioTrack) => {
            useLibraryStore.setState((s) => ({
                books: s.books.map((b) => (b.id === bookId ? { ...b, audioTrack: track } : b)),
            } as never));
        });
        useLibraryStore.setState({ books: [existingEbook], attachAudiobook } as never);

        const onClose = vi.fn();
        render(<OpdsEntrySheet entry={standaloneAudioEntry()} onClose={onClose} />);
        await flush();

        const attachBtn = Array.from(document.body.querySelectorAll("button")).find((b) =>
            b.textContent?.includes("Attach Audiobook"),
        );
        expect(attachBtn).toBeTruthy();

        await act(async () => attachBtn!.click());
        await flush();

        expect(attachAudiobook).toHaveBeenCalledWith(
            "epub-holmes",
            expect.objectContaining({ filePath: sampleTrack.filePath }),
        );
        expect(useLibraryStore.getState().books).toHaveLength(1);
    });

    it("resolves relative companion audiobook manifest hrefs against the manifest URL", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(
                JSON.stringify({
                    metadata: { duration: 600 },
                    readingOrder: [
                        { href: "tracks/01.mp3", type: "audio/mpeg", title: "One", duration: 300 },
                        { href: "../audio/02.mp3", type: "audio/mpeg", title: "Two", duration: 300 },
                    ],
                }),
                {
                    status: 200,
                    headers: { "content-type": "application/audiobook+json" },
                },
            ),
        );
        vi.stubGlobal("fetch", fetchMock);

        const acquired = librivoxAcq();
        const track = await OpdsService.fetchAudiobookTrack(acquired, { originUrl: acquired.href });
        expect(track.parts?.map((part) => part.url)).toEqual([
            "https://catalog.fundaments.work/opds/tracks/01.mp3",
            "https://catalog.fundaments.work/audio/02.mp3",
        ]);
        expect(track.filePath).toBe("https://catalog.fundaments.work/opds/tracks/01.mp3");
        expect(track.chapters).toHaveLength(2);
    });

    it("passes media scope parameter to catalog search templates", async () => {
        const fetchMock = vi.fn().mockImplementation(async () =>
            new Response(
                JSON.stringify({
                    metadata: { title: "Search" },
                    publications: [],
                }),
                { status: 200, headers: { "content-type": "application/opds+json" } },
            ),
        );
        vi.stubGlobal("fetch", fetchMock);

        await OpdsService.search(
            { kind: "template", title: "Search", href: "https://catalog.fundaments.work/opds/search?query={searchTerms}" },
            "holmes",
            undefined,
            undefined,
            "audiobook",
        );
        expect(fetchMock).toHaveBeenCalledWith(
            "https://catalog.fundaments.work/opds/search?query=holmes&media=audiobook",
            expect.anything(),
        );

        fetchMock.mockClear();
        await OpdsService.search(
            { kind: "template", title: "Search", href: "https://catalog.fundaments.work/opds/search?query={searchTerms}" },
            "holmes",
            undefined,
            undefined,
            "all",
        );
        expect(fetchMock).toHaveBeenCalledWith(
            "https://catalog.fundaments.work/opds/search?query=holmes",
            expect.anything(),
        );
    });

    it("hardens /api/opds against SSRF, cross-origin abuse, and HTML injection", async () => {
        expect(isAllowedPublicOpdsUrl(new URL("https://catalog.fundaments.work/opds/index.json"))).toBe(true);
        expect(isAllowedPublicOpdsUrl(new URL("http://catalog.fundaments.work/opds"))).toBe(false);
        expect(isAllowedPublicOpdsUrl(new URL("https://localhost/opds"))).toBe(false);
        expect(isAllowedPublicOpdsUrl(new URL("https://127.0.0.1/opds"))).toBe(false);
        expect(isAllowedPublicOpdsUrl(new URL("https://169.254.169.254/latest"))).toBe(false);
        expect(isAllowedPublicOpdsUrl(new URL("https://10.0.0.5/opds"))).toBe(false);
        expect(isAllowedPublicOpdsUrl(new URL("https://[::1]/opds"))).toBe(false);
        expect(isAllowedPublicOpdsUrl(new URL("https://localhost./opds"))).toBe(false);
        expect(isAllowedPublicOpdsUrl(new URL("https://192.0.2.1/opds"))).toBe(false);
        expect(isAllowedPublicOpdsUrl(new URL("https://198.18.0.1/opds"))).toBe(false);
        expect(isAllowedPublicOpdsUrl(new URL("https://example.org:8443/opds"))).toBe(false);

        expect(browserOpdsProxyUrl("https://standardebooks.org/feeds/opds")).toBe(
            "/api/opds?url=https%3A%2F%2Fstandardebooks.org%2Ffeeds%2Fopds",
        );

        const missingOriginRes = await onRequestGet({
            request: new Request("https://read.fundaments.work/api/opds?url=https%3A%2F%2Fexample.org%2Fopds"),
        });
        expect(missingOriginRes.status).toBe(403);

        const crossSiteRes = await onRequestGet({
            request: new Request("https://read.fundaments.work/api/opds?url=https%3A%2F%2Fexample.org%2Fopds", {
                headers: { "sec-fetch-site": "cross-site" },
            }),
        });
        expect(crossSiteRes.status).toBe(403);

        const sameOriginHeaders = { "sec-fetch-site": "same-origin" };

        const localRes = await onRequestGet({
            request: new Request("https://read.fundaments.work/api/opds?url=https%3A%2F%2F127.0.0.1%2Fsecret", {
                headers: sameOriginHeaders,
            }),
        });
        expect(localRes.status).toBe(400);

        const htmlFetch = vi.fn().mockResolvedValue(
            new Response("<html><script>alert(1)</script></html>", {
                status: 200,
                headers: { "content-type": "text/html" },
            }),
        );
        vi.stubGlobal("fetch", htmlFetch);
        const badTypeRes = await onRequestGet({
            request: new Request("https://read.fundaments.work/api/opds?url=https%3A%2F%2Fstandardebooks.org%2Ffeeds%2Fopds", {
                headers: sameOriginHeaders,
            }),
        });
        expect(badTypeRes.status).toBe(415);

        const opdsFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({ metadata: { title: "Feed" } }), {
                status: 200,
                headers: { "content-type": "application/opds+json" },
            }),
        );
        vi.stubGlobal("fetch", opdsFetch);
        const okRes = await onRequestGet({
            request: new Request("https://read.fundaments.work/api/opds?url=https%3A%2F%2Fstandardebooks.org%2Ffeeds%2Fopds", {
                headers: sameOriginHeaders,
            }),
        });
        expect(okRes.status).toBe(200);
        expect(okRes.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
        expect(okRes.headers.get("x-opds-final-url")).toBe("https://standardebooks.org/feeds/opds");
        expect(await okRes.text()).toContain("Feed");
    });
});
