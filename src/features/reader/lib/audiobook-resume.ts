/**
 * Device-local memory of books the reader was last listening to in immersion
 * mode. Reopening such a book restores the audiobook bar at the saved audio
 * position; turning immersion off (or closing the bar) clears the preference.
 */
export const AUDIOBOOK_RESUME_STORAGE_KEY = "theorem-audiobook-resume";

type ResumeMap = Record<string, true>;

function readMap(storage: Storage | undefined = typeof localStorage === "undefined" ? undefined : localStorage): ResumeMap {
    if (!storage) return {};
    try {
        const raw = storage.getItem(AUDIOBOOK_RESUME_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const out: ResumeMap = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof key === "string" && key.length > 0 && value === true) out[key] = true;
        }
        return out;
    } catch {
        return {};
    }
}

function writeMap(map: ResumeMap, storage: Storage | undefined = typeof localStorage === "undefined" ? undefined : localStorage): void {
    if (!storage) return;
    try {
        const keys = Object.keys(map);
        if (keys.length === 0) storage.removeItem(AUDIOBOOK_RESUME_STORAGE_KEY);
        else storage.setItem(AUDIOBOOK_RESUME_STORAGE_KEY, JSON.stringify(map));
    } catch {
        // Storage unavailable: the reader simply opens normally next time.
    }
}

export function shouldResumeAudiobook(bookId: string | undefined | null): boolean {
    if (!bookId) return false;
    return readMap()[bookId] === true;
}

export function rememberAudiobookResume(bookId: string | undefined | null, enabled: boolean): void {
    if (!bookId) return;
    const map = readMap();
    if (enabled) {
        if (map[bookId]) return;
        map[bookId] = true;
        // Keep the preference list bounded without dropping the current book.
        const keys = Object.keys(map);
        if (keys.length > 100) {
            for (const key of keys.slice(0, keys.length - 100)) delete map[key];
        }
        writeMap(map);
        return;
    }
    if (!map[bookId]) return;
    delete map[bookId];
    writeMap(map);
}
