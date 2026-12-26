use std::collections::HashMap;

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub const BOOK_KEY_PREFIX: &str = "book:";
pub const COVER_KEY_PREFIX: &str = "cover:";
pub const ANNO_KEY_PREFIX: &str = "anno:";
pub const ANNOS_KEY_PREFIX: &str = "annos:";
pub const COLLECTION_KEY_PREFIX: &str = "collection:";
pub const TOMBSTONE_KEY_PREFIX: &str = "tomb:";
pub const VOCAB_KEY_PREFIX: &str = "vocab:";
pub const RSS_FEED_KEY_PREFIX: &str = "rss_feed:";
pub const RSS_ARTICLE_KEY_PREFIX: &str = "rss_article:";
pub const SETTINGS_KEY: &str = "settings";
pub const READING_STATS_KEY: &str = "reading_stats";

pub const PROVISION_BATCH_MAX: usize = 400;
pub const INLINE_COVER_MAX_CHARS: usize = 16_384;
pub const MAX_COVER_DATA_URL_CHARS: usize = 8_000_000;

/// Device-local fields stripped from synced `book:{id}` payloads.
const DEVICE_LOCAL_BOOK_FIELDS: &[&str] = &[
    "filePath",
    "storagePath",
    "locations",
    "syncedWithoutFile",
    "sourceFolders",
];

/// Keys of items deleted across devices when another device deletes them.
pub fn is_deletable_key(key: &str) -> bool {
    [
        BOOK_KEY_PREFIX,
        ANNO_KEY_PREFIX,
        "annotation:",
        COLLECTION_KEY_PREFIX,
        RSS_ARTICLE_KEY_PREFIX,
        RSS_FEED_KEY_PREFIX,
        VOCAB_KEY_PREFIX,
        "vocabulary:",
    ]
    .iter()
    .any(|prefix| key.starts_with(prefix))
}

/// Compact, deterministic SHA-256 fingerprint (`<byte_len>:<hex16>`) for
/// provisioning diffing and echo suppression without storing large payloads twice.
pub fn content_fingerprint(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let short = hex::encode(&digest[..8]);
    format!("{}:{short}", value.len())
}

/// Clamps a local/client millisecond timestamp against an authoritative server
/// `Date` timestamp so badly skewed client clocks cannot poison LWW merges.
pub fn clamp_timestamp_ms(local_ms: i64, server_now_ms: i64, max_future_skew_ms: i64) -> i64 {
    let ceiling = server_now_ms.saturating_add(max_future_skew_ms.max(0));
    local_ms.min(ceiling)
}

/// Whether `coverPath` is small enough to inline on a `book:{id}` entry for
/// legacy peers.
pub fn is_inline_cover(cover_path: Option<&str>) -> bool {
    matches!(
        cover_path,
        Some(s) if s.starts_with("data:") && s.len() < INLINE_COVER_MAX_CHARS
    )
}

/// Whether a book requires a separate `cover:{id}` sync entry.
pub fn needs_cover_entry(cover_path: Option<&str>, cover_updated_at: Option<&str>) -> bool {
    cover_updated_at.is_some_and(|s| !s.is_empty())
        || cover_path.is_some_and(|s| !s.is_empty() && !is_inline_cover(Some(s)))
}

/// Strips device-local fields from a `Book` JSON object before syncing.
pub fn strip_device_local_book_fields(book: &mut Value) {
    let Some(obj) = book.as_object_mut() else {
        return;
    };
    for field in DEVICE_LOCAL_BOOK_FIELDS {
        obj.remove(*field);
    }
    if let Some(audio_track) = obj.get_mut("audioTrack").and_then(Value::as_object_mut) {
        audio_track.remove("filePath");
    }
    let keep_inline = is_inline_cover(obj.get("coverPath").and_then(Value::as_str));
    if !keep_inline {
        obj.remove("coverPath");
    }
}

/// Serializes a `Book` JSON object for sync entries with all device-local
/// paths stripped.
pub fn serialize_book_for_sync(book: &Value) -> Result<String, serde_json::Error> {
    let mut cloned = book.clone();
    strip_device_local_book_fields(&mut cloned);
    serde_json::to_string(&cloned)
}

/// Builds a `cover:{bookId}` JSON entry payload.
pub fn build_cover_entry_json(
    book_id: &str,
    data_url: &str,
    updated_at: Option<&str>,
    removed: bool,
) -> Option<String> {
    if book_id.is_empty()
        || !data_url.starts_with("data:image/")
        || data_url.len() > MAX_COVER_DATA_URL_CHARS
    {
        return None;
    }
    let mut map = Map::new();
    map.insert("id".to_string(), Value::String(book_id.to_string()));
    map.insert("dataUrl".to_string(), Value::String(data_url.to_string()));
    if let Some(ts) = updated_at.filter(|s| !s.is_empty()) {
        map.insert("updatedAt".to_string(), Value::String(ts.to_string()));
    }
    if removed {
        map.insert("removed".to_string(), Value::Bool(true));
    }
    serde_json::to_string(&Value::Object(map)).ok()
}

/// The annotation id of an `anno:{bookId}:{annotationId}` key. The book id of an
/// article's annotation is `rss:{articleId}`.
pub fn annotation_id_of(key: &str) -> Option<&str> {
    let rest = key.strip_prefix(ANNO_KEY_PREFIX)?;
    let id = match rest.strip_prefix("rss:") {
        Some(article) => article.rsplit_once(':')?.1,
        None => rest.split_once(':')?.1,
    };
    (!id.is_empty()).then_some(id)
}

/// Extracts the `bookId` from an `anno:{bookId}:{annotationId}` key.
pub fn annotation_book_of(key: &str) -> Option<&str> {
    let rest = key.strip_prefix(ANNO_KEY_PREFIX)?;
    let (book_id, _) = rest.split_once(':')?;
    (!book_id.is_empty()).then_some(book_id)
}

/// Stable-sorts annotation JSON values by `bookId` (`"global"` when absent/empty),
/// keeping each book's annotations in their existing relative order.
pub fn annotations_by_book(annotations: Vec<Value>) -> Vec<Value> {
    let mut indexed: Vec<(String, usize, Value)> = annotations
        .into_iter()
        .enumerate()
        .map(|(idx, val)| {
            let book = val
                .get("bookId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("global")
                .to_string();
            (book, idx, val)
        })
        .collect();
    indexed.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    indexed.into_iter().map(|(_, _, val)| val).collect()
}

/// Splits provisioning entries into batches of at most `max_batch`, keeping
/// adjacent `anno:{bookId}:...` entries in one batch when they fit.
pub fn provision_batches<T>(entries: Vec<(String, T)>, max_batch: usize) -> Vec<Vec<(String, T)>> {
    let max_batch = max_batch.max(1);
    let mut batches: Vec<Vec<(String, T)>> = Vec::new();
    let mut current: Vec<(String, T)> = Vec::new();

    let mut iter = entries.into_iter().peekable();
    while let Some(first) = iter.next() {
        let mut group = vec![first];
        if let Some(book) = annotation_book_of(&group[0].0).map(str::to_string) {
            while let Some(next) = iter.peek() {
                if annotation_book_of(&next.0) == Some(book.as_str()) {
                    if let Some(item) = iter.next() {
                        group.push(item);
                    }
                } else {
                    break;
                }
            }
        }
        while !group.is_empty() {
            let take = group.len().min(max_batch);
            let part: Vec<(String, T)> = group.drain(..take).collect();
            if !current.is_empty() && current.len() + part.len() > max_batch {
                batches.push(std::mem::take(&mut current));
            }
            current.extend(part);
        }
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

/// Filters `(key, value, marker)` items against a known `key -> content_fingerprint` map,
/// returning only entries whose marker changed since the last sync write.
pub fn filter_changed_entries(
    candidates: Vec<(String, String, String)>,
    known_hashes: &HashMap<String, String>,
) -> Vec<(String, String, String)> {
    candidates
        .into_iter()
        .filter(|(key, value, marker)| {
            // An entry that came from another device is known by its value: a
            // cover's marker holds this device's own path to the picture.
            known_hashes.get(key.as_str()).is_none_or(|known| {
                *known != content_fingerprint(marker) && *known != content_fingerprint(value)
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn annotation_ids_are_read_from_book_and_article_keys() {
        assert_eq!(annotation_id_of("anno:b1:a1"), Some("a1"));
        assert_eq!(annotation_id_of("anno:rss:article-9:a1"), Some("a1"));
        assert_eq!(annotation_id_of("anno:b1:"), None);
        assert_eq!(annotation_id_of("book:b1"), None);
    }

    #[test]
    fn local_source_folders_are_not_synced() {
        let book = json!({"id": "b1", "sourceFolders": ["/home/me/Books"]});
        assert!(!serialize_book_for_sync(&book).unwrap().contains("/home/me"));
    }

    #[test]
    fn strip_device_local_book_fields_preserves_hashes_and_drops_paths() {
        let book = json!({
            "id": "b1",
            "title": "Dune",
            "filePath": "/home/user/dune.epub",
            "storagePath": "book-cache/b1.book",
            "locations": "abc",
            "syncedWithoutFile": true,
            "blobHash": "deadbeef",
            "storeBookId": "store-1",
            "coverPath": format!("data:image/png;base64,{}", "A".repeat(20_000)),
            "audioTrack": {
                "filePath": "/home/user/dune.m4b",
                "currentPositionSec": 42
            }
        });
        let raw = serialize_book_for_sync(&book).unwrap();
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert!(parsed.get("filePath").is_none());
        assert!(parsed.get("storagePath").is_none());
        assert!(parsed.get("locations").is_none());
        assert!(parsed.get("syncedWithoutFile").is_none());
        assert!(parsed.get("coverPath").is_none());
        assert_eq!(parsed["blobHash"], "deadbeef");
        assert_eq!(parsed["storeBookId"], "store-1");
        assert!(parsed["audioTrack"].get("filePath").is_none());
        assert_eq!(parsed["audioTrack"]["currentPositionSec"], 42);
    }

    #[test]
    fn provision_batches_keeps_a_books_annotations_together() {
        let entries = vec![
            ("book:b1".to_string(), "1"),
            ("anno:b1:a1".to_string(), "2"),
            ("anno:b1:a2".to_string(), "3"),
            ("anno:b2:a3".to_string(), "4"),
        ];
        let batches = provision_batches(entries, 2);
        assert_eq!(batches.len(), 3);
        assert_eq!(batches[0].len(), 1); // book:b1
        assert_eq!(batches[1].len(), 2); // both b1 annotations together
        assert_eq!(batches[2].len(), 1); // b2 annotation
    }

    #[test]
    fn is_deletable_key_covers_all_entity_domains() {
        for key in [
            "book:1",
            "anno:b1:a1",
            "annotation:a1",
            "collection:c1",
            "rss_article:r1",
            "rss_feed:f1",
            "vocab:v1",
            "vocabulary:v1",
        ] {
            assert!(is_deletable_key(key), "expected deletable: {key}");
        }
        for key in ["settings", "reading_stats", "tomb:book:1", "cover:1"] {
            assert!(!is_deletable_key(key), "expected non-deletable: {key}");
        }
    }

    #[test]
    fn clamp_timestamp_bounds_future_clock_skew() {
        assert_eq!(clamp_timestamp_ms(2_000_000, 1_000_000, 60_000), 1_060_000);
        assert_eq!(clamp_timestamp_ms(950_000, 1_000_000, 60_000), 950_000);
    }

    #[test]
    fn filter_changed_entries_skips_unchanged_markers() {
        let mut known = HashMap::new();
        known.insert("book:1".to_string(), content_fingerprint("v1"));
        let filtered = filter_changed_entries(
            vec![
                ("book:1".to_string(), "v1".to_string(), "v1".to_string()),
                ("book:2".to_string(), "v2".to_string(), "v2".to_string()),
            ],
            &known,
        );
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].0, "book:2");
    }
}
