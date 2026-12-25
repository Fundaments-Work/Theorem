// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { FoliateEngine } from "../src/features/reader/engines/foliate-engine";
import type { Annotation } from "../src/core/types";

const CHAPTERS = [
    "<p>It was the best of times.</p>",
    "<p>Again, it was the best of times.</p>",
    "<p>Nothing of note happens here.</p>",
];

function chapterDocument(index: number): Document {
    const doc = document.implementation.createHTMLDocument();
    doc.body.innerHTML = CHAPTERS[index];
    return doc;
}

/** An engine with a three-chapter book and only `loaded` on screen. */
function makeEngine(loaded: number, createDocument: (index: number) => Promise<Document> = async (i) => chapterDocument(i)) {
    const engine = new FoliateEngine({});
    const view = {
        resolveNavigation: (cfi: string) => {
            const match = /^epubcfi\(\/6\/(\d+)/.exec(cfi);
            return match ? { index: Number(match[1]) / 2 - 1 } : undefined;
        },
        getCFI: vi.fn((index: number) => `epubcfi(/6/${(index + 1) * 2}!/4/2,/1:0,/1:9)`),
        addAnnotation: vi.fn(async () => undefined),
        renderer: {
            getContents: () => [{ index: loaded, doc: chapterDocument(loaded), overlayer: { redraw: vi.fn() } }],
        },
    };
    const sections = CHAPTERS.map((_, index) => ({ createDocument: vi.fn(() => createDocument(index)) }));
    Object.assign(engine as object, { view, book: { sections } });
    return { engine, view, sections };
}

function highlight(chapter: number, selectedText: string): Annotation {
    return {
        id: "h",
        bookId: "b",
        type: "highlight",
        location: `epubcfi(/6/${(chapter + 1) * 2}!/4/2,/1:7,/1:24)`,
        selectedText,
        color: "yellow",
        createdAt: new Date(0),
    } as Annotation;
}

describe("a highlight whose text also occurs in another chapter", () => {
    it("stays in its own chapter when the other one opens", async () => {
        const { engine, view } = makeEngine(1);
        const annotation = highlight(0, "the best of times");
        const { location } = annotation;
        await engine.loadAnnotations([annotation]);
        expect(annotation.location).toBe(location);
        expect(view.addAnnotation).not.toHaveBeenCalled();
    });

    it("moves when its own chapter no longer has the text", async () => {
        const { engine, view } = makeEngine(1);
        const annotation = highlight(2, "the best of times");
        await engine.loadAnnotations([annotation]);
        expect(annotation.location).toBe("epubcfi(/6/4!/4/2,/1:0,/1:9)");
        expect(view.addAnnotation).toHaveBeenCalledOnce();
    });

    it("moves when its location is past the end of the book", async () => {
        const { engine } = makeEngine(1);
        const annotation = highlight(40, "the best of times");
        await engine.loadAnnotations([annotation]);
        expect(annotation.location).toBe("epubcfi(/6/4!/4/2,/1:0,/1:9)");
    });

    it("stays when its own chapter cannot be read", async () => {
        const { engine } = makeEngine(1, async () => { throw new Error("unreadable"); });
        const annotation = highlight(0, "the best of times");
        const { location } = annotation;
        await engine.loadAnnotations([annotation]);
        expect(annotation.location).toBe(location);
    });

    it("reads its own chapter once, not on every page turn", async () => {
        const { engine, sections } = makeEngine(1);
        await engine.loadAnnotations([highlight(0, "the best of times")]);
        await engine.renderAnnotationsForSection(1, true);
        await engine.renderAnnotationsForSection(1, true);
        expect(sections[0].createDocument).toHaveBeenCalledOnce();
    });

    it("stays on its own occurrence when jumped to in a chapter that repeats the text", async () => {
        const { engine, view } = makeEngine(0);
        const doc = document.implementation.createHTMLDocument();
        doc.body.innerHTML = "<p>so it goes</p><p>so it goes</p>";
        const second = doc.querySelectorAll("p")[1].firstChild!;
        view.renderer.getContents = () => [{ index: 0, doc, overlayer: { redraw: vi.fn() } }];
        const anchor = (target: Document) => {
            const range = target.createRange();
            range.setStart(second, 0);
            range.setEnd(second, 10);
            return range;
        };
        Object.assign(view, {
            goTo: vi.fn(async () => undefined),
            resolveNavigation: () => ({ index: 0, anchor }),
        });
        const annotation = highlight(0, "so it goes");
        const { location } = annotation;
        await engine.goToAnnotation(annotation);
        expect(annotation.location).toBe(location);
    });
});
