import type { DeletionTombstone } from "../types";

/**
 * `deletedAt` is written as an ISO date. Some Cloud Sync clients sent epoch
 * milliseconds, as a number or in a string; those read as the date they mean.
 * Anything else is returned as it is.
 */
export function isoDeletedAt(value: unknown): unknown {
    const ms = typeof value === "number"
        ? value
        : typeof value === "string" && /^\d{11,}$/.test(value) ? Number(value) : NaN;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

/** A stored or received record with its date and entity type in the form used here. */
export function normalizeTombstone(tombstone: DeletionTombstone): DeletionTombstone {
    const deletedAt = isoDeletedAt(tombstone.deletedAt) as string;
    // Deletions read from a sync document name a feed after its key prefix.
    const entityType = (tombstone.entityType as string) === "rss_feed" ? "feed" : tombstone.entityType;
    return deletedAt === tombstone.deletedAt && entityType === tombstone.entityType
        ? tombstone
        : { ...tombstone, entityType, deletedAt };
}
