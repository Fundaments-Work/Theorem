import { describe, expect, it } from "vitest";
import {
    MAX_RELEASE_NOTE_LENGTH,
    MAX_RELEASE_NOTES,
    summarizeReleaseNotes,
} from "../src/core/lib/release-notes";

// The shape release.yml publishes: the CHANGELOG section, a rule, then the
// download table and install instructions.
const RELEASE_BODY = [
    "### Fixed",
    "",
    "- **Audiobook playback & companion streams (#238)** — Keep `convertFileSrc` away from [local paths](https://example.com/a).",
    "- **Shelf counts and accidental streaks** — Hide legacy rows.",
    "---",
    "",
    "## Download & install",
    "",
    "| Platform | Download |",
    "|----------|----------|",
    "| Windows (x64) | [`Theorem_1.6.4_x64-setup.exe`](https://github.com/x/y.exe) |",
    "",
    "**Linux one-liner:** `curl -fsSL https://example.com/install.sh | bash`",
    "",
    "> Desktop builds **auto-update** in place.",
].join("\n");

describe("summarizeReleaseNotes", () => {
    it("keeps the changes as plain text and drops the download section", () => {
        expect(summarizeReleaseNotes(RELEASE_BODY)).toEqual({
            notes: [
                {
                    title: "Audiobook playback & companion streams (#238)",
                    text: "Keep convertFileSrc away from local paths.",
                },
                { title: "Shelf counts and accidental streaks", text: "Hide legacy rows." },
            ],
            omitted: 0,
        });
    });

    it("reads a body with Windows line endings the same way", () => {
        expect(summarizeReleaseNotes(RELEASE_BODY.replace(/\n/g, "\r\n")))
            .toEqual(summarizeReleaseNotes(RELEASE_BODY));
    });

    it.each([null, undefined, "", "\n\n---\n", "## Download & install\n\n| a | b |"])(
        "has nothing to show for %j",
        (body) => expect(summarizeReleaseNotes(body)).toEqual({ notes: [], omitted: 0 }),
    );

    it("does not mistake an ordinary heading about downloads for the install section", () => {
        const { notes } = summarizeReleaseNotes("### Downloads\n- Faster catalog downloads");
        expect(notes).toEqual([{ text: "Faster catalog downloads" }]);
    });

    it("drops tables, quotes, code blocks and comments inside the changelog part", () => {
        const { notes } = summarizeReleaseNotes(
            "<!-- internal\nnote -->\n| a | b |\n> quoted\n```sh\nrm -rf /\n```\n- Kept",
        );
        expect(notes).toEqual([{ text: "Kept" }]);
    });

    it("joins wrapped lines and nested bullets into the change they belong to", () => {
        const { notes } = summarizeReleaseNotes("- First line\n  continues here\n  - with detail\n- Second");
        expect(notes.map((n) => n.text)).toEqual(["First line continues here with detail", "Second"]);
    });

    it("shows a plain-text body as it is", () => {
        expect(summarizeReleaseNotes("Theorem v1.7.0").notes).toEqual([{ text: "Theorem v1.7.0" }]);
    });

    it("leaves snake_case names and arithmetic alone while removing emphasis", () => {
        expect(summarizeReleaseNotes("- Use _the_ sync_key_id for 2 * 3 * 4, *always*").notes[0].text)
            .toBe("Use the sync_key_id for 2 * 3 * 4, always");
    });

    it("limits how many changes are shown and counts the rest", () => {
        const body = Array.from({ length: MAX_RELEASE_NOTES + 3 }, (_, i) => `- Change ${i}`).join("\n");
        const summary = summarizeReleaseNotes(body);
        expect(summary.notes).toHaveLength(MAX_RELEASE_NOTES);
        expect(summary.omitted).toBe(3);
    });

    it("cuts long text at a word, and a single long word at the limit", () => {
        const words = summarizeReleaseNotes(`- ${"word ".repeat(100)}`).notes[0].text;
        expect(words.length).toBeLessThanOrEqual(MAX_RELEASE_NOTE_LENGTH);
        expect(words).toMatch(/word…$/);
        const solid = summarizeReleaseNotes(`- ${"x".repeat(500)}`).notes[0].text;
        expect(solid).toHaveLength(MAX_RELEASE_NOTE_LENGTH);
    });
});
