import { useMemo } from "react";
import { summarizeReleaseNotes } from "../../core/lib/release-notes";

/** The short list of changes on the update card; the full notes are on the release page. */
export function ReleaseNotes({ body }: { body: string }) {
    const { notes, omitted } = useMemo(() => summarizeReleaseNotes(body), [body]);
    if (notes.length === 0) return null;

    return (
        <div
            data-release-notes
            className="mt-2 max-h-60 overflow-y-auto overscroll-contain text-[11px] text-[color:var(--color-text-secondary)]"
        >
            <ul className="space-y-1.5">
                {notes.map((note, index) => (
                    <li key={index} className="[overflow-wrap:anywhere]">
                        {note.title && (
                            <span className="block text-[color:var(--color-text-primary)]">{note.title}</span>
                        )}
                        {note.text}
                    </li>
                ))}
            </ul>
            {omitted > 0 && (
                <p className="mt-1.5 text-[color:var(--color-text-muted)]">
                    And {omitted} more {omitted === 1 ? "change" : "changes"} in the full release notes.
                </p>
            )}
        </div>
    );
}
