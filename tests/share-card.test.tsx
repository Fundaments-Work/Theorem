// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ShareCard, findEmphasisRange, type StatsData } from "../src/features/share/ShareCard";
import { ShareCardModal } from "../src/features/share/ShareCardModal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mockStats: StatsData = {
    totalBooks: 12,
    completedBooks: 5,
    totalReadingTime: 3653, // ~60h 53m
    currentStreak: 4,
    longestStreak: 11,
    booksReadThisYear: 5,
    yearlyBookGoal: 24,
    totalHighlights: 337,
    dailyActivity: [
        { date: "2026-10-28", minutes: 45 },
        { date: "2026-10-29", minutes: 70 },
        { date: "2026-10-30", minutes: 20 },
    ],
    recentlyReading: {
        title: "A Mind at Play",
        author: "Jimmy Soni",
        progress: 0.42,
    },
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
});

afterEach(() => {
    act(() => {
        root?.unmount();
    });
    root = null;
    host?.remove();
    host = null;
});

describe("ShareCard Component", () => {
    it("renders Bento Grid metrics accurately in Story format", async () => {
        await act(async () => {
            root!.render(
                <ShareCard
                    kind="stats"
                    statsData={mockStats}
                    format="story"
                    theme="dark"
                    showNote={false}
                />
            );
        });

        // Header (Reading Report removed, date present)
        expect(host?.textContent).not.toContain("Reading Report");
        // Hero Time (Clean, prominent reading time without redundant label)
        expect(host?.textContent).toContain("60h 53m");
        expect(host?.textContent).not.toContain("Total time spent reading");

        // 4 Bento Cards (Optimized, no redundant obvious labels)
        expect(host?.textContent).toContain("Books Read");
        expect(host?.textContent).toContain("5");
        expect(host?.textContent).not.toContain("of 12 total");

        expect(host?.textContent).toContain("Streak");
        expect(host?.textContent).toContain("4d");
        expect(host?.textContent).toContain("best 11d");

        expect(host?.textContent).toContain("Yearly Goal");
        expect(host?.textContent).toContain("21%"); // 5/24 = 21%
        expect(host?.textContent).toContain("5 / 24");

        expect(host?.textContent).toContain("Highlights");
        expect(host?.textContent).toContain("337");

        // Activity Heatmap
        expect(host?.textContent).toContain("Reading Consistency");
        expect(host?.textContent).toContain("• Last 4 Weeks");

        // Recently Read
        expect(host?.textContent).toContain("Recently Read");
        expect(host?.textContent).toContain("A Mind at Play");
        expect(host?.textContent).toContain("Jimmy Soni");
        expect(host?.textContent).toContain("42%");
        expect(host?.textContent).not.toContain("CURRENT");

        // Footer
        expect(host?.textContent).toContain("Theorem");
        expect(host?.textContent).not.toContain("Theorem Reader");
        expect(host?.textContent).toContain("theorem.fundaments.work");
    });

    it("renders accurately in Square format with high-contrast Sepia theme and TheoremLogo", async () => {
        await act(async () => {
            root!.render(
                <ShareCard
                    kind="stats"
                    statsData={mockStats}
                    format="square"
                    theme="sepia"
                    showNote={false}
                />
            );
        });

        const card = host?.firstElementChild as HTMLElement;
        expect(card).not.toBeNull();
        // Sepia theme background is warm paper (#f4ede2 -> rgb(244, 237, 226))
        expect(card.style.background).toBe("rgb(244, 237, 226)");

        expect(host?.textContent).not.toContain("Reading Report");
        expect(host?.textContent).toContain("60h 53m");
        expect(host?.textContent).toContain("A Mind at Play");
        expect(host?.textContent).toContain("Theorem");
        expect(host?.textContent).not.toContain("Theorem Reader");

        // Asserts TheoremLogo SVG is rendered in footer
        const svgs = host?.querySelectorAll("svg");
        expect(svgs?.length).toBeGreaterThanOrEqual(1);
        const logoSvg = Array.from(svgs || []).find((s) => s.getAttribute("viewBox") === "0 0 24 24");
        expect(logoSvg).toBeDefined();
    });

    it("uses dark obsidian background for tinted theme to ensure high contrast", async () => {
        await act(async () => {
            root!.render(
                <ShareCard
                    kind="stats"
                    statsData={mockStats}
                    format="story"
                    theme="tinted"
                    showNote={false}
                />
            );
        });

        const card = host?.firstElementChild as HTMLElement;
        expect(card).not.toBeNull();
        // The background must be deep forest/obsidian (#0d140e), not electric neon lime (#c6f135)
        expect(card.style.background).not.toBe("#c6f135");
        expect(card.style.background).toBe("rgb(13, 20, 14)"); // #0d140e in rgb
    });

    it("renders TheoremLogo and Theorem Reader in annotation card footer", async () => {
        await act(async () => {
            root!.render(
                <ShareCard
                    kind="annotation"
                    annotation={{
                        id: "anno-1",
                        bookId: "book-1",
                        location: "epubcfi(/6/2[chap1]!/4/2)",
                        type: "highlight",
                        selectedText: "The essence of information is surprise.",
                        color: "yellow",
                        createdAt: new Date(1700000000000),
                    }}
                    book={{
                        title: "The Information",
                        author: "James Gleick",
                    }}
                    format="square"
                    theme="sepia"
                    showNote={false}
                />
            );
        });

        expect(host?.textContent).toContain("The essence of information is surprise.");
        expect(host?.textContent).toContain("The Information");
        expect(host?.textContent).toContain("James Gleick");
        expect(host?.textContent).toContain("Theorem Reader");

        const svgs = host?.querySelectorAll("svg");
        const logoSvg = Array.from(svgs || []).find((s) => s.getAttribute("viewBox") === "0 0 24 24");
        expect(logoSvg).toBeDefined();
    });

    it("renders top 3 recently read books with sharp geometric styling", async () => {
        const statsWith3Books: StatsData = {
            ...mockStats,
            recentlyReading: [
                { title: "A Mind at Play", author: "Jimmy Soni", progress: 0.42 },
                { title: "Sapiens", author: "Yuval Noah Harari", progress: 1.0, isCompleted: true },
                { title: "Atomic Habits", author: "James Clear", progress: 1.0, isCompleted: true },
            ],
        };

        await act(async () => {
            root!.render(
                <ShareCard
                    kind="stats"
                    statsData={statsWith3Books}
                    format="story"
                    theme="sepia"
                    showNote={false}
                />
            );
        });

        expect(host?.textContent).toContain("Recently Read");

        expect(host?.textContent).not.toContain("CURRENT");
        expect(host?.textContent).not.toContain("In Progress");
        expect(host?.textContent).toContain("A Mind at Play");
        expect(host?.textContent).toContain("Jimmy Soni");
        expect(host?.textContent).toContain("42%");

        expect(host?.textContent).toContain("Sapiens");
        expect(host?.textContent).toContain("Yuval Noah Harari");
        expect(host?.textContent).toContain("✓ 100%");

        expect(host?.textContent).toContain("Atomic Habits");
        expect(host?.textContent).toContain("James Clear");
    });

    it("resolves emphasis phrase spans accurately across exact, folded, and missing inputs", () => {
        const quote = "We flourish not by avoiding authenticity risks, but by treating them with the seriousness that they deserve.";
        expect(findEmphasisRange(quote, "")).toBeNull();
        expect(findEmphasisRange(quote, "   ")).toBeNull();
        expect(findEmphasisRange("", "anything")).toBeNull();
        expect(findEmphasisRange(quote, "not present in quote")).toBeNull();

        const exact = findEmphasisRange(quote, "treating them with the seriousness");
        expect(exact).not.toBeNull();
        expect(quote.slice(exact![0], exact![1])).toBe("treating them with the seriousness");

        const folded = findEmphasisRange(quote, "TREATING THEM");
        expect(folded).not.toBeNull();
        expect(quote.slice(folded![0], folded![1])).toBe("treating them");
    });

    it("renders editorial attribution, underlined emphasis, NOTE block, and custom footer", async () => {
        const quote = "We flourish not by avoiding authenticity risks or by taking them in a slapdash fashion, but by treating them with the seriousness that they deserve.";
        const note = "An authenticity risk is a bet you cannot calculate in advance.";

        await act(async () => {
            root!.render(
                <ShareCard
                    kind="annotation"
                    annotation={{
                        id: "anno-editorial",
                        bookId: "rss:article-1",
                        location: "rss:article-1",
                        type: "note",
                        selectedText: quote,
                        noteContent: note,
                        color: "yellow",
                        createdAt: new Date(1700000000000),
                    }}
                    book={{
                        title: "What is a non-foolish risk?",
                        author: "Duncan Pritchard",
                        source: "Aeon",
                    }}
                    format="portrait"
                    theme="dark"
                    showNote={true}
                    emphasisText="treating them with the seriousness"
                    footerLeft="At the Limits"
                    footerRight="@savinpokharel"
                />
            );
        });

        const card = host?.firstElementChild as HTMLElement | null;
        expect(card?.style.width).toBe("1080px");
        expect(card?.style.height).toBe("1350px");
        expect(host?.textContent).toContain("What is a non-foolish risk?");
        expect(host?.textContent).toContain("Duncan Pritchard · Aeon");
        expect(host?.textContent).toContain("NOTE");
        expect(host?.textContent).toContain(note);
        expect(host?.textContent).toContain("At the Limits");
        expect(host?.textContent).toContain("@savinpokharel");
        expect(host?.textContent).not.toContain("Theorem Reader");

        const emphasized = host?.querySelector("[data-emphasis='true']") as HTMLElement | null;
        expect(emphasized).not.toBeNull();
        expect(emphasized?.textContent).toBe("treating them with the seriousness");
        expect(emphasized?.style.textDecorationLine).toBe("underline");
        expect(emphasized?.style.textDecorationColor).toBe("rgb(198, 241, 53)");
    });

    it("deduplicates matching author/source and hides NOTE when showNote is false", async () => {
        await act(async () => {
            root!.render(
                <ShareCard
                    kind="annotation"
                    annotation={{
                        id: "anno-dedupe",
                        bookId: "rss:article-2",
                        location: "rss:article-2",
                        type: "note",
                        selectedText: "Plain quote without emphasis match.",
                        noteContent: "Should stay hidden when showNote is false",
                        createdAt: new Date(1700000000000),
                    }}
                    book={{
                        title: "Anonymous Dispatch",
                        author: "Tech News Daily",
                        source: "Tech News Daily",
                    }}
                    format="square"
                    theme="dark"
                    showNote={false}
                    emphasisText="missing substring"
                />
            );
        });

        expect(host?.textContent).toContain("Tech News Daily");
        expect(host?.textContent).not.toContain("Tech News Daily · Tech News Daily");
        expect(host?.textContent).not.toContain("Should stay hidden");
        expect(host?.querySelector("[data-emphasis='true']")).toBeNull();
    });

    it("supports interactive word-range underlining and persisted footer fields in ShareCardModal", async () => {
        window.localStorage.removeItem("theorem-share-footer-left");
        window.localStorage.removeItem("theorem-share-footer-right");

        if (typeof globalThis.ResizeObserver === "undefined") {
            globalThis.ResizeObserver = class {
                observe() {}
                disconnect() {}
                unobserve() {}
            } as unknown as typeof ResizeObserver;
        }

        await act(async () => {
            root!.render(
                <ShareCardModal
                    kind="annotation"
                    annotation={{
                        id: "anno-modal",
                        bookId: "rss:article-3",
                        location: "rss:article-3",
                        type: "note",
                        selectedText: "treating them with seriousness",
                        noteContent: "My editorial note",
                        createdAt: new Date(1700000000000),
                    }}
                    book={{
                        title: "What is a non-foolish risk?",
                        author: "Duncan Pritchard",
                        source: "Aeon",
                    }}
                    onClose={() => {}}
                />
            );
        });

        const emphasisInput = document.body.querySelector("#share-emphasis-input") as HTMLInputElement | null;
        const footerLeftInput = document.body.querySelector("#share-footer-left-input") as HTMLInputElement | null;
        const footerRightInput = document.body.querySelector("#share-footer-right-input") as HTMLInputElement | null;
        expect(emphasisInput).not.toBeNull();
        expect(footerLeftInput).not.toBeNull();
        expect(footerRightInput).not.toBeNull();

        const startWord = Array.from(document.body.querySelectorAll("span")).find((el) => el.textContent === "treating");
        expect(startWord).toBeDefined();

        await act(async () => {
            startWord!.click();
        });
        expect(emphasisInput!.value).toBe("treating");

        const endWord = Array.from(document.body.querySelectorAll("span")).find((el) => el.textContent === "seriousness");
        expect(endWord).toBeDefined();

        await act(async () => {
            endWord!.click();
        });
        expect(emphasisInput!.value).toBe("treating them with seriousness");
        expect(document.body.querySelector("[data-emphasis='true']")?.textContent).toBe("treating them with seriousness");

        // Clicking inside existing emphasis range clears it
        const clearClickWord = Array.from(document.body.querySelectorAll("span")).find((el) => el.textContent === "treating");
        await act(async () => {
            clearClickWord!.click();
        });
        expect(emphasisInput!.value).toBe("");
        expect(document.body.querySelector("[data-emphasis='true']")).toBeNull();

        const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        await act(async () => {
            valueSetter.call(footerLeftInput, "At the Limits");
            footerLeftInput!.dispatchEvent(new Event("input", { bubbles: true }));
            valueSetter.call(footerRightInput, "@savinpokharel");
            footerRightInput!.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(window.localStorage.getItem("theorem-share-footer-left")).toBe("At the Limits");
        expect(window.localStorage.getItem("theorem-share-footer-right")).toBe("@savinpokharel");
        expect(document.body.textContent).toContain("At the Limits");
        expect(document.body.textContent).toContain("@savinpokharel");
        expect(document.body.textContent).toContain("Portrait (4:5)");
        expect(document.body.textContent).not.toContain("Square (1:1)");
        expect(document.body.textContent).not.toContain("Tinted");
        expect(document.body.textContent).not.toContain("Sepia");
        expect(document.body.textContent).not.toContain("Share on X");
        const renderedCard = Array.from(document.body.querySelectorAll("div")).find(
            (el) => el.style.width === "1080px" && el.style.height === "1350px",
        );
        expect(renderedCard).toBeDefined();

        // Closing and reopening restores footer label & handle automatically
        await act(async () => {
            root!.unmount();
            root = createRoot(host!);
            root!.render(
                <ShareCardModal
                    kind="annotation"
                    annotation={{
                        id: "anno-modal-reopen",
                        bookId: "rss:article-3",
                        location: "rss:article-3",
                        type: "note",
                        selectedText: "treating them with seriousness",
                        createdAt: new Date(1700000000000),
                    }}
                    book={{
                        title: "What is a non-foolish risk?",
                        author: "Duncan Pritchard",
                        source: "Aeon",
                    }}
                    onClose={() => {}}
                />
            );
        });
        const reopenedLeft = document.body.querySelector("#share-footer-left-input") as HTMLInputElement | null;
        const reopenedRight = document.body.querySelector("#share-footer-right-input") as HTMLInputElement | null;
        expect(reopenedLeft?.value).toBe("At the Limits");
        expect(reopenedRight?.value).toBe("@savinpokharel");
        expect(document.body.textContent).toContain("At the Limits");
        expect(document.body.textContent).toContain("@savinpokharel");
    });
});
