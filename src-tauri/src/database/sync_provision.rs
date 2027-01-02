//! SQLite-backed sync provisioning and state tracking.
//!
//! Reads canonical domain state directly from SQLite so desktop GUI, Android,
//! and headless CLI (`theorem sync`) share one deterministic provisioning engine
//! built on `theorem_sync_core::sync_engine`.

use super::*;
use theorem_sync_core::sync_engine;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvisionCandidate {
    pub key: String,
    pub value: String,
    pub marker: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqliteTombstone {
    pub entity_type: String,
    pub entity_id: String,
    pub raw_json: String,
}

fn load_provision_hashes_from_table(
    connection: &Connection,
    table: &str,
) -> rusqlite::Result<HashMap<String, String>> {
    let sql = format!("SELECT entity_key, content_hash FROM {table}");
    let mut stmt = connection.prepare(&sql)?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut map = HashMap::new();
    for row in rows {
        let (k, h) = row?;
        map.insert(k, h);
    }
    Ok(map)
}

fn save_provision_hashes_to_table(
    connection: &Connection,
    table: &str,
    updates: &[(String, String)],
) -> rusqlite::Result<()> {
    if updates.is_empty() {
        return Ok(());
    }
    let sql = format!(
        "INSERT INTO {table} (entity_key, content_hash, updated_at)
         VALUES (?1, ?2, unixepoch())
         ON CONFLICT(entity_key) DO UPDATE SET
             content_hash = excluded.content_hash,
             updated_at = unixepoch()"
    );
    let tx = connection.unchecked_transaction()?;
    {
        let mut stmt = tx.prepare(&sql)?;
        for (key, marker) in updates {
            let hash = sync_engine::content_fingerprint(marker);
            stmt.execute(params![key, hash])?;
        }
    }
    tx.commit()
}

pub fn load_provision_hashes_inner(
    connection: &Connection,
) -> rusqlite::Result<HashMap<String, String>> {
    load_provision_hashes_from_table(connection, "sync_provision_state")
}

pub fn save_provision_hashes_inner(
    connection: &Connection,
    updates: &[(String, String)],
) -> rusqlite::Result<()> {
    save_provision_hashes_to_table(connection, "sync_provision_state", updates)
}

/// Forgets what was written to the paired docs, so everything is written again.
/// The app's own flag goes too: it reads it right after the sync node started,
/// before it can hear `sync-needs-reprovision`.
pub fn clear_provision_hashes_inner(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute("DELETE FROM sync_provision_state", [])?;
    connection.execute(
        "DELETE FROM kv_store WHERE key = 'theorem_sync_provisioned'",
        [],
    )?;
    Ok(())
}

pub fn load_cloud_provision_hashes_inner(
    connection: &Connection,
) -> rusqlite::Result<HashMap<String, String>> {
    load_provision_hashes_from_table(connection, "cloud_provision_state")
}

pub fn save_cloud_provision_hashes_inner(
    connection: &Connection,
    updates: &[(String, String)],
) -> rusqlite::Result<()> {
    save_provision_hashes_to_table(connection, "cloud_provision_state", updates)
}

pub fn clear_cloud_provision_hashes_inner(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute("DELETE FROM cloud_provision_state", [])?;
    Ok(())
}

fn parse_zustand_state(raw: Option<String>) -> Option<serde_json::Value> {
    let raw = raw?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    Some(parsed.get("state").cloned().unwrap_or(parsed))
}

pub fn collect_sqlite_tombstones_inner(
    connection: &Connection,
) -> rusqlite::Result<Vec<SqliteTombstone>> {
    let mut out = Vec::new();
    for kv_key in ["zustand:theorem-library", "zustand:theorem-rss"] {
        let Some(state) = parse_zustand_state(sqlite_get_kv_inner(connection, kv_key)?) else {
            continue;
        };
        let Some(arr) = state.get("deletionTombstones").and_then(|v| v.as_array()) else {
            continue;
        };
        for item in arr {
            let Some(entity_type) = item.get("entityType").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(entity_id) = item.get("entityId").and_then(|v| v.as_str()) else {
                continue;
            };
            if entity_type.is_empty() || entity_id.is_empty() {
                continue;
            }
            out.push(SqliteTombstone {
                entity_type: entity_type.to_string(),
                entity_id: entity_id.to_string(),
                raw_json: item.to_string(),
            });
        }
    }
    Ok(out)
}

/// A blank cover, for the entry that says a book's cover was removed.
const REMOVED_COVER_PLACEHOLDER: &str = "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%202%203%22%3E%3Crect%20width%3D%222%22%20height%3D%223%22%20fill%3D%22%23d6d3cd%22%2F%3E%3C%2Fsvg%3E";

fn vocabulary_term_to_sync_json(term: &SqliteVocabularyTerm) -> serde_json::Value {
    let meanings: serde_json::Value =
        serde_json::from_str(&term.meanings_json).unwrap_or_else(|_| serde_json::json!([]));
    let provider_history: serde_json::Value =
        serde_json::from_str(&term.provider_history_json).unwrap_or_else(|_| serde_json::json!([]));
    let mut obj = serde_json::Map::new();
    obj.insert("id".into(), serde_json::json!(term.id));
    obj.insert("term".into(), serde_json::json!(term.term));
    obj.insert(
        "normalizedTerm".into(),
        serde_json::json!(term.normalized_term),
    );
    obj.insert("language".into(), serde_json::json!(term.language));
    if let Some(ref p) = term.phonetic {
        obj.insert("phonetic".into(), serde_json::json!(p));
    }
    if let Some(ref a) = term.audio_url {
        obj.insert("audioUrl".into(), serde_json::json!(a));
    }
    obj.insert("meanings".into(), meanings);
    obj.insert("providerHistory".into(), provider_history);
    if let Some(ref b) = term.source_book_id {
        obj.insert("sourceBookId".into(), serde_json::json!(b));
    }
    if let Some(ref c) = term.context_sentence {
        obj.insert("contextSentence".into(), serde_json::json!(c));
    }
    obj.insert("createdAt".into(), serde_json::json!(term.created_at));
    if let Some(u) = term.updated_at {
        obj.insert("updatedAt".into(), serde_json::json!(u));
    }
    if let Some(count) = term.lookup_count {
        obj.insert("lookupCount".into(), serde_json::json!(count));
    }
    for (field, json) in [("tags", &term.tags_json), ("contexts", &term.contexts_json)] {
        let list = json
            .as_deref()
            .and_then(|json| serde_json::from_str::<Vec<String>>(json).ok());
        if let Some(list) = list {
            obj.insert(field.into(), serde_json::json!(list));
        }
    }
    serde_json::Value::Object(obj)
}

fn rss_article_to_sync_json(
    connection: &Connection,
    article: &RssArticleDto,
) -> rusqlite::Result<serde_json::Value> {
    let mut val = serde_json::to_value(article).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = val.as_object_mut() {
        if let Some(content) = sqlite_get_rss_article_content_inner(connection, &article.id)? {
            obj.insert("content".into(), serde_json::json!(content.content));
            if let Some(full) = content.full_content {
                obj.insert("fullContent".into(), serde_json::json!(full));
            }
        }
    }
    Ok(val)
}

pub fn collect_sqlite_sync_entries_inner(
    connection: &Connection,
    include_legacy_lists: bool,
) -> rusqlite::Result<Vec<ProvisionCandidate>> {
    let mut candidates = Vec::new();

    // 1. Books & Covers
    let raw_books = sqlite_load_all_books_inner(connection)?;
    for raw in raw_books {
        let Ok(book_val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(book_id) = book_val.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if book_id.is_empty() {
            continue;
        }
        if let Ok(serialized) = sync_engine::serialize_book_for_sync(&book_val) {
            candidates.push(ProvisionCandidate {
                key: format!("{}{}", sync_engine::BOOK_KEY_PREFIX, book_id),
                value: serialized.clone(),
                marker: serialized,
            });
        }
        let cover_path = book_val.get("coverPath").and_then(|v| v.as_str());
        let cover_updated_at = book_val.get("coverUpdatedAt").and_then(|v| v.as_str());
        if sync_engine::needs_cover_entry(cover_path, cover_updated_at) {
            let removed = cover_updated_at.is_some() && cover_path.is_none_or(str::is_empty);
            // Versions that do not know removals show the placeholder instead.
            let data_url = if removed {
                Some(REMOVED_COVER_PLACEHOLDER.to_string())
            } else {
                sqlite_get_cover_image_inner(connection, book_id)?
            };
            let entry = data_url.and_then(|data_url| {
                sync_engine::build_cover_entry_json(book_id, &data_url, cover_updated_at, removed)
            });
            if let Some(entry) = entry {
                let marker = match cover_updated_at {
                    Some(ts) => format!("{ts}:{}", cover_path.unwrap_or("")),
                    None => cover_path.unwrap_or("").to_string(),
                };
                candidates.push(ProvisionCandidate {
                    key: format!("{}{}", sync_engine::COVER_KEY_PREFIX, book_id),
                    value: entry,
                    marker,
                });
            }
        }
    }

    // 2. Annotations (ordered by bookId)
    let raw_annos = sqlite_get_all_annotations_inner(connection)?;
    let parsed_annos: Vec<serde_json::Value> = raw_annos
        .into_iter()
        .filter_map(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .collect();
    let ordered_annos = sync_engine::annotations_by_book(parsed_annos.clone());
    for anno in &ordered_annos {
        let Some(id) = anno.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let book_id = anno
            .get("bookId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("global");
        let value = anno.to_string();
        candidates.push(ProvisionCandidate {
            key: format!("{}{book_id}:{id}", sync_engine::ANNO_KEY_PREFIX),
            value: value.clone(),
            marker: value,
        });
    }

    // 3. Collections & Tombstones
    let lib_state =
        parse_zustand_state(sqlite_get_kv_inner(connection, "zustand:theorem-library")?);
    let collections: Vec<serde_json::Value> = lib_state
        .as_ref()
        .and_then(|s| s.get("collections"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    for col in &collections {
        if let Some(id) = col.get("id").and_then(|v| v.as_str()) {
            let value = col.to_string();
            candidates.push(ProvisionCandidate {
                key: format!("{}{id}", sync_engine::COLLECTION_KEY_PREFIX),
                value: value.clone(),
                marker: value,
            });
        }
    }

    let tombstones = collect_sqlite_tombstones_inner(connection)?;
    let mut legacy_tombstones = Vec::new();
    for tomb in &tombstones {
        candidates.push(ProvisionCandidate {
            key: format!(
                "{}{}:{}",
                sync_engine::TOMBSTONE_KEY_PREFIX,
                tomb.entity_type,
                tomb.entity_id
            ),
            value: tomb.raw_json.clone(),
            marker: tomb.raw_json.clone(),
        });
        if include_legacy_lists {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&tomb.raw_json) {
                legacy_tombstones.push(v);
            }
        }
    }

    // 4. Vocabulary
    let vocab_terms = sqlite_get_vocabulary_terms_inner(connection)?;
    let mut legacy_vocab = Vec::new();
    for term in &vocab_terms {
        let json = vocabulary_term_to_sync_json(term);
        let value = json.to_string();
        candidates.push(ProvisionCandidate {
            key: format!("{}{}", sync_engine::VOCAB_KEY_PREFIX, term.id),
            value: value.clone(),
            marker: value,
        });
        if include_legacy_lists {
            legacy_vocab.push(json);
        }
    }

    // 5. RSS Feeds & Articles
    let feeds = sqlite_get_rss_feeds_inner(connection)?;
    let mut legacy_feeds = Vec::new();
    for feed in &feeds {
        if let Ok(val) = serde_json::to_value(feed) {
            let value = val.to_string();
            candidates.push(ProvisionCandidate {
                key: format!("{}{}", sync_engine::RSS_FEED_KEY_PREFIX, feed.id),
                value: value.clone(),
                marker: value,
            });
            if include_legacy_lists {
                legacy_feeds.push(val);
            }
        }
    }

    let articles = sqlite_get_rss_articles_inner(connection, None, Some(10_000), Some(0))?;
    let mut legacy_articles = Vec::new();
    let feed_ids: std::collections::HashSet<&str> = feeds.iter().map(|feed| &*feed.id).collect();
    for article in articles
        .iter()
        .filter(|article| {
            feed_ids.contains(&*article.feed_id) || &*article.feed_id == "__saved_articles__"
        })
    {
        let val = rss_article_to_sync_json(connection, article)?;
        let value = val.to_string();
        candidates.push(ProvisionCandidate {
            key: format!("{}{}", sync_engine::RSS_ARTICLE_KEY_PREFIX, article.id),
            value: value.clone(),
            marker: value,
        });
        if include_legacy_lists {
            legacy_articles.push(val);
        }
    }

    // 6. Settings & Reading Stats
    if let Some(settings_state) =
        parse_zustand_state(sqlite_get_kv_inner(connection, "zustand:theorem-settings")?)
    {
        if let Some(mut settings_obj) = settings_state
            .get("settings")
            .and_then(|v| v.as_object())
            .cloned()
        {
            let ts = settings_state
                .get("settingsLastModifiedAt")
                .and_then(|v| v.as_str())
                // Never changed here: older than any device's own choice.
                .unwrap_or("1970-01-01T00:00:00.000Z")
                .to_string();
            settings_obj.insert("_settingsUpdatedAt".into(), serde_json::json!(ts));
            let value = serde_json::Value::Object(settings_obj).to_string();
            candidates.push(ProvisionCandidate {
                key: sync_engine::SETTINGS_KEY.to_string(),
                value: value.clone(),
                marker: value,
            });
        }
        if let Some(stats) = settings_state.get("stats") {
            let value = stats.to_string();
            candidates.push(ProvisionCandidate {
                key: sync_engine::READING_STATS_KEY.to_string(),
                value: value.clone(),
                marker: value,
            });
        }
    }

    // 7. Legacy whole-list entries for protocol < 2 peers
    if include_legacy_lists {
        candidates.push(ProvisionCandidate {
            key: "annotations".to_string(),
            value: serde_json::Value::Array(ordered_annos).to_string(),
            marker: String::new(),
        });
        candidates.push(ProvisionCandidate {
            key: "collections".to_string(),
            value: serde_json::Value::Array(collections).to_string(),
            marker: String::new(),
        });
        candidates.push(ProvisionCandidate {
            key: "deletion_tombstones".to_string(),
            value: serde_json::Value::Array(legacy_tombstones).to_string(),
            marker: String::new(),
        });
        candidates.push(ProvisionCandidate {
            key: "vocabulary".to_string(),
            value: serde_json::Value::Array(legacy_vocab).to_string(),
            marker: String::new(),
        });
        candidates.push(ProvisionCandidate {
            key: "rss_feeds".to_string(),
            value: serde_json::Value::Array(legacy_feeds).to_string(),
            marker: String::new(),
        });
        candidates.push(ProvisionCandidate {
            key: "rss_articles".to_string(),
            value: serde_json::Value::Array(legacy_articles).to_string(),
            marker: String::new(),
        });
    }

    Ok(candidates)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::test_support::*;

    #[test]
    fn collect_sqlite_sync_entries_strips_local_paths_and_persists_hashes() {
        let conn = setup_db();
        seed_book(&conn, "b1", "Dune");
        sqlite_save_book_metadata_inner(
            &conn,
            "b1",
            r#"{"id":"b1","title":"Dune","author":"Frank Herbert","filePath":"/secret/dune.epub","blobHash":"abc123","progress":0.4}"#,
        )
        .unwrap();
        sqlite_upsert_annotation_inner(
            &conn,
            "a1",
            "b1",
            r#"{"id":"a1","bookId":"b1","selectedText":"fear is the mind-killer"}"#,
        )
        .unwrap();
        sqlite_set_kv_inner(
            &conn,
            "zustand:theorem-library",
            r#"{"state":{"collections":[{"id":"c1","name":"Sci-Fi","bookIds":["b1"]}],"deletionTombstones":[{"entityId":"gone","entityType":"book","deletedAt":"2026-12-01T00:00:00Z"}]}}"#,
        )
        .unwrap();

        let entries = collect_sqlite_sync_entries_inner(&conn, false).unwrap();
        let book_entry = entries.iter().find(|e| e.key == "book:b1").unwrap();
        assert!(!book_entry.value.contains("/secret/dune.epub"));
        assert!(book_entry.value.contains("abc123"));
        assert!(entries.iter().any(|e| e.key == "anno:b1:a1"));
        assert!(entries.iter().any(|e| e.key == "collection:c1"));
        assert!(entries.iter().any(|e| e.key == "tomb:book:gone"));
        assert!(!entries.iter().any(|e| e.key == "annotations"));

        let updates: Vec<(String, String)> = entries
            .iter()
            .map(|c| (c.key.clone(), c.marker.clone()))
            .collect();
        save_provision_hashes_inner(&conn, &updates).unwrap();
        let hashes = load_provision_hashes_inner(&conn).unwrap();
        assert_eq!(hashes.len(), entries.len());

        let candidates_for_diff: Vec<(String, String, String)> = entries
            .into_iter()
            .map(|c| (c.key, c.value, c.marker))
            .collect();
        let diff = sync_engine::filter_changed_entries(candidates_for_diff, &hashes);
        assert!(diff.is_empty(), "unchanged entries should diff to empty");
    }
}
