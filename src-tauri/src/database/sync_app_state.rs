//! Merges synced collections, deletion records, settings and reading
//! statistics into the state the app itself loads (`zustand:theorem-library`
//! and `zustand:theorem-settings`), by the same rules as `sync-import.ts`.
//!
//! The running app merges the same entries into memory and writes that state
//! again. Doing it here too, in the merge's transaction, means nothing is lost
//! when the app closes before it wrote, that what is pushed right after a pull
//! already includes the pull, and that syncing from the CLI reaches the app.

use super::*;
use serde_json::{Map, Value};

const LIBRARY_KEY: &str = "zustand:theorem-library";
const SETTINGS_KEY: &str = "zustand:theorem-settings";
/// Settings of this device only (mirrors `mergeSettings`).
const DEVICE_LOCAL_SETTINGS: &[&str] = &[
    "deviceSync",
    "vault",
    "scanFolders",
    "cli",
    "_settingsUpdatedAt",
];
/// Deletion records expire after this long (mirrors `TOMBSTONE_TTL_MS`).
const TOMBSTONE_TTL_MS: i64 = 90 * 24 * 60 * 60 * 1000;
/// Days of reading activity the app keeps.
const ACTIVITY_DAYS: usize = 365;

/// Reads a stored store, lets `change` edit its `state`, and writes it back if
/// anything changed. A store that was never saved starts as `empty` (or is
/// left alone without one); one that cannot be read is left alone.
fn update_state(
    connection: &Connection,
    key: &str,
    empty: Option<Value>,
    change: impl FnOnce(&mut Map<String, Value>),
) -> rusqlite::Result<bool> {
    let mut envelope = match sqlite_get_kv_inner(connection, key)? {
        Some(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(envelope) => envelope,
            Err(e) => {
                log::warn!("[sync] {key} cannot be read, so synced changes were not added: {e}");
                return Ok(false);
            }
        },
        None => match empty {
            Some(empty) => empty,
            None => return Ok(false),
        },
    };
    let Some(state) = envelope.get_mut("state").and_then(Value::as_object_mut) else {
        return Ok(false);
    };
    let before = state.clone();
    change(state);
    if *state == before {
        return Ok(false);
    }
    sqlite_set_kv_inner(connection, key, &envelope.to_string())?;
    Ok(true)
}

fn iso(ms: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

/// `updatedAt`, or else `createdAt`; 0 when neither is known.
fn changed_at(item: &Value) -> i64 {
    parse_sync_date(item.get("updatedAt"))
        .or_else(|| parse_sync_date(item.get("createdAt")))
        .unwrap_or(0)
}

fn tombstone_key(tombstone: &Value) -> Option<(&str, &str)> {
    let kind = tombstone.get("entityType")?.as_str()?;
    let id = tombstone
        .get("entityId")
        .or_else(|| tombstone.get("id"))?
        .as_str()?;
    (!kind.is_empty() && !id.is_empty()).then_some((kind, id))
}

/// The union of two lists of deletion records, without expired ones.
fn merge_tombstones(existing: &[Value], incoming: &[Value]) -> Vec<Value> {
    let cutoff = chrono::Utc::now().timestamp_millis() - TOMBSTONE_TTL_MS;
    let mut order: Vec<(String, String)> = Vec::new();
    let mut kept: HashMap<(String, String), (i64, Value)> = HashMap::new();
    for tombstone in existing.iter().chain(incoming) {
        let Some((kind, id)) = tombstone_key(tombstone) else {
            continue;
        };
        let Some(at) = parse_sync_date(tombstone.get("deletedAt")).filter(|at| *at >= cutoff)
        else {
            continue;
        };
        let key = (kind.to_string(), id.to_string());
        if let Some((known_at, _)) = kept.get(&key) {
            // A book can leave a shelf, return and leave again: the last
            // removal counts. Other items are deleted once.
            let replaces = if kind == "collection_book" {
                at > *known_at
            } else {
                at < *known_at
            };
            if !replaces {
                continue;
            }
        } else {
            order.push(key.clone());
        }
        let mut record = tombstone.clone();
        if let Some(record) = record.as_object_mut() {
            if !record.get("deletedAt").is_some_and(Value::is_string) {
                record.insert("deletedAt".into(), serde_json::json!(iso(at)));
            }
            record.insert("entityId".into(), serde_json::json!(id));
            record.remove("id");
        }
        kept.insert(key, (at, record));
    }
    order
        .iter()
        .filter_map(|key| kept.remove(key).map(|(_, record)| record))
        .collect()
}

/// Merges `incoming` shelves into `existing` (see `mergeCollections`).
fn merge_collections(existing: &[Value], incoming: &[Value], tombstones: &[Value]) -> Vec<Value> {
    let mut deleted: HashSet<&str> = HashSet::new();
    let mut deleted_books: HashSet<&str> = HashSet::new();
    let mut removed: HashMap<&str, i64> = HashMap::new();
    for tombstone in tombstones {
        match tombstone_key(tombstone) {
            Some(("collection", id)) => {
                deleted.insert(id);
            }
            Some(("book", id)) => {
                deleted_books.insert(id);
            }
            Some(("collection_book", id)) => {
                let at = parse_sync_date(tombstone.get("deletedAt")).unwrap_or(0);
                removed
                    .entry(id)
                    .and_modify(|known| *known = at.max(*known))
                    .or_insert(at);
            }
            _ => {}
        }
    }
    // The books one copy of a shelf still holds: a removal counts against a
    // copy that is not newer than it.
    let books_of = |shelf: &Value| -> Vec<Value> {
        let shelf_id = shelf.get("id").and_then(Value::as_str).unwrap_or("");
        let at = changed_at(shelf);
        shelf
            .get("bookIds")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|book| {
                book.as_str().is_some_and(|book| {
                    !deleted_books.contains(book)
                        && removed
                            .get(format!("{shelf_id}:{book}").as_str())
                            .is_none_or(|removed_at| *removed_at < at)
                })
            })
            .cloned()
            .collect()
    };

    let mut merged: Vec<Value> = Vec::new();
    for shelf in existing.iter().chain(incoming) {
        let Some(id) = shelf.get("id").and_then(Value::as_str) else {
            continue;
        };
        if deleted.contains(id) {
            continue;
        }
        let mut shelf = shelf.clone();
        let books = books_of(&shelf);
        if shelf.get("bookIds").and_then(Value::as_array) != Some(&books) {
            shelf["bookIds"] = Value::Array(books);
        }
        let Some(local) = merged
            .iter_mut()
            .find(|known| known.get("id") == shelf.get("id"))
        else {
            merged.push(shelf);
            continue;
        };
        let newer = changed_at(&shelf) > changed_at(local);
        let mut books = local["bookIds"].as_array().cloned().unwrap_or_default();
        for book in shelf["bookIds"].as_array().into_iter().flatten() {
            if !books.contains(book) {
                books.push(book.clone());
            }
        }
        if newer {
            let description = local.get("description").cloned();
            *local = shelf;
            if let (true, Some(description)) = (
                local.get("description").is_none_or(Value::is_null),
                description,
            ) {
                local["description"] = description;
            }
        } else if local.get("description").is_none_or(Value::is_null) {
            if let Some(description) = shelf.get("description") {
                local["description"] = description.clone();
            }
        }
        if local
            .get("smartRules")
            .is_some_and(|rules| !rules.is_null())
        {
            books.clear();
        }
        local["bookIds"] = Value::Array(books);
    }
    merged
}

/// Adds synced shelves and deletion records to the stored library state.
pub(super) fn merge_library_state(
    connection: &Connection,
    collections: &[Value],
    tombstones: &[Value],
) -> rusqlite::Result<bool> {
    let collections: Vec<Value> = collections
        .iter()
        .filter(|c| {
            c.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty())
                && c.get("name").is_some_and(Value::is_string)
        })
        .cloned()
        .collect();
    let tombstones = merge_tombstones(&[], tombstones);
    if collections.is_empty() && tombstones.is_empty() {
        return Ok(false);
    }
    let empty = serde_json::json!({
        "state": { "books": [], "annotations": [], "collections": [], "deletionTombstones": [] },
        // The library store's version since 1.6.0 (`libraryStore.ts`).
        "version": 11,
    });
    update_state(connection, LIBRARY_KEY, Some(empty), |state| {
        let list = |state: &Map<String, Value>, field: &str| -> Vec<Value> {
            state
                .get(field)
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        };
        let merged_tombstones = merge_tombstones(&list(state, "deletionTombstones"), &tombstones);
        let merged_collections = merge_collections(
            &list(state, "collections"),
            &collections,
            &merged_tombstones,
        );
        if !tombstones.is_empty() {
            state.insert("deletionTombstones".into(), merged_tombstones.into());
        }
        state.insert("collections".into(), merged_collections.into());
    })
}

/// Adds synced settings to the stored ones: the newer side wins, the other
/// only fills what is missing.
pub(super) fn merge_settings_state(
    connection: &Connection,
    incoming: &Value,
) -> rusqlite::Result<bool> {
    let Some(incoming) = incoming.as_object() else {
        return Ok(false);
    };
    let remote_at = parse_sync_date(incoming.get("_settingsUpdatedAt")).unwrap_or(0);
    update_state(connection, SETTINGS_KEY, None, |state| {
        let newer = remote_at > parse_sync_date(state.get("settingsLastModifiedAt")).unwrap_or(0);
        let Some(settings) = state.get_mut("settings").and_then(Value::as_object_mut) else {
            return;
        };
        for (name, value) in incoming {
            if DEVICE_LOCAL_SETTINGS.contains(&name.as_str()) {
                continue;
            }
            if newer || !settings.contains_key(name) {
                settings.insert(name.clone(), value.clone());
            }
        }
        if newer {
            if let Some(at) = iso(remote_at) {
                state.insert("settingsLastModifiedAt".into(), at.into());
            }
        }
    })
}

fn larger(local: Option<&Value>, incoming: Option<&Value>) -> Option<Value> {
    let number = |value: Option<&Value>| value.and_then(Value::as_f64);
    match (number(local), number(incoming)) {
        (Some(a), Some(b)) if b > a => incoming.cloned(),
        (None, Some(_)) => incoming.cloned(),
        _ => local.cloned(),
    }
}

fn merge_activity(local: Option<&Value>, incoming: Option<&Value>) -> Vec<Value> {
    let mut days: std::collections::BTreeMap<String, Value> = std::collections::BTreeMap::new();
    for day in [local, incoming]
        .into_iter()
        .flatten()
        .filter_map(Value::as_array)
        .flatten()
    {
        let Some(date) = day.get("date").and_then(Value::as_str) else {
            continue;
        };
        let Some(known) = days.get_mut(date) else {
            days.insert(date.to_string(), day.clone());
            continue;
        };
        if let Some(minutes) = larger(known.get("minutes"), day.get("minutes")) {
            known["minutes"] = minutes;
        }
        let mut books = known
            .get("booksRead")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for book in day
            .get("booksRead")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if !books.contains(book) {
                books.push(book.clone());
            }
        }
        known["booksRead"] = Value::Array(books);
    }
    let skip = days.len().saturating_sub(ACTIVITY_DAYS);
    days.into_values().skip(skip).collect()
}

/// The reading rhythm of both devices; the local one if the incoming one
/// cannot be read (a newer app's format).
fn merge_rhythm(local: Option<&Value>, incoming: Option<&Value>) -> Option<Value> {
    let incoming = incoming.filter(|value| !value.is_null())?;
    let state = match local.filter(|value| !value.is_null()) {
        Some(local) => Some(serde_json::from_value(local.clone()).ok()?),
        None => None,
    };
    let request = theorem_core::reading_rhythm::RhythmRequest {
        today: chrono::Local::now()
            .format("%Y-%m-%d")
            .to_string()
            .into_boxed_str(),
        state,
        incoming: Some(serde_json::from_value(incoming.clone()).ok()?),
        goal: None,
        reading: None,
        legacy_activity: Vec::new(),
    };
    let progress = theorem_core::reading_rhythm::evaluate(request).ok()?;
    serde_json::to_value(progress.state).ok()
}

/// Adds synced reading statistics to the stored ones (see `mergeReadingStats`).
/// The app works out the current streak from the days when it starts.
pub(super) fn merge_stats_state(
    connection: &Connection,
    incoming: &Value,
) -> rusqlite::Result<bool> {
    let Some(incoming) = incoming.as_object() else {
        return Ok(false);
    };
    update_state(connection, SETTINGS_KEY, None, |state| {
        let Some(stats) = state.get_mut("stats").and_then(Value::as_object_mut) else {
            return;
        };
        for field in [
            "totalReadingTime",
            "booksCompleted",
            "averageReadingSpeed",
            "longestStreak",
            "dailyGoal",
            "yearlyBookGoal",
            "booksReadThisYear",
        ] {
            if let Some(value) = larger(stats.get(field), incoming.get(field)) {
                stats.insert(field.into(), value);
            }
        }
        for field in [
            "lastReadDate",
            "lastGoalNotifiedDate",
            "lastDailyReminderDate",
        ] {
            let date = |value: Option<&Value>| value.and_then(Value::as_str).map(str::to_string);
            if let Some(latest) = date(stats.get(field)).max(date(incoming.get(field))) {
                stats.insert(field.into(), latest.into());
            }
        }
        if incoming.get("dailyActivity").is_some_and(Value::is_array) {
            let days = merge_activity(stats.get("dailyActivity"), incoming.get("dailyActivity"));
            stats.insert("dailyActivity".into(), days.into());
        }
        if let Some(rhythm) = merge_rhythm(stats.get("rhythm"), incoming.get("rhythm")) {
            stats.insert("rhythm".into(), rhythm);
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::test_support::*;
    use serde_json::json;

    fn merge(conn: &Connection, entries: &[(&str, Value)]) -> SyncMergeResult {
        let entries = entries
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect();
        sqlite_merge_sync_entries_inner(conn, entries).unwrap()
    }

    fn state(conn: &Connection, key: &str) -> Value {
        let raw = sqlite_get_kv_inner(conn, key).unwrap().unwrap();
        serde_json::from_str::<Value>(&raw).unwrap()["state"].clone()
    }

    fn save_state(conn: &Connection, key: &str, state: Value) {
        sqlite_set_kv_inner(
            conn,
            key,
            &json!({"state": state, "version": 1}).to_string(),
        )
        .unwrap();
    }

    /// Minutes from now, as the app stamps its records.
    fn at(minutes: i64) -> String {
        iso(chrono::Utc::now().timestamp_millis() + minutes * 60_000).unwrap()
    }

    #[test]
    fn synced_shelves_and_deletions_reach_the_library_the_app_loads() {
        let conn = setup_db();
        save_state(
            &conn,
            LIBRARY_KEY,
            json!({
                "collections": [
                    {"id": "mine", "name": "Mine", "bookIds": ["b1"], "createdAt": at(-60)},
                    {"id": "gone", "name": "Gone", "bookIds": [], "createdAt": at(-60)},
                ],
                "deletionTombstones": [],
                "recentBooksCache": ["kept"],
            }),
        );
        merge(
            &conn,
            &[
                (
                    "collection:theirs",
                    json!({"id": "theirs", "name": "Theirs", "bookIds": ["b2"], "createdAt": at(-5)}),
                ),
                (
                    "tomb:collection:gone",
                    json!({"entityId": "gone", "entityType": "collection", "deletedAt": at(-1)}),
                ),
            ],
        );
        let library = state(&conn, LIBRARY_KEY);
        let ids: Vec<&str> = library["collections"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["mine", "theirs"]);
        assert_eq!(library["deletionTombstones"][0]["entityId"], "gone");
        assert_eq!(library["recentBooksCache"], json!(["kept"]));
        assert!(collect_sqlite_sync_entries_inner(&conn, false)
            .unwrap()
            .iter()
            .any(|entry| entry.key == "tomb:collection:gone"));
    }

    #[test]
    fn a_library_never_saved_is_created() {
        let conn = setup_db();
        merge(
            &conn,
            &[(
                "collection:c1",
                json!({"id": "c1", "name": "New", "bookIds": []}),
            )],
        );
        assert_eq!(state(&conn, LIBRARY_KEY)["collections"][0]["name"], "New");
    }

    #[test]
    fn a_removed_book_does_not_return_to_a_shelf_edited_later() {
        let shelf = |books: Value, updated: i64| json!({"id": "c", "name": "C", "bookIds": books, "createdAt": at(-90), "updatedAt": at(updated)});
        let removal =
            json!({"entityId": "c:b1", "entityType": "collection_book", "deletedAt": at(-30)});
        // Removed here, then renamed here; the peer still has the old list.
        let merged = merge_collections(
            &[shelf(json!(["b2"]), -10)],
            &[shelf(json!(["b1", "b2", "b3"]), -60)],
            std::slice::from_ref(&removal),
        );
        assert_eq!(merged[0]["bookIds"], json!(["b2", "b3"]));
        // Added again after the removal: it stays.
        let merged = merge_collections(
            &[shelf(json!(["b2"]), -20)],
            &[shelf(json!(["b1"]), -5)],
            &[removal],
        );
        assert_eq!(merged[0]["bookIds"], json!(["b2", "b1"]));
    }

    #[test]
    fn the_newer_settings_win_and_device_settings_stay() {
        let conn = setup_db();
        save_state(
            &conn,
            SETTINGS_KEY,
            json!({
                "settings": {"theme": "light", "vault": {"path": "/mine"}, "scanFolders": ["/mine"]},
                "settingsLastModifiedAt": at(-60),
                "stats": {},
            }),
        );
        let newer = at(-5);
        merge(
            &conn,
            &[(
                "settings",
                json!({"theme": "sepia", "vault": {"path": "/theirs"}, "scanFolders": [], "_settingsUpdatedAt": newer}),
            )],
        );
        let stored = state(&conn, SETTINGS_KEY);
        assert_eq!(
            stored["settings"],
            json!({"theme": "sepia", "vault": {"path": "/mine"}, "scanFolders": ["/mine"]})
        );
        assert_eq!(stored["settingsLastModifiedAt"], newer.as_str());

        merge(
            &conn,
            &[(
                "settings",
                json!({"theme": "dark", "_settingsUpdatedAt": at(-30)}),
            )],
        );
        assert_eq!(state(&conn, SETTINGS_KEY)["settings"]["theme"], "sepia");
    }

    #[test]
    fn statistics_of_both_devices_are_kept_even_with_an_unknown_rhythm() {
        let conn = setup_db();
        save_state(
            &conn,
            SETTINGS_KEY,
            json!({
                "settings": {},
                "stats": {
                    "totalReadingTime": 50, "booksCompleted": 3,
                    "dailyActivity": [{"date": "2026-12-01", "minutes": 10, "booksRead": ["a"]}],
                },
            }),
        );
        merge(
            &conn,
            &[(
                "reading_stats",
                json!({
                    "totalReadingTime": 80, "booksCompleted": 1, "rhythm": {"version": 99},
                    "dailyActivity": [
                        {"date": "2026-12-01", "minutes": 25, "booksRead": ["b"]},
                        {"date": "2026-12-02", "minutes": 5, "booksRead": []},
                    ],
                }),
            )],
        );
        let stats = &state(&conn, SETTINGS_KEY)["stats"];
        assert_eq!(stats["totalReadingTime"], 80);
        assert_eq!(stats["booksCompleted"], 3);
        assert_eq!(
            stats["dailyActivity"],
            json!([
                {"date": "2026-12-01", "minutes": 25, "booksRead": ["a", "b"]},
                {"date": "2026-12-02", "minutes": 5, "booksRead": []},
            ])
        );
        assert!(stats.get("rhythm").is_none());
    }

    #[test]
    fn an_unreadable_library_is_left_alone() {
        let conn = setup_db();
        sqlite_set_kv_inner(&conn, LIBRARY_KEY, "{broken").unwrap();
        merge(
            &conn,
            &[("collection:c1", json!({"id": "c1", "name": "New"}))],
        );
        assert_eq!(
            sqlite_get_kv_inner(&conn, LIBRARY_KEY).unwrap().as_deref(),
            Some("{broken")
        );
    }
}
