//! Device-local history of deleted books, kept after the 90-day tombstone
//! expires.
//!
//! Tombstones expire so old deletions do not accumulate forever, but an offline
//! peer can come back after that with an `anno:` or `cover:` entry of a book it
//! never saw deleted. Without the time of the deletion, that child entry is
//! indistinguishable from one that legitimately arrived before its `book:`
//! entry, and `ensure_book_row` would recreate an empty book row that the stale
//! `book:` copy then fills in. Recording only the deletion times locally (never
//! synced, never provisioned) lets the merge reject child entries stamped at or
//! before the deletion while still accepting real post-deletion edits.

use super::*;
use serde::{Deserialize, Serialize};

/// Not a syncable key (`is_syncable_kv_key` rejects it) and never provisioned.
pub const DELETED_BOOK_HISTORY_KEY: &str = "theorem_deleted_book_history";
const VERSION: u8 = 1;

#[derive(Default, Serialize, Deserialize)]
struct History {
    #[serde(default = "version")]
    version: u8,
    /// Lower-cased book id -> latest deletion time (epoch ms).
    #[serde(default)]
    by_id: HashMap<String, i64>,
    /// Lower-cased content hash -> latest deletion time (epoch ms).
    #[serde(default)]
    by_hash: HashMap<String, i64>,
}

fn version() -> u8 {
    VERSION
}

fn load(connection: &Connection) -> rusqlite::Result<History> {
    let Some(raw) = sqlite_get_kv_inner(connection, DELETED_BOOK_HISTORY_KEY)? else {
        return Ok(History::default());
    };
    Ok(serde_json::from_str::<History>(&raw).unwrap_or_default())
}

fn save(connection: &Connection, history: &History) -> rusqlite::Result<()> {
    let json = serde_json::to_string(history)
        .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?;
    sqlite_set_kv_inner(connection, DELETED_BOOK_HISTORY_KEY, &json)
}

/// Remembers when `book_id` (and optionally its content hash) was deleted.
/// An undated deletion (`i64::MAX`) is ignored: it is handled by the active
/// tombstone in the same merge and must not become a permanent cutoff.
pub fn record(
    connection: &Connection,
    book_id: &str,
    deleted_at: i64,
    content_hash: Option<&str>,
) -> rusqlite::Result<()> {
    if deleted_at <= 0 || deleted_at == i64::MAX || book_id.is_empty() {
        return Ok(());
    }
    let mut history = load(connection)?;
    let mut changed = false;
    let id = book_id.to_lowercase();
    let slot = history.by_id.entry(id).or_insert(i64::MIN);
    if deleted_at > *slot {
        *slot = deleted_at;
        changed = true;
    }
    if let Some(hash) = content_hash.filter(|h| !h.is_empty()) {
        let slot = history
            .by_hash
            .entry(hash.to_lowercase())
            .or_insert(i64::MIN);
        if deleted_at > *slot {
            *slot = deleted_at;
            changed = true;
        }
    }
    if changed {
        save(connection, &history)?;
    }
    Ok(())
}

/// When the book (or a book with its content hash) was last deleted locally.
pub fn cutoff(
    connection: &Connection,
    book_id: &str,
    content_hash: Option<&str>,
) -> rusqlite::Result<Option<i64>> {
    let history = load(connection)?;
    let mut at = history.by_id.get(&book_id.to_lowercase()).copied();
    if let Some(hash) = content_hash.filter(|h| !h.is_empty()) {
        if let Some(hash_at) = history.by_hash.get(&hash.to_lowercase()).copied() {
            at = Some(at.map_or(hash_at, |known| known.max(hash_at)));
        }
    }
    Ok(at)
}

/// True when a child entry stamped at `stamp` predates a deletion of the book.
/// An undated child is treated as stale, matching doc-deletion tombstones.
pub fn predates_deletion(stamp: Option<i64>, deleted_at: i64) -> bool {
    stamp.unwrap_or(i64::MIN) <= deleted_at
}
