/**
 * Turns the body of a GitHub release into a short summary for the update card.
 *
 * A release body is the version's CHANGELOG section followed by the
 * "Download & install" section that `.github/workflows/release.yml` appends.
 * The app shows the first few changes as plain text; everything else (tables,
 * install instructions, the full wording) stays on the release page.
 */

export interface ReleaseNote {
    /** The bold lead of a changelog bullet, when it has one. */
    title?: string;
    text: string;
}

export interface ReleaseSummary {
    notes: ReleaseNote[];
    /** Changes left out of `notes`. */
    omitted: number;
}

export const MAX_RELEASE_NOTES = 5;
export const MAX_RELEASE_NOTE_LENGTH = 160;

const INSTALL_HEADING = /^#{1,6}\s+download\s*(?:&|and)\s*install/i;
const HEADING = /^#{1,6}(?:\s|$)/;
const HORIZONTAL_RULE = /^(?:-{3,}|\*{3,}|_{3,})$/;
const TABLE_ROW = /^\|/;
const QUOTE = /^>/;
const CODE_FENCE = /^(?:```|~~~)/;
const BULLET = /^(?:[-*+]|\d+[.)])\s+(.*)$/;
/** `**Title** — text`, `**Title:** text` or `**Title**`. */
const BOLD_LEAD = /^\*\*(.+?)\*\*\s*(?:[—–:-]\s*)?(.*)$/;

function stripInlineMarkdown(text: string): string {
    return text
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/(^|[\s(])[*_]([^*_\s](?:[^*_]*[^*_\s])?)[*_](?=$|[\s.,;:!?)])/g, "$1$2")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
}

function truncate(text: string, max: number): string {
    if (text.length <= max) return text;
    const cut = text.slice(0, max - 1);
    const lastSpace = cut.lastIndexOf(" ");
    // One very long word has no space to cut at.
    return `${(lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.—–-]+$/, "")}…`;
}

function toReleaseNote(raw: string): ReleaseNote | null {
    const lead = BOLD_LEAD.exec(raw);
    const title = lead ? stripInlineMarkdown(lead[1]).replace(/:$/, "") : "";
    const text = stripInlineMarkdown(lead ? lead[2] : raw);
    if (!title && !text) return null;
    return {
        ...(title ? { title: truncate(title, MAX_RELEASE_NOTE_LENGTH) } : {}),
        text: truncate(text, MAX_RELEASE_NOTE_LENGTH),
    };
}

/** Splits the changelog part of a release body into one string per bullet or paragraph. */
function releaseBlocks(body: string): string[] {
    const blocks: string[] = [];
    let current = "";
    let inFence = false;
    const flush = () => {
        if (current) blocks.push(current);
        current = "";
    };

    for (const rawLine of body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (CODE_FENCE.test(line)) {
            flush();
            inFence = !inFence;
            continue;
        }
        if (inFence) continue;
        if (INSTALL_HEADING.test(line)) break;
        if (!line || HEADING.test(line) || HORIZONTAL_RULE.test(line) || TABLE_ROW.test(line) || QUOTE.test(line)) {
            flush();
            continue;
        }
        const bullet = BULLET.exec(line);
        if (!bullet) {
            // A wrapped line continues the bullet or paragraph above it.
            current = current ? `${current} ${line}` : line;
        } else if (/^\s{2,}/.test(rawLine) && current) {
            // A nested bullet is detail of the change above it.
            current = `${current} ${bullet[1]}`;
        } else {
            flush();
            current = bullet[1];
        }
    }
    flush();
    return blocks;
}

export function summarizeReleaseNotes(
    body: string | null | undefined,
    maxNotes = MAX_RELEASE_NOTES,
): ReleaseSummary {
    const all = releaseBlocks(body ?? "")
        .map(toReleaseNote)
        .filter((note): note is ReleaseNote => note !== null);
    return { notes: all.slice(0, maxNotes), omitted: Math.max(0, all.length - maxNotes) };
}
