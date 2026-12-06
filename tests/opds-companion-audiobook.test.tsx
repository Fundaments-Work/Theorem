// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act } from "react";
import type { Book, BookAudioTrack, OpdsAcquisition, OpdsEntry } from "../src/core/types";

const loadDetail = vi.fn();
const download = vi.fn();
const fetchAudiobookTrack = vi.fn();

vi.mock("../src/core/services/OpdsService", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../src/core/services/OpdsService")>();
    return {
        ...actual,
        OpdsService: {
            ...actual.OpdsService,
            load: vi.fn(),
            search: vi.fn(),
            loadDetail: (...a: unknown[]) => loadDetail(...a),
            download: (...a: unknown[]) => download(...a),
            fetchAudiobookTrack: (...a: unknown[]) => fetchAudiobookTrack(...a),
        },
    };
});

import { useLibraryStore } from "../src/core/store";
import { OpdsEntrySheet } from "../src/features/catalogs/opds/OpdsEntrySheet";
import { CatalogBookCard } from "../src/features/catalogs/components/CatalogBookCard";
import { flush, render, unmountAll } from "./helpers/opds-browser-harness";

const epubAcq = (): OpdsAcquisition => ({
    href: "https://www.gutenberg.org/ebooks/1342.epub3.images",
    kind: "openAccess",
    mime: "application/epub+zip",
    format: "epub",
    drm: false,
    downloadable: true,
});

const audioAcq = (): OpdsAcquisition => ({
    href: "https://catalog.fundaments.work/opds/audio?id=1342",
    kind: "openAccess",
    mime: "application/audiobook+json",
    format: "audiobook",
    title: "Audiobook · 13h 06m",
    drm: false,
    downloadable: true,
});

const entryWithAudio = (): OpdsEntry => ({
    id: "urn:gutenberg:1342",
    title: "Pride and Prejudice",
    authors: ["Jane Austen"],
    acquisitions: [epubAcq(), audioAcq()],
    primary: 0,
    audiobookPrimary: 1,
});

const sampleTrack: BookAudioTrack = {
    filePath: "https://archive.org/download/p/p_01.mp3",
    format: "mp3",
    durationSec: 47204,
    currentPositionSec: 0,
    playbackSpeed: 1,
    chapters: [{ id: "part-1", title: "Chapters 1-3", startSec: 0, endSec: 1132 }],
    parts: [{ title: "Chapters 1-3", url: "https://archive.org/download/p/p_01.mp3", durationSec: 1132 }],
};

const sampleBook: Book = {
    id: "b1342",
    title: "Pride and Prejudice",
    author: "Jane Austen",
    format: "epub",
    filePath: "/tmp/1342.epub",
    addedAt: new Date("2026-01-01T00:00:00Z"),
    progress: 0,
    tags: [],
    isFavorite: false,
    readingTime: 0,
};

const dialog = () => document.body.querySelector('[role="dialog"]') as HTMLElement;
const button = (text: string) =>
    Array.from(dialog().querySelectorAll("button")).find((b) => b.textContent?.includes(text)) as HTMLElement | undefined;

describe("companion audiobook catalog flow", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        download.mockResolvedValue(sampleBook);
        fetchAudiobookTrack.mockResolvedValue(sampleTrack);
        useLibraryStore.setState({ books: [] } as never);
    });

    afterEach(() => unmountAll());

    it("offers Add Ebook + Audiobook and attaches the companion track after importing", async () => {
        useLibraryStore.setState({
            books: [],
            addBook: (b: Book) => useLibraryStore.setState((s) => ({ books: [...s.books, b] } as never)),
        } as never);
        download.mockImplementation(async () => {
            useLibraryStore.getState().addBook(sampleBook);
            return sampleBook;
        });

        const onClose = vi.fn();
        render(<OpdsEntrySheet entry={entryWithAudio()} onClose={onClose} />);
        await flush();

        expect(button("Add Ebook Only")).toBeTruthy();
        const combined = button("Add Ebook + Audiobook");
        expect(combined).toBeTruthy();

        await act(async () => combined!.click());
        await flush();

        expect(download).toHaveBeenCalledTimes(1);
        expect(fetchAudiobookTrack).toHaveBeenCalledWith(
            expect.objectContaining({ href: "https://catalog.fundaments.work/opds/audio?id=1342" }),
            expect.anything(),
        );
        expect(useLibraryStore.getState().books[0]?.audioTrack?.filePath).toBe(sampleTrack.filePath);
        expect(onClose).toHaveBeenCalled();
    });

    it("lets existing books without audio attach the companion audiobook directly", async () => {
        useLibraryStore.setState({ books: [sampleBook] } as never);
        render(<OpdsEntrySheet entry={entryWithAudio()} onClose={() => {}} />);
        await flush();

        const attach = button("Attach Audiobook");
        expect(attach).toBeTruthy();
        await act(async () => attach!.click());
        await flush();

        expect(fetchAudiobookTrack).toHaveBeenCalledTimes(1);
        expect(useLibraryStore.getState().books[0]?.audioTrack?.parts).toHaveLength(1);
    });

    it("renders the audio badge on CatalogBookCard when companion audiobook exists", async () => {
        render(
            <>
                <CatalogBookCard entry={entryWithAudio()} inLibrary={false} isBusy={false} onSelect={() => {}} onGet={() => {}} />
                <CatalogBookCard
                    entry={{ ...entryWithAudio(), id: "urn:2", acquisitions: [epubAcq()], audiobookPrimary: undefined }}
                    inLibrary={false}
                    isBusy={false}
                    onSelect={() => {}}
                    onGet={() => {}}
                />
            </>,
        );
        await flush();
        expect(document.body.querySelectorAll("[data-catalog-audio-badge]").length).toBe(1);
    });
});
