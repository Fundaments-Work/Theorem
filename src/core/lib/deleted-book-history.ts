/**
 * Device-local history of book deletions, kept after the 90-day tombstone
 * expires. Mirrors `src-tauri/src/database/deleted_book_history.rs`.
 *
 * An offline peer can come back after the tombstone expires with `book:`,
 * `anno:` or `cover:` entries for a deleted book. Without the deletion time
 * those look identical to children legitimately arriving before their book, so
 * this history supplies the cutoff: entries stamped at or before the deletion
 * are stale, while edits made after it (and books imported again after it) are
 * accepted. Never synced or provisioned.
 */

import type { DeletionTombstone } from "../types";
import { isTauri } from "./env";
import { sqliteGetKv, sqliteSetKv } from "./sqlite-storage";

export const DELETED_BOOK_HISTORY_KEY = "theorem_deleted_book_history";
const LOCAL_STORAGE_KEY = `theorem:${DELETED_BOOK_HISTORY_KEY}`;

export interface DeletedBookHistory {
    version: 1;
    byId: Record<string, number>;
    byHash: Record<string, number>;
}

function emptyHistory(): DeletedBookHistory {
    return { version: 1, byId: {}, byHash: {} };
}

export function parseDeletedBookHistory(raw: string | null | undefined): DeletedBookHistory {
    if (!raw) return emptyHistory();
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") return emptyHistory();
        const history = emptyHistory();
        if (parsed.byId && typeof parsed.byId === "object") {
            for (const [id, at] of Object.entries(parsed.byId)) {
                if (typeof at === "number" && Number.isFinite(at) && at > 0 && at !== Number.MAX_SAFE_INTEGER) {
                    history.byId[id.toLowerCase()] = Math.max(history.byId[id.toLowerCase()] ?? 0, at);
                }
            }
        }
        if (parsed.byHash && typeof parsed.byHash === "object") {
            for (const [hash, at] of Object.entries(parsed.byHash)) {
                if (typeof at === "number" && Number.isFinite(at) && at > 0 && at !== Number.MAX_SAFE_INTEGER) {
                    history.byHash[hash.toLowerCase()] = Math.max(history.byHash[hash.toLowerCase()] ?? 0, at);
                }
            }
        }
        return history;
    } catch {
        return emptyHistory();
    }
}

export async function loadDeletedBookHistory(): Promise<DeletedBookHistory> {
    if (isTauri()) {
        try {
            return parseDeletedBookHistory(await sqliteGetKv(DELETED_BOOK_HISTORY_KEY));
        } catch {
            return emptyHistory();
        }
    }
    try {
        return parseDeletedBookHistory(globalThis.localStorage?.getItem(LOCAL_STORAGE_KEY));
    } catch {
        return emptyHistory();
    }
}

export async function saveDeletedBookHistory(history: DeletedBookHistory): Promise<void> {
    const raw = JSON.stringify(history);
    if (isTauri()) {
        await sqliteSetKv(DELETED_BOOK_HISTORY_KEY, raw);
        return;
    }
    try {
        globalThis.localStorage?.setItem(LOCAL_STORAGE_KEY, raw);
    } catch {
        // Storage full or unavailable: this device simply remembers fewer deletions.
    }
}

/** Records book deletions into `history`; returns true when it changed. */
export function mergeDeletedBookTombstones(
    history: DeletedBookHistory,
    tombstones: Array<DeletionTombstone | Record<string, unknown>>,
): boolean {
    let changed = false;
    for (const ts of tombstones) {
        if (!ts) continue;
        const record = ts as Record<string, unknown>;
        if (record.entityType !== "book") continue;
        const id = record.entityId ?? record.id;
        if (typeof id !== "string" || !id) continue;
        const at = epochOfDeletedAt(record.deletedAt);
        if (at === null) continue;
        const key = id.toLowerCase();
        if ((history.byId[key] ?? 0) < at) {
            history.byId[key] = at;
            changed = true;
        }
        if (typeof record.contentHash === "string" && record.contentHash) {
            const hash = record.contentHash.toLowerCase();
            if ((history.byHash[hash] ?? 0) < at) {
                history.byHash[hash] = at;
                changed = true;
            }
        }
    }
    return changed;
}

function epochOfDeletedAt(value: unknown): number | null {
    if (typeof value === "number" && Number.isFinite(value) && value > 0 && value !== Number.MAX_SAFE_INTEGER) {
        return value;
    }
    if (typeof value !== "string" || !value) return null;
    if (/^\d+$/.test(value)) {
        const at = Number(value);
        return Number.isSafeInteger(at) && at > 0 ? at : null;
    }
    const at = Date.parse(value);
    return Number.isFinite(at) && at > 0 ? at : null;
}

function epochOf(value: unknown): number | null {
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value) {
        const at = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
        return Number.isFinite(at) ? at : null;
    }
    return null;
}

export function deletedBookCutoff(
    history: DeletedBookHistory,
    bookId: string,
    contentHash?: string | null,
): number | null {
    let cutoff = history.byId[bookId.toLowerCase()] ?? null;
    if (contentHash) {
        const hashAt = history.byHash[contentHash.toLowerCase()] ?? null;
        if (hashAt !== null) cutoff = cutoff === null ? hashAt : Math.max(cutoff, hashAt);
    }
    return cutoff;
}

/** Stamps from deleted or unstamped entries are treated as stale. */
export function predatesDeletedBook(stamp: unknown, cutoff: number): boolean {
    return (epochOf(stamp) ?? Number.NEGATIVE_INFINITY) <= cutoff;
}

function filterList(
    raw: string | undefined,
    keep: (item: Record<string, unknown>) => boolean,
): string | undefined {
    if (!raw) return raw;
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return raw;
        const kept = parsed.filter((item) => !item || typeof item !== "object" || keep(item));
        return kept.length === parsed.length ? raw : JSON.stringify(kept);
    } catch {
        return raw;
    }
}

/** Whether an incoming book predates a deletion of the same id or content hash. */
export function isStaleDeletedBook(
    history: DeletedBookHistory,
    book: Record<string, unknown>,
    addedAfterCutoff?: (bookId: string, cutoff: number) => boolean,
): boolean {
    const id = typeof book.id === "string" ? book.id : "";
    if (!id) return false;
    const cutoff = deletedBookCutoff(history, id, typeof book.contentHash === "string" ? book.contentHash : null);
    if (cutoff === null) return false;
    if (addedAfterCutoff?.(id, cutoff)) return false;
    const addedAt = epochOf(book.addedAt);
    return !(addedAt !== null && addedAt > cutoff);
}

/** Whether an annotation or cover of `bookId` predates a deletion of its book. */
export function isStaleDeletedChild(
    history: DeletedBookHistory,
    bookId: string,
    stamp: unknown,
    addedAfterCutoff?: (bookId: string, cutoff: number) => boolean,
): boolean {
    if (!bookId) return false;
    const cutoff = deletedBookCutoff(history, bookId);
    if (cutoff === null) return false;
    if (addedAfterCutoff?.(bookId, cutoff)) return false;
    return predatesDeletedBook(stamp, cutoff);
}

/**
 * Drops entries of books deleted on this device (even after tombstone expiry),
 * keeping post-deletion edits and re-imports. Returns the filtered map, or the
 * original when nothing was dropped.
 */
export function filterStaleDeletedBookEntries(
    history: DeletedBookHistory,
    entries: Record<string, string>,
    addedAfterCutoff?: (bookId: string, cutoff: number) => boolean,
): Record<string, string> {
    if (Object.keys(history.byId).length === 0 && Object.keys(history.byHash).length === 0) {
        return entries;
    }
    const isStaleBook = (book: Record<string, unknown>): boolean =>
        isStaleDeletedBook(history, book, addedAfterCutoff);
    const isStaleChild = (child: Record<string, unknown>): boolean =>
        isStaleDeletedChild(
            history,
            typeof child.bookId === "string" ? child.bookId : typeof child.book_id === "string" ? child.book_id : "",
            epochOf(child.updatedAt) ?? epochOf(child.createdAt),
            addedAfterCutoff,
        );

    const result: Record<string, string> = {};
    let changed = false;
    for (const [key, raw] of Object.entries(entries)) {
        if (key.startsWith("book:") && key !== "books") {
            try {
                const book = JSON.parse(raw);
                if (book && typeof book === "object" && isStaleBook(book)) {
                    changed = true;
                    continue;
                }
            } catch { /* leave malformed entries to the existing handlers */ }
        } else if (key === "books" || key === "annotations") {
            const filtered = filterList(raw, key === "books" ? isStaleBook : isStaleChild);
            if (filtered !== raw) {
                changed = true;
                result[key] = filtered ?? "[]";
                continue;
            }
        } else if (key.startsWith("anno:") || key.startsWith("annotation:")) {
            try {
                const child = JSON.parse(raw);
                if (child && typeof child === "object" && isStaleChild(child)) {
                    changed = true;
                    continue;
                }
            } catch { /* leave malformed entries to the existing handlers */ }
        } else if (key.startsWith("cover:")) {
            try {
                const cover = JSON.parse(raw);
                if (cover && typeof cover === "object") {
                    const id = key.slice("cover:".length);
                    if (isStaleDeletedChild(history, id, epochOf(cover.updatedAt), addedAfterCutoff)) {
                        changed = true;
                        continue;
                    }
                }
            } catch { /* leave malformed entries to the existing handlers */ }
        }
        result[key] = raw;
    }
    return changed ? result : entries;
}
