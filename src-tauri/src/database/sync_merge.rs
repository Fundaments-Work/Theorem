//! Merging entries received from paired devices: the rules for each kind of item.

use super::*;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncMergeResult {
    pub domains_updated: Vec<String>,
    pub books_count: usize,
    pub annotations_count: usize,
    pub updated_books: Vec<String>,
    /// Incoming book IDs deduplicated onto an existing book with the same hash.
    #[serde(default)]
    pub remapped_book_ids: Vec<String>,
    pub deleted_books: Vec<String>,
    pub updated_annotations: Vec<String>,
    pub deleted_annotations: Vec<String>,
    pub updated_vocabulary: Vec<String>,
    pub deleted_vocabulary: Vec<String>,
    pub updated_rss_articles: Vec<String>,
    pub deleted_rss_articles: Vec<String>,
    /// Conflicts found by this merge (see `sqlite_list_sync_conflicts`).
    pub conflicts: usize,
}

pub fn parse_sync_date(val: Option<&serde_json::Value>) -> Option<i64> {
    match val {
        Some(serde_json::Value::Number(n)) => n.as_i64(),
        Some(serde_json::Value::String(s)) => {
            if let Ok(num) = s.parse::<i64>() {
                Some(num)
            } else if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
                Some(dt.timestamp_millis())
            } else if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S")
            {
                Some(naive.and_utc().timestamp_millis())
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Stores a synced annotation unless this device holds a newer edit of it
/// (by `updatedAt`). Returns whether it was stored.
fn upsert_synced_annotation(
    connection: &Connection,
    id: &str,
    book_id: &str,
    incoming: &serde_json::Value,
    incoming_json: &str,
    conflicts: &mut usize,
) -> rusqlite::Result<bool> {
    let existing: Option<String> = connection
        .query_row(
            "SELECT annotation_json FROM book_annotations WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    if existing.as_deref() == Some(incoming_json) {
        // The same record (a book's annotations arrive together when one of
        // them changed): nothing to store or report.
        return Ok(false);
    }
    if let Some(existing) = existing {
        let existing_val = serde_json::from_str::<serde_json::Value>(&existing).ok();
        if let Some(found) = existing_val.as_ref().and_then(|local| {
            concurrent_edit(
                local,
                incoming,
                "updatedAt",
                "baseUpdatedAt",
                ANNOTATION_EDITABLE_FIELDS,
            )
        }) {
            let label = existing_val
                .as_ref()
                .and_then(|v| v.get("selectedText").or_else(|| v.get("noteContent")))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(80)
                .collect::<String>();
            if record_sync_conflict(connection, "annotation", id, &label, &found) {
                *conflicts += 1;
            }
        }
        // As `mergeAnnotations`: an annotation never edited counts from its
        // creation, and this device's copy stays when neither is newer.
        let changed_at = |annotation: &serde_json::Value| {
            parse_sync_date(annotation.get("updatedAt"))
                .or_else(|| parse_sync_date(annotation.get("createdAt")))
        };
        // Without any date here, the incoming copy is taken.
        if existing_val
            .as_ref()
            .and_then(changed_at)
            .is_some_and(|local| local >= changed_at(incoming).unwrap_or(0))
        {
            return Ok(false);
        }
    }
    connection.execute(
        "INSERT OR IGNORE INTO books(id, data, updated_at) VALUES(?1, X'', unixepoch())",
        params![book_id],
    )?;
    connection.execute(
        "INSERT INTO book_annotations(id, book_id, annotation_json, updated_at) VALUES(?1, ?2, ?3, unixepoch()) ON CONFLICT(id) DO UPDATE SET annotation_json = excluded.annotation_json, updated_at = unixepoch()",
        params![id, book_id, incoming_json],
    )?;
    Ok(true)
}

/// [`upsert_synced_annotation`], with the annotation moved to this device's id
/// of the book it belongs to.
fn upsert_annotation_of_local_book(
    connection: &Connection,
    id: &str,
    book_id: &str,
    incoming: &serde_json::Value,
    incoming_json: &str,
    conflicts: &mut usize,
) -> rusqlite::Result<bool> {
    if let Some(art_id) = book_id.strip_prefix("rss:") {
        let local_art_id = local_article_id(connection, art_id)?;
        if local_art_id != art_id {
            let target_book_id = format!("rss:{local_art_id}");
            let mut moved = incoming.clone();
            moved["bookId"] = serde_json::Value::String(target_book_id.clone());
            let moved_json = moved.to_string();
            return upsert_synced_annotation(
                connection,
                id,
                &target_book_id,
                &moved,
                &moved_json,
                conflicts,
            );
        }
        return upsert_synced_annotation(
            connection,
            id,
            book_id,
            incoming,
            incoming_json,
            conflicts,
        );
    }

    let local_id = local_book_id(connection, book_id)?;
    if local_id == book_id {
        return upsert_synced_annotation(
            connection,
            id,
            book_id,
            incoming,
            incoming_json,
            conflicts,
        );
    }
    let mut moved = incoming.clone();
    moved["bookId"] = serde_json::Value::String(local_id.clone());
    let moved_json = moved.to_string();
    upsert_synced_annotation(connection, id, &local_id, &moved, &moved_json, conflicts)
}

/// `local` followed by what only `incoming` has.
fn union_json_lists(local: Option<&str>, incoming: Option<&str>) -> Option<Box<str>> {
    let parse = |json: Option<&str>| {
        json.and_then(|json| serde_json::from_str::<Vec<serde_json::Value>>(json).ok())
    };
    match (parse(local), parse(incoming)) {
        (None, None) => None,
        (local, incoming) => {
            let mut all = local.unwrap_or_default();
            for item in incoming.unwrap_or_default() {
                if !all.contains(&item) {
                    all.push(item);
                }
            }
            Some(serde_json::Value::Array(all).to_string().into_boxed_str())
        }
    }
}

/// The meanings of `local`, plus those of providers only `incoming` has.
fn merge_meanings(local: &str, incoming: &str) -> Box<str> {
    let parse =
        |json: &str| serde_json::from_str::<Vec<serde_json::Value>>(json).unwrap_or_default();
    let mut all = parse(local);
    for meaning in parse(incoming) {
        if !all
            .iter()
            .any(|m| m.get("provider") == meaning.get("provider"))
        {
            all.push(meaning);
        }
    }
    serde_json::Value::Array(all).to_string().into_boxed_str()
}

/// Stores a synced term. The same term is replaced by a newer copy; the same
/// word under another id is merged into the term this device has, as
/// `mergeVocabulary` in sync-import.ts does. Returns the stored id if anything
/// changed.
fn upsert_sync_vocabulary_term(
    connection: &Connection,
    term: &serde_json::Value,
) -> rusqlite::Result<Option<String>> {
    let text = |field: &str| term.get(field).and_then(|v| v.as_str());
    let (Some(id), Some(word)) = (
        text("id").filter(|s| !s.is_empty()),
        text("term").filter(|s| !s.is_empty()),
    ) else {
        return Ok(None);
    };
    let list = |field: &str| {
        term.get(field)
            .filter(|v| v.is_array())
            .map(|v| v.to_string().into_boxed_str())
    };
    let created_at = parse_sync_date(term.get("createdAt"));
    let incoming = SqliteVocabularyTerm {
        id: id.into(),
        term: word.into(),
        normalized_term: text("normalizedTerm").unwrap_or(word).into(),
        language: text("language").unwrap_or("en").into(),
        phonetic: text("phonetic").map(Into::into),
        audio_url: text("audioUrl").map(Into::into),
        meanings_json: list("meanings").unwrap_or_else(|| "[]".into()),
        provider_history_json: list("providerHistory").unwrap_or_else(|| "[]".into()),
        source_book_id: text("sourceBookId").map(Into::into),
        context_sentence: text("contextSentence").map(Into::into),
        created_at: created_at.unwrap_or_else(|| chrono::Utc::now().timestamp_millis()),
        updated_at: parse_sync_date(term.get("updatedAt")),
        lookup_count: term.get("lookupCount").and_then(serde_json::Value::as_i64),
        tags_json: list("tags"),
        contexts_json: list("contexts"),
    };
    let Some(local) = find_vocabulary_term(
        connection,
        id,
        &incoming.normalized_term,
        &incoming.language,
    )?
    else {
        sqlite_save_vocabulary_term_inner(connection, &incoming)?;
        return Ok(Some(id.to_string()));
    };

    let local_at = local.updated_at.unwrap_or(local.created_at);
    // A copy without any date cannot be newer than the one here.
    let incoming_at = incoming.updated_at.or(created_at).unwrap_or(i64::MIN);
    let lookup_count = local.lookup_count.max(incoming.lookup_count);
    let merged = if local.id != incoming.id {
        SqliteVocabularyTerm {
            phonetic: local.phonetic.clone().or(incoming.phonetic),
            audio_url: local.audio_url.clone().or(incoming.audio_url),
            meanings_json: merge_meanings(&local.meanings_json, &incoming.meanings_json),
            provider_history_json: union_json_lists(
                Some(&local.provider_history_json),
                Some(&incoming.provider_history_json),
            )
            .unwrap_or_else(|| "[]".into()),
            source_book_id: local.source_book_id.clone().or(incoming.source_book_id),
            context_sentence: local.context_sentence.clone().or(incoming.context_sentence),
            updated_at: local.updated_at.max(incoming.updated_at),
            lookup_count,
            tags_json: union_json_lists(local.tags_json.as_deref(), incoming.tags_json.as_deref()),
            contexts_json: union_json_lists(
                local.contexts_json.as_deref(),
                incoming.contexts_json.as_deref(),
            ),
            ..local.clone()
        }
    } else if incoming_at >= local_at {
        SqliteVocabularyTerm {
            // Versions before 1.6.6 do not send these.
            source_book_id: incoming.source_book_id.or(local.source_book_id.clone()),
            context_sentence: incoming.context_sentence.or(local.context_sentence.clone()),
            tags_json: incoming.tags_json.or(local.tags_json.clone()),
            contexts_json: incoming.contexts_json.or(local.contexts_json.clone()),
            lookup_count,
            created_at: local.created_at.min(incoming.created_at),
            updated_at: incoming.updated_at.or(local.updated_at),
            ..incoming
        }
    } else {
        // An older copy of a term this device already has is not applied.
        return Ok(None);
    };
    if merged == local {
        return Ok(None);
    }
    sqlite_save_vocabulary_term_inner(connection, &merged)?;
    Ok(Some(merged.id.to_string()))
}

/// Remembers, on this device only, that a peer's feed is the one stored here
/// under another id, for articles that arrive later under the peer's id.
const FEED_ALIAS_PREFIX: &str = "rss_feed_alias:";
const ARTICLE_ALIAS_PREFIX: &str = "rss_article_alias:";
const ARCHIVE_FEED_ID: &str = "__saved_articles__";

/// Normalizes an RSS/Atom URL for cross-version article matching:
/// lowercases scheme/host, drops fragment & tracking query parameters, trims trailing slash.
fn normalize_rss_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(mut parsed) = url::Url::parse(trimmed) {
        if parsed.scheme() == "http" || parsed.scheme() == "https" {
            let mut pairs: Vec<(String, String)> = parsed
                .query_pairs()
                .filter(|(k, _)| {
                    let lower = k.to_ascii_lowercase();
                    !lower.starts_with("utm_")
                        && !matches!(
                            lower.as_str(),
                            "fbclid" | "gclid" | "mc_cid" | "mc_eid" | "ref_src"
                        )
                })
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            pairs.sort();
            parsed.set_fragment(None);
            if pairs.is_empty() {
                parsed.set_query(None);
            } else {
                let mut ser = parsed.query_pairs_mut();
                ser.clear();
                for (k, v) in pairs {
                    ser.append_pair(&k, &v);
                }
            }
            let path = parsed.path().trim_end_matches('/').to_string();
            parsed.set_path(if path.is_empty() { "/" } else { &path });
            return parsed.to_string().trim_end_matches('/').to_string();
        }
    }
    trimmed
        .to_ascii_lowercase()
        .trim_end_matches('/')
        .to_string()
}

/// The id under which this device has the feed a peer calls `id`.
fn local_feed_id(connection: &Connection, id: &str) -> rusqlite::Result<String> {
    if id == ARCHIVE_FEED_ID {
        return Ok(ARCHIVE_FEED_ID.to_string());
    }
    let alias: Option<String> = connection
        .prepare_cached(
            "SELECT kv.value FROM kv_store kv JOIN rss_feeds f ON f.id = kv.value WHERE kv.key = ?1",
        )?
        .query_row([format!("{FEED_ALIAS_PREFIX}{id}")], |row| row.get(0))
        .optional()?;
    Ok(alias.unwrap_or_else(|| id.to_string()))
}

/// The id under which this device stores the article a peer calls `id`.
fn local_article_id(connection: &Connection, id: &str) -> rusqlite::Result<String> {
    let alias: Option<String> = connection
        .prepare_cached(
            "SELECT kv.value FROM kv_store kv JOIN rss_articles a ON a.id = kv.value WHERE kv.key = ?1",
        )?
        .query_row([format!("{ARTICLE_ALIAS_PREFIX}{id}")], |row| row.get(0))
        .optional()?;
    Ok(alias.unwrap_or_else(|| id.to_string()))
}

/// Records `peer_id -> local_id` article alias and moves any early `rss:{peer_id}` annotations.
fn alias_rss_article(
    connection: &Connection,
    peer_id: &str,
    local_id: &str,
) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO kv_store(key, value, updated_at) VALUES(?1, ?2, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![format!("{ARTICLE_ALIAS_PREFIX}{peer_id}"), local_id],
    )?;
    let peer_book = format!("rss:{peer_id}");
    let local_book = format!("rss:{local_id}");
    connection.execute(
        "INSERT OR IGNORE INTO books(id, data, updated_at) VALUES(?1, X'', unixepoch())",
        params![local_book],
    )?;
    connection.execute(
        "UPDATE book_annotations SET book_id = ?1, annotation_json = json_set(annotation_json, '$.bookId', ?1)
         WHERE book_id = ?2 AND json_valid(annotation_json)",
        params![local_book, peer_book],
    )?;
    connection.execute(
        "DELETE FROM books WHERE id = ?1 AND length(data) = 0
         AND NOT EXISTS (SELECT 1 FROM book_metadata WHERE book_id = ?1)
         AND NOT EXISTS (SELECT 1 FROM book_annotations WHERE book_id = ?1)",
        params![peer_book],
    )?;
    Ok(())
}

/// Finds an existing local article matching by ID, alias, GUID, or normalized URL within the feed/archive.
fn resolve_or_alias_local_article(
    connection: &Connection,
    incoming_id: &str,
    local_feed: &str,
    guid: Option<&str>,
    url: &str,
) -> rusqlite::Result<String> {
    let resolved = local_article_id(connection, incoming_id)?;
    if resolved != incoming_id {
        return Ok(resolved);
    }
    let has_exact: bool = connection.query_row(
        "SELECT COUNT(*) > 0 FROM rss_articles WHERE id = ?1",
        params![incoming_id],
        |row| row.get(0),
    )?;
    if has_exact {
        return Ok(incoming_id.to_string());
    }

    if let Some(g) = guid.map(str::trim).filter(|s| !s.is_empty()) {
        let matched: Option<String> = connection
            .query_row(
                "SELECT id FROM rss_articles WHERE (feed_id = ?1 OR feed_id = ?2) AND guid = ?3 LIMIT 1",
                params![local_feed, ARCHIVE_FEED_ID, g],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(existing_id) = matched {
            if existing_id != incoming_id {
                alias_rss_article(connection, incoming_id, &existing_id)?;
            }
            return Ok(existing_id);
        }
    }

    let norm_url = normalize_rss_url(url);
    if !norm_url.is_empty() {
        let mut stmt = connection.prepare_cached(
            "SELECT id, url FROM rss_articles WHERE feed_id = ?1 OR feed_id = ?2",
        )?;
        let rows = stmt.query_map(params![local_feed, ARCHIVE_FEED_ID], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows.flatten() {
            if normalize_rss_url(&row.1) == norm_url {
                if row.0 != incoming_id {
                    alias_rss_article(connection, incoming_id, &row.0)?;
                }
                return Ok(row.0);
            }
        }
    }

    Ok(incoming_id.to_string())
}

fn rss_feed_where(
    connection: &Connection,
    condition: &str,
    value: &str,
) -> rusqlite::Result<Option<RssFeedDto>> {
    connection
        .prepare_cached(&format!(
            "SELECT id, title, url, site_url, description, icon_url, last_fetched, added_at, error_message, unread_count
             FROM rss_feeds WHERE {condition} LIMIT 1"
        ))?
        .query_row([value], map_rss_feed_row)
        .optional()
}

/// Stores a synced feed. A feed with the same address is the same feed,
/// whatever its id. The copy that was fetched last gives the details; what it
/// lacks is kept. Returns the stored id if anything changed.
fn upsert_sync_rss_feed(
    connection: &Connection,
    feed: &serde_json::Value,
) -> rusqlite::Result<Option<String>> {
    let text = |field: &str| {
        feed.get(field)
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
    };
    let (Some(id), Some(url)) = (text("id"), text("url")) else {
        return Ok(None);
    };
    let by_id = rss_feed_where(connection, "id = ?1", id)?;
    let known = by_id.as_ref().is_some_and(|f| !f.url.is_empty());
    let same_url = if known {
        None
    } else {
        rss_feed_where(connection, "url = ?1", url)?
    };
    if let Some(local) = &same_url {
        connection.execute(
            "INSERT INTO kv_store(key, value, updated_at) VALUES(?1, ?2, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![format!("{FEED_ALIAS_PREFIX}{id}"), &*local.id],
        )?;
        // Articles that arrived before their feed wait under the peer's id.
        connection.execute(
            "UPDATE rss_articles SET feed_id = ?1 WHERE feed_id = ?2",
            params![&*local.id, id],
        )?;
        connection.execute("DELETE FROM rss_feeds WHERE id = ?1", params![id])?;
    }

    let fetched = parse_sync_date(feed.get("lastFetched"));
    let owned = |field: &str| text(field).map(Box::<str>::from);
    let local = same_url.or(by_id);
    let next = match &local {
        Some(local) => {
            let newer = fetched >= local.last_fetched;
            let pick = |incoming: Option<Box<str>>, local: &Option<Box<str>>| {
                if newer {
                    incoming.or_else(|| local.clone())
                } else {
                    local.clone().or(incoming)
                }
            };
            let blank = |s: &str| (!s.is_empty()).then(|| Box::<str>::from(s));
            RssFeedDto {
                id: local.id.clone(),
                title: pick(owned("title"), &blank(&local.title)).unwrap_or_default(),
                url: blank(&local.url).unwrap_or_else(|| url.into()),
                site_url: pick(owned("siteUrl"), &local.site_url),
                description: pick(owned("description"), &local.description),
                icon_url: pick(owned("iconUrl"), &local.icon_url),
                last_fetched: fetched.max(local.last_fetched),
                ..local.clone()
            }
        }
        None => RssFeedDto {
            id: id.into(),
            title: owned("title").unwrap_or_default(),
            url: url.into(),
            site_url: owned("siteUrl"),
            description: owned("description"),
            icon_url: owned("iconUrl"),
            last_fetched: fetched,
            added_at: parse_sync_date(feed.get("addedAt")),
            error_message: None,
            unread_count: 0,
        },
    };
    if local.as_ref() == Some(&next) {
        return Ok(None);
    }
    sqlite_save_rss_feed_inner(connection, &next)?;
    Ok(Some(next.id.to_string()))
}

fn upsert_sync_rss_article(
    connection: &Connection,
    article: &serde_json::Value,
) -> rusqlite::Result<Option<String>> {
    let id = article.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let feed_id = article
        .get("feedId")
        .or_else(|| article.get("feed_id"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let title = article.get("title").and_then(|v| v.as_str()).unwrap_or("");
    if id.is_empty() || feed_id.is_empty() {
        return Ok(None);
    }
    let author = article.get("author").and_then(|v| v.as_str());
    let url = article.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let summary = article.get("summary").and_then(|v| v.as_str());
    let content_source = article
        .get("contentSource")
        .or_else(|| article.get("content_source"))
        .and_then(|v| v.as_str());
    let image_url = article
        .get("imageUrl")
        .or_else(|| article.get("image_url"))
        .and_then(|v| v.as_str());
    let published_at = parse_sync_date(
        article
            .get("publishedAt")
            .or_else(|| article.get("published_at")),
    );
    let fetched_at = parse_sync_date(
        article
            .get("fetchedAt")
            .or_else(|| article.get("fetched_at")),
    );
    let is_read = article
        .get("isRead")
        .or_else(|| article.get("is_read"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_favorite = article
        .get("isFavorite")
        .or_else(|| article.get("is_favorite"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_saved = article
        .get("isSaved")
        .or_else(|| article.get("is_saved"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let guid = article
        .get("guid")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let feed_id = local_feed_id(connection, feed_id)?;
    let target_id = resolve_or_alias_local_article(connection, id, &feed_id, guid, url)?;
    let progress = article.get("progress").and_then(|v| v.as_f64());

    // A blank row, hidden until the feed itself arrives: an article needs one.
    connection.execute(
        "INSERT OR IGNORE INTO rss_feeds (id, title, url, added_at, updated_at) VALUES (?1, '', '', unixepoch() * 1000, unixepoch())",
        params![feed_id],
    )?;

    connection.execute(
        r#"
        INSERT INTO rss_articles (
            id, feed_id, title, author, url, summary,
            content_source, image_url, published_at, fetched_at,
            is_read, is_favorite, progress, is_saved, guid, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, COALESCE(?10, unixepoch() * 1000), ?11, ?12, ?13, ?14, ?15, unixepoch())
        ON CONFLICT(id) DO UPDATE SET
            feed_id = CASE
                WHEN rss_articles.feed_id = '__saved_articles__' AND excluded.feed_id <> '__saved_articles__' THEN excluded.feed_id
                WHEN excluded.feed_id = '__saved_articles__' THEN '__saved_articles__'
                ELSE excluded.feed_id
            END,
            title = excluded.title,
            author = COALESCE(excluded.author, rss_articles.author),
            url = excluded.url,
            summary = COALESCE(excluded.summary, rss_articles.summary),
            content_source = COALESCE(excluded.content_source, rss_articles.content_source),
            image_url = COALESCE(excluded.image_url, rss_articles.image_url),
            published_at = COALESCE(excluded.published_at, rss_articles.published_at),
            fetched_at = COALESCE(?10, rss_articles.fetched_at),
            is_saved = MAX(rss_articles.is_saved, excluded.is_saved),
            is_read = MAX(rss_articles.is_read, excluded.is_read),
            is_favorite = MAX(rss_articles.is_favorite, excluded.is_favorite),
            progress = CASE
                WHEN excluded.progress IS NULL THEN rss_articles.progress
                WHEN rss_articles.progress IS NULL THEN excluded.progress
                ELSE MAX(rss_articles.progress, excluded.progress)
            END,
            guid = COALESCE(excluded.guid, rss_articles.guid),
            updated_at = unixepoch()
        "#,
        params![
            target_id,
            feed_id,
            title,
            author,
            url,
            summary,
            content_source,
            image_url,
            published_at,
            fetched_at,
            if is_read { 1 } else { 0 },
            if is_favorite { 1 } else { 0 },
            progress,
            if is_saved { 1 } else { 0 },
            guid,
        ],
    )?;

    if let Some(content) = article.get("content").and_then(|v| v.as_str()) {
        let full_content = article
            .get("fullContent")
            .or_else(|| article.get("full_content"))
            .and_then(|v| v.as_str());
        connection.execute(
            r#"
            INSERT INTO rss_article_content (article_id, content, full_content, updated_at)
            VALUES (?1, ?2, ?3, unixepoch())
            ON CONFLICT(article_id) DO UPDATE SET
                content = CASE WHEN length(excluded.content) < length(rss_article_content.content) THEN rss_article_content.content ELSE excluded.content END,
                full_content = CASE WHEN length(excluded.full_content) >= length(COALESCE(rss_article_content.full_content, '')) THEN excluded.full_content ELSE rss_article_content.full_content END,
                updated_at = unixepoch()
            "#,
            params![target_id, content, full_content],
        )?;
    }

    Ok(Some(target_id))
}

/// Fields of a synced book that describe this device's copy, not the book.
/// Peers never send them (provisioning strips them), so an incoming value is
/// at best stale and at worst an attempt to point us, and then the book server,
/// at an arbitrary local file.
const DEVICE_LOCAL_BOOK_FIELDS: &[&str] = &[
    "filePath",
    "file_path",
    "storagePath",
    "storage_path",
    "syncedWithoutFile",
    "sourceFolders",
];

/// The book as a peer may describe it: device-local fields removed, and a
/// cover only as an inline image.
fn sanitize_incoming_book(incoming: &serde_json::Value) -> serde_json::Value {
    let mut book = incoming.clone();
    if let Some(obj) = book.as_object_mut() {
        for field in DEVICE_LOCAL_BOOK_FIELDS {
            obj.remove(*field);
        }
        if let Some(audio_track) = obj.get_mut("audioTrack").and_then(|v| v.as_object_mut()) {
            audio_track.remove("filePath");
            audio_track.remove("file_path");
        }
        let inline_cover = obj
            .get("coverPath")
            .and_then(|v| v.as_str())
            .is_some_and(|s| s.starts_with("data:image/"));
        if !inline_cover {
            obj.remove("coverPath");
        }
    }
    book
}

/// The book details a user edits (mirrors `BOOK_EDITABLE_FIELDS` in
/// book-edit-stamp.ts): the side with the newer `metadataUpdatedAt` wins them.
pub(crate) const BOOK_EDITABLE_FIELDS: &[&str] = &[
    "title",
    "author",
    "description",
    "publisher",
    "language",
    "isbn",
    "publishedDate",
    "category",
    "isFavorite",
    "tags",
    "rating",
    "completedAt",
    "manualCompletionState",
    "progressBeforeFinish",
    "series",
    "seriesIndex",
    "metadataUpdatedAt",
    "metadataBaseAt",
];

/// What a user edits on an annotation (the newer `updatedAt` wins them).
const ANNOTATION_EDITABLE_FIELDS: &[&str] = &["noteContent", "textNoteContent", "color", "type"];

/// Where the reader is: the side with the newer `lastReadAt` wins them.
pub(crate) const BOOK_READING_FIELDS: &[&str] = &[
    "progress",
    "currentLocation",
    "lastReadAt",
    "lastClickFraction",
    "pageProgress",
    "pdfViewState",
];

/// Removes from `incoming` the groups of fields where `existing` is newer, so
/// an older peer copy cannot undo a newer local edit or reading position.
fn drop_older_fields(existing: &serde_json::Value, incoming: &mut serde_json::Value) {
    let newer_here = |stamp: &str| match (
        parse_sync_date(existing.get(stamp)),
        parse_sync_date(incoming.get(stamp)),
    ) {
        (Some(local), Some(remote)) => local > remote,
        (Some(_), None) => true,
        _ => false,
    };
    let drop_edits = newer_here("metadataUpdatedAt");
    let drop_reading = newer_here("lastReadAt");
    let drop_cover = newer_here("coverUpdatedAt");
    if let Some(obj) = incoming.as_object_mut() {
        if drop_edits {
            for field in BOOK_EDITABLE_FIELDS {
                obj.remove(*field);
            }
            // A copy without a blob hash still learns it: only a device that
            // uploaded the book knows it.
            if existing
                .get("blobHash")
                .and_then(|v| v.as_str())
                .is_some_and(|hash| !hash.is_empty())
            {
                obj.remove("blobHash");
            }
        }
        if drop_reading {
            for field in BOOK_READING_FIELDS {
                obj.remove(*field);
            }
        }
        if drop_cover {
            for field in [
                "coverUpdatedAt",
                "coverBlobHash",
                "coverPath",
                "coverExtractionDone",
            ] {
                obj.remove(field);
            }
        }
    }
}

/// Whether an incoming book predates a deletion of the same id or content hash
/// on this device. A book added again after the deletion (`addedAt` newer) is
/// a legitimate re-import and stays.
fn is_stale_deleted_book(
    connection: &Connection,
    book_id: &str,
    book: &serde_json::Value,
) -> rusqlite::Result<bool> {
    let hash = book
        .get("contentHash")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let Some(cutoff) = deleted_book_history::cutoff(connection, book_id, hash)? else {
        return Ok(false);
    };
    Ok(!added_after(book, cutoff))
}

/// Whether an incoming annotation or cover of `book_id` predates a deletion of
/// that book on this device, even after the 90-day tombstone has expired.
/// Children stamped after the deletion (or for a book imported again after it)
/// are still accepted, as are children of books never deleted here.
fn is_stale_child_of_deleted_book(
    connection: &Connection,
    book_id: &str,
    stamp: Option<i64>,
) -> rusqlite::Result<bool> {
    let target = local_book_id(connection, book_id)?;
    let local_hash = connection
        .query_row(
            "SELECT json_extract(metadata_json, '$.contentHash') FROM book_metadata WHERE book_id = ?1",
            params![target],
            |row| row.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten();
    let mut cutoff = deleted_book_history::cutoff(connection, book_id, local_hash.as_deref())?;
    if cutoff.is_none() {
        cutoff = deleted_book_history::cutoff(connection, &target, local_hash.as_deref())?;
    }
    let Some(cutoff) = cutoff else {
        return Ok(false);
    };
    if let Ok(Some(json)) = connection.query_row(
        "SELECT metadata_json FROM book_metadata WHERE book_id = ?1",
        params![target],
        |row| row.get::<_, Option<String>>(0),
    ) {
        if let Ok(book) = serde_json::from_str::<serde_json::Value>(&json) {
            if added_after(&book, cutoff) {
                return Ok(false);
            }
        }
    }
    Ok(deleted_book_history::predates_deletion(stamp, cutoff))
}

/// Keys a peer may store as-is in `kv_store`. Anything else (persisted app
/// state, preferences that are not synced) is never written from sync.
fn is_syncable_kv_key(key: &str) -> bool {
    matches!(
        key,
        "settings" | "reading_stats" | "collections" | "rss_feeds"
    ) || key.starts_with("collection:")
        || key.starts_with("cover:")
}

/// An audio track played from the web, with the parts that have a web address
/// and the first of them as its file (as `mergeBooks` stores it).
fn streaming_audio_track(track: &serde_json::Value) -> Option<serde_json::Value> {
    let parts: Vec<serde_json::Value> = track
        .get("parts")?
        .as_array()?
        .iter()
        .filter(|part| {
            part.get("url")
                .and_then(|url| url.as_str())
                .and_then(|url| url::Url::parse(url).ok())
                .is_some_and(|url| matches!(url.scheme(), "http" | "https"))
        })
        .cloned()
        .collect();
    let first = parts.first()?.get("url")?.clone();
    let mut track = track.clone();
    track["filePath"] = first;
    track["parts"] = serde_json::Value::Array(parts);
    Some(track)
}

/// Remembers, on this device only, that a peer's book is the one stored here
/// under another id (the same file, added on both), for its annotations and
/// cover, which keep arriving under the peer's id.
const BOOK_ALIAS_PREFIX: &str = "book_alias:";

/// The id under which this device has the book a peer calls `id`.
fn local_book_id(connection: &Connection, id: &str) -> rusqlite::Result<String> {
    let alias: Option<String> = connection
        .prepare_cached(
            "SELECT kv.value FROM kv_store kv JOIN book_metadata m ON m.book_id = kv.value
             WHERE kv.key = ?1 AND NOT EXISTS (SELECT 1 FROM book_metadata WHERE book_id = ?2)",
        )?
        .query_row(params![format!("{BOOK_ALIAS_PREFIX}{id}"), id], |row| {
            row.get(0)
        })
        .optional()?;
    Ok(alias.unwrap_or_else(|| id.to_string()))
}

/// Records that `peer_id` is the book `local_id`, and moves what already
/// arrived under the peer's id to it.
fn alias_book(connection: &Connection, peer_id: &str, local_id: &str) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO kv_store(key, value, updated_at) VALUES(?1, ?2, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![format!("{BOOK_ALIAS_PREFIX}{peer_id}"), local_id],
    )?;
    connection.execute(
        "UPDATE book_annotations SET book_id = ?1, annotation_json = json_set(annotation_json, '$.bookId', ?1)
         WHERE book_id = ?2 AND json_valid(annotation_json)",
        params![local_id, peer_id],
    )?;
    // The placeholder those annotations or a cover needed.
    connection.execute("DELETE FROM covers WHERE book_id = ?1", params![peer_id])?;
    connection.execute(
        "DELETE FROM books WHERE id = ?1 AND length(data) = 0
         AND NOT EXISTS (SELECT 1 FROM book_metadata WHERE book_id = ?1)
         AND NOT EXISTS (SELECT 1 FROM book_annotations WHERE book_id = ?1)",
        params![peer_id],
    )?;
    Ok(())
}

/// Stores a synced `cover:{bookId}` entry unless this device has a newer
/// cover. Returns false for an entry that is not a cover.
fn merge_synced_cover(
    connection: &Connection,
    key_id: &str,
    value: &str,
) -> rusqlite::Result<bool> {
    let Ok(entry) = serde_json::from_str::<serde_json::Value>(value) else {
        return Ok(false);
    };
    let text = |field: &str| entry.get(field).and_then(|v| v.as_str());
    let updated_at = text("updatedAt").filter(|at| {
        parse_sync_date(Some(&serde_json::Value::String((*at).to_string()))).is_some()
    });
    let removed = entry.get("removed") == Some(&serde_json::Value::Bool(true));
    let Some(data_url) = text("dataUrl").filter(|url| {
        text("id") == Some(key_id)
            && url.starts_with("data:image/")
            && url.len() <= theorem_sync_core::sync_engine::MAX_COVER_DATA_URL_CHARS
            && (!removed || updated_at.is_some())
    }) else {
        return Ok(false);
    };
    if !crate::sync_access::is_valid_book_id(key_id) {
        return Ok(true);
    }
    let book_id = local_book_id(connection, key_id)?;
    let mut book = sqlite_get_book_metadata_inner(connection, &book_id)?
        .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok());
    let local_at = book
        .as_ref()
        .and_then(|book| parse_sync_date(book.get("coverUpdatedAt")))
        .unwrap_or(0);
    if local_at > parse_sync_date(entry.get("updatedAt")).unwrap_or(0) {
        return Ok(true);
    }
    if removed {
        connection.execute("DELETE FROM covers WHERE book_id = ?1", params![book_id])?;
    } else if sqlite_get_cover_image_inner(connection, &book_id)?.as_deref() != Some(data_url) {
        sqlite_save_cover_image_inner(connection, &book_id, data_url)?;
    }
    // Copies kept here by versions before 1.6.6.
    connection.execute(
        "DELETE FROM kv_store WHERE key = ?1",
        params![format!("cover:{key_id}")],
    )?;
    if let Some(fields) = book.as_mut().and_then(|book| book.as_object_mut()) {
        let before = fields.clone();
        fields.insert("coverExtractionDone".into(), true.into());
        if let Some(at) = updated_at {
            fields.insert("coverUpdatedAt".into(), at.into());
        }
        if removed {
            fields.insert("coverPath".into(), "".into());
            fields.remove("coverBlobHash");
        } else if theorem_sync_core::sync_engine::is_inline_cover(Some(data_url)) {
            fields.insert("coverPath".into(), data_url.into());
        }
        if *fields != before {
            connection.execute(
                "UPDATE book_metadata SET metadata_json = ?2, updated_at = unixepoch() WHERE book_id = ?1",
                params![book_id, serde_json::Value::Object(fields.clone()).to_string()],
            )?;
        }
    }
    Ok(true)
}

fn merge_book_metadata_json(
    target_book_id: &str,
    existing_json: Option<&str>,
    incoming: &serde_json::Value,
    cache_file_exists: bool,
    cache_path: Option<&str>,
) -> String {
    let mut incoming = sanitize_incoming_book(incoming);
    if let Some(existing) = existing_json.and_then(|ex| serde_json::from_str(ex).ok()) {
        drop_older_fields(&existing, &mut incoming);
    }
    let incoming = &incoming;
    let mut merged = if let Some(ex) = existing_json {
        serde_json::from_str::<serde_json::Value>(ex).unwrap_or_else(|_| incoming.clone())
    } else {
        incoming.clone()
    };

    if let (Some(merged_obj), Some(inc_obj)) = (merged.as_object_mut(), incoming.as_object()) {
        let existing_audio_path = merged_obj
            .get("audioTrack")
            .and_then(|v| v.as_object())
            .and_then(|o| o.get("filePath"))
            .and_then(|p| p.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let existing_audio_listened = merged_obj
            .get("audioTrack")
            .and_then(|v| v.as_object())
            .and_then(|o| parse_sync_date(o.get("lastListenedAt")));

        let incoming_edit = parse_sync_date(incoming.get("metadataUpdatedAt"));
        let existing_edit = parse_sync_date(merged_obj.get("metadataUpdatedAt"));
        if incoming_edit.is_some() && incoming_edit > existing_edit {
            for field in BOOK_EDITABLE_FIELDS {
                if !inc_obj.contains_key(*field) {
                    merged_obj.remove(*field);
                }
            }
        }
        for (k, v) in inc_obj {
            // Never overwrite local storage/file paths with null/missing/empty from sync
            if existing_json.is_some() {
                if (k == "filePath" || k == "storagePath" || k == "coverPath")
                    && (v.is_null() || v.as_str().is_some_and(|s| s.is_empty()))
                {
                    continue;
                }
                if k == "syncedWithoutFile" {
                    continue;
                }
            }
            if k == "audioTrack" {
                let Some(local_path) = existing_audio_path.as_deref() else {
                    if let Some(track) = streaming_audio_track(v) {
                        merged_obj.insert("audioTrack".to_string(), track);
                    }
                    continue;
                };
                if let Some(mut inc_track) = v.as_object().cloned() {
                    let inc_listened = parse_sync_date(inc_track.get("lastListenedAt"));
                    let take_incoming = match (existing_audio_listened, inc_listened) {
                        (Some(loc), Some(rem)) => rem > loc,
                        (None, Some(_)) => true,
                        _ => false,
                    };
                    if take_incoming {
                        inc_track.insert(
                            "filePath".to_string(),
                            serde_json::Value::String(local_path.to_string()),
                        );
                        merged_obj.insert(
                            "audioTrack".to_string(),
                            serde_json::Value::Object(inc_track),
                        );
                    }
                }
                continue;
            }
            merged_obj.insert(k.clone(), v.clone());
        }

        // Without a local file or a stream address there is nothing to play.
        let playable = merged_obj
            .get("audioTrack")
            .and_then(|v| v.get("filePath"))
            .and_then(|p| p.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        if playable.is_none() {
            merged_obj.remove("audioTrack");
        }
        let streamed_audiobook = existing_json.is_none()
            && merged_obj.get("format").and_then(|v| v.as_str()) == Some("audiobook");
        let stream = playable.filter(|_| streamed_audiobook);
        if let Some(url) = &stream {
            merged_obj.insert(
                "filePath".to_string(),
                serde_json::Value::String(url.clone()),
            );
        }
        merged_obj.insert(
            "id".to_string(),
            serde_json::Value::String(target_book_id.to_string()),
        );

        if cache_file_exists {
            merged_obj.insert(
                "syncedWithoutFile".to_string(),
                serde_json::Value::Bool(false),
            );
            if let Some(path) = cache_path {
                if merged_obj
                    .get("storagePath")
                    .and_then(|v| v.as_str())
                    .is_none_or(|s| s.is_empty())
                {
                    merged_obj.insert(
                        "storagePath".to_string(),
                        serde_json::Value::String(path.to_string()),
                    );
                }
                if merged_obj
                    .get("filePath")
                    .and_then(|v| v.as_str())
                    .is_none_or(|s| s.is_empty())
                {
                    merged_obj.insert(
                        "filePath".to_string(),
                        serde_json::Value::String(path.to_string()),
                    );
                }
            }
        } else if let Some(ex) = existing_json {
            if let Ok(ex_val) = serde_json::from_str::<serde_json::Value>(ex) {
                if let Some(existing_synced) = ex_val.get("syncedWithoutFile") {
                    merged_obj.insert("syncedWithoutFile".to_string(), existing_synced.clone());
                }
            }
        } else {
            // A new book has no file here yet, unless it plays from the web.
            merged_obj.insert(
                "syncedWithoutFile".to_string(),
                serde_json::Value::Bool(stream.is_none()),
            );
        }

        serde_json::to_string(&merged).unwrap_or_else(|_| incoming.to_string())
    } else {
        incoming.to_string()
    }
}

/// The library's books by content and file hash, for one merge. Read from
/// SQLite when the first unknown book arrives, so a batch reads the library
/// once instead of once per new book, and kept current as books are stored.
#[derive(Default)]
struct BookHashIndex(Option<HashMap<String, String>>);

impl BookHashIndex {
    fn find(&mut self, connection: &Connection, hash: &str) -> rusqlite::Result<Option<String>> {
        if self.0.is_none() {
            let mut books = HashMap::new();
            let mut stmt = connection.prepare(
                "SELECT book_id, json_extract(metadata_json, '$.contentHash'), json_extract(metadata_json, '$.blobHash')
                 FROM book_metadata WHERE json_valid(metadata_json)",
            )?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                for column in [1, 2] {
                    if let Ok(Some(hash)) = row.get::<_, Option<String>>(column) {
                        books
                            .entry(hash.to_lowercase())
                            .or_insert_with(|| id.clone());
                    }
                }
            }
            self.0 = Some(books);
        }
        Ok(self
            .0
            .as_ref()
            .and_then(|books| books.get(&hash.to_lowercase()).cloned()))
    }

    /// Records a book this merge stored.
    fn add(&mut self, id: &str, book: &serde_json::Value) {
        let Some(books) = &mut self.0 else { return };
        for hash in book_hashes(book) {
            books
                .entry(hash.to_lowercase())
                .or_insert_with(|| id.to_string());
        }
    }
}

fn book_hashes(book_val: &serde_json::Value) -> Vec<&str> {
    let mut candidates: Vec<&str> = Vec::new();
    if let Some(h) = book_val
        .get("contentHash")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        candidates.push(h);
    }
    if let Some(b) = book_val
        .get("blobHash")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !candidates.contains(&b) {
            candidates.push(b);
        }
    }
    candidates
}

fn find_duplicate_book_by_hash(
    connection: &Connection,
    book_val: &serde_json::Value,
    hashes: &mut BookHashIndex,
) -> rusqlite::Result<Option<(String, String)>> {
    for hash in book_hashes(book_val) {
        let Some(id) = hashes.find(connection, hash)? else {
            continue;
        };
        if let Some(json) = sqlite_get_book_metadata_inner(connection, &id)? {
            return Ok(Some((id, json)));
        }
    }
    Ok(None)
}

/// Stores one synced book's metadata (and its search entry), deduplicating
/// offline duplicate imports by `contentHash` / `blobHash`. Returns the stored
/// target `book_id` if SQLite changed, or `None` when nothing changed or
/// skipped by `tombstoned_books`.
fn merge_synced_book(
    connection: &Connection,
    book_id: &str,
    book_val: &serde_json::Value,
    app_data_dir: Option<&Path>,
    tombstoned_books: &std::collections::HashSet<String>,
    hashes: &mut BookHashIndex,
    conflicts: &mut usize,
) -> rusqlite::Result<Option<String>> {
    let title = book_val.get("title").and_then(|v| v.as_str()).unwrap_or("");

    let by_id: Option<String> = connection
        .query_row(
            "SELECT metadata_json FROM book_metadata WHERE book_id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?;

    let (target_id, existing_meta) = if by_id.is_some() {
        (book_id.to_string(), by_id)
    } else if let Some((existing_id, existing_json)) =
        find_duplicate_book_by_hash(connection, book_val, hashes)?
    {
        if tombstoned_books.contains(&existing_id) {
            return Ok(None);
        }
        alias_book(connection, book_id, &existing_id)?;
        (existing_id, Some(existing_json))
    } else {
        (book_id.to_string(), None)
    };

    connection.execute(
        "INSERT OR IGNORE INTO books(id, data, updated_at) VALUES(?1, X'', unixepoch())",
        params![target_id],
    )?;

    if let Some(local) = existing_meta
        .as_deref()
        .and_then(|ex| serde_json::from_str::<serde_json::Value>(ex).ok())
    {
        if let Some(found) = concurrent_edit(
            &local,
            book_val,
            "metadataUpdatedAt",
            "metadataBaseAt",
            BOOK_EDITABLE_FIELDS,
        ) {
            let label = local
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|t| !t.is_empty())
                .unwrap_or(title);
            if record_sync_conflict(connection, "book", &target_id, label, &found) {
                *conflicts += 1;
            }
        }
    }

    let cache_path = app_data_dir.map(|dir| materialized_book_path_in_dir(dir, &target_id));
    let cache_file_exists = cache_path.as_ref().is_some_and(|p| p.is_file());
    let cache_path = cache_path.map(|p| p.to_string_lossy().into_owned());

    let final_json = merge_book_metadata_json(
        &target_id,
        existing_meta.as_deref(),
        book_val,
        cache_file_exists,
        cache_path.as_deref(),
    );
    if existing_meta.as_deref() == Some(final_json.as_str()) {
        return Ok(None);
    }

    connection.execute(
        "INSERT INTO book_metadata(book_id, metadata_json, updated_at) VALUES(?1, ?2, unixepoch()) ON CONFLICT(book_id) DO UPDATE SET metadata_json = excluded.metadata_json, updated_at = unixepoch()",
        params![target_id, final_json],
    )?;
    let final_book = serde_json::from_str::<serde_json::Value>(&final_json).unwrap_or_default();
    hashes.add(&target_id, &final_book);

    let has_fts: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'books_fts')",
            [],
            |row| row.get(0),
        )
        .unwrap_or(false);
    if has_fts {
        let text = |field: &str| final_book.get(field).and_then(|v| v.as_str()).unwrap_or("");
        sqlite_index_book_fts_inner(connection, &target_id, text("title"), text("author"))?;
    }
    Ok(Some(target_id))
}

#[allow(dead_code)]
pub fn sqlite_merge_sync_entries_inner(
    connection: &Connection,
    entries: std::collections::HashMap<String, String>,
) -> rusqlite::Result<SyncMergeResult> {
    sqlite_merge_sync_entries_with_dir(connection, entries, None)
}

/// Merge a batch of sync entries in one transaction: if any write fails the
/// whole batch rolls back (it is retried on the next sync) instead of
/// leaving, say, a book half-deleted. Cached files of books deleted by a
/// tombstone are removed after the commit.
pub fn sqlite_merge_sync_entries_with_dir(
    connection: &Connection,
    entries: std::collections::HashMap<String, String>,
    app_data_dir: Option<&Path>,
) -> rusqlite::Result<SyncMergeResult> {
    let tx = connection.unchecked_transaction()?;
    let result = merge_sync_entries_rows(&tx, entries, app_data_dir)?;
    tx.commit()?;

    if let Some(dir) = app_data_dir {
        if !result.deleted_books.is_empty() {
            // Close cached EPUB archives first: Windows cannot delete an open file.
            crate::epub_entries::clear_cache();
            for id in &result.deleted_books {
                let _ = fs::remove_file(materialized_book_path_in_dir(dir, id));
            }
        }
    }
    Ok(result)
}

/// Whether the book was added after a book with the same file was deleted: it
/// was imported again, and stays.
fn added_after(book: &serde_json::Value, deleted_at: i64) -> bool {
    parse_sync_date(book.get("addedAt")).is_some_and(|added_at| added_at > deleted_at)
}

fn merge_sync_entries_rows(
    connection: &Connection,
    entries: std::collections::HashMap<String, String>,
    app_data_dir: Option<&Path>,
) -> rusqlite::Result<SyncMergeResult> {
    let mut domains_updated: Vec<String> = Vec::new();
    let mut books_count = 0usize;
    let mut annotations_count = 0usize;
    let mut updated_books: Vec<String> = Vec::new();
    let mut remapped_book_ids: Vec<String> = Vec::new();
    let mut deleted_books: Vec<String> = Vec::new();
    let mut updated_annotations: Vec<String> = Vec::new();
    let mut deleted_annotations: Vec<String> = Vec::new();
    let mut updated_vocabulary: Vec<String> = Vec::new();
    let mut deleted_vocabulary: Vec<String> = Vec::new();
    let mut updated_rss_articles: Vec<String> = Vec::new();
    let mut deleted_rss_articles: Vec<String> = Vec::new();
    let mut conflicts = 0usize;
    let mut book_hashes = BookHashIndex::default();

    // Tombstoned ids: entries for these must never be (re-)inserted below.
    // Per-entity doc keys (`anno:*`, `book:*`, `cover:*`) outlive the deletion,
    // so the same batch routinely carries both the tombstone and the stale entry.
    let mut tombstoned_books: std::collections::HashSet<String> = std::collections::HashSet::new();
    // Content hash (lower case) -> when the book was deleted.
    let mut tombstoned_book_hashes: HashMap<String, i64> = HashMap::new();
    let mut tombstoned_annotations: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    let mut tombstoned_vocabulary: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    let mut tombstoned_rss_articles: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    let mut tombstoned_feeds: HashMap<String, i64> = HashMap::new();
    let mut revived_feeds: std::collections::HashSet<String> = std::collections::HashSet::new();

    // Collect incoming feed addedAt timestamps and archived article IDs from this batch
    // so Step 1 tombstone pruning never destroys newly re-subscribed feeds or newly archived articles.
    let mut incoming_feed_added_at: HashMap<String, i64> = HashMap::new();
    let mut batch_archived_articles: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    for (key, value) in &entries {
        if key == "rss_feeds" {
            if let Ok(list) = serde_json::from_str::<Vec<serde_json::Value>>(value) {
                for f in list {
                    if let (Some(fid), Some(at)) = (
                        f.get("id").and_then(|v| v.as_str()),
                        parse_sync_date(f.get("addedAt")),
                    ) {
                        incoming_feed_added_at
                            .entry(fid.to_string())
                            .and_modify(|prev| *prev = at.max(*prev))
                            .or_insert(at);
                    }
                }
            }
        } else if key.starts_with("rss_feed:") {
            if let Ok(f) = serde_json::from_str::<serde_json::Value>(value) {
                if let (Some(fid), Some(at)) = (
                    f.get("id").and_then(|v| v.as_str()),
                    parse_sync_date(f.get("addedAt")),
                ) {
                    incoming_feed_added_at
                        .entry(fid.to_string())
                        .and_modify(|prev| *prev = at.max(*prev))
                        .or_insert(at);
                }
            }
        } else if key.starts_with("rss_article:") {
            if let Ok(a) = serde_json::from_str::<serde_json::Value>(value) {
                if a.get("feedId")
                    .or_else(|| a.get("feed_id"))
                    .and_then(|v| v.as_str())
                    == Some(ARCHIVE_FEED_ID)
                {
                    if let Some(aid) = a.get("id").and_then(|v| v.as_str()) {
                        batch_archived_articles.insert(aid.to_string());
                    }
                }
            }
        } else if key == "rss_articles" {
            if let Ok(list) = serde_json::from_str::<Vec<serde_json::Value>>(value) {
                for a in list {
                    if a.get("feedId")
                        .or_else(|| a.get("feed_id"))
                        .and_then(|v| v.as_str())
                        == Some(ARCHIVE_FEED_ID)
                    {
                        if let Some(aid) = a.get("id").and_then(|v| v.as_str()) {
                            batch_archived_articles.insert(aid.to_string());
                        }
                    }
                }
            }
        }
    }

    // 1. Process tombstones first if present (both list and per-item `tomb:*`)
    let mut collected_tombstones: Vec<serde_json::Value> = Vec::new();
    if let Some(tombstones_json) = entries.get("deletion_tombstones") {
        if let Ok(tombstones) = serde_json::from_str::<Vec<serde_json::Value>>(tombstones_json) {
            collected_tombstones.extend(tombstones);
        }
    }
    for (key, value) in &entries {
        if key.starts_with("tomb:") {
            if let Ok(ts) = serde_json::from_str::<serde_json::Value>(value) {
                collected_tombstones.push(ts);
            }
        }
    }
    for ts in &collected_tombstones {
        let id = ts
            .get("entityId")
            .or_else(|| ts.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let entity_type = ts.get("entityType").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() {
            continue;
        }
        match entity_type {
            "book" => {
                tombstoned_books.insert(id.to_string());
                let deleted_at = parse_sync_date(ts.get("deletedAt")).unwrap_or(i64::MAX);
                let tombstone_hash = ts
                    .get("contentHash")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .or_else(|| {
                        connection
                            .query_row(
                                "SELECT json_extract(metadata_json, '$.contentHash') FROM book_metadata WHERE book_id = ?1",
                                params![id],
                                |row| row.get::<_, Option<String>>(0),
                            )
                            .ok()
                            .flatten()
                            .filter(|s| !s.is_empty())
                    });
                // Errors propagate so the merge transaction rolls back.
                deleted_book_history::record(
                    connection,
                    id,
                    deleted_at,
                    tombstone_hash.as_deref(),
                )?;
                delete_book_rows(connection, id)?;
                connection.execute(
                    "DELETE FROM kv_store WHERE key = ?1",
                    params![format!("cover:{id}")],
                )?;
                deleted_books.push(id.to_string());
                if let Some(hash) = tombstone_hash {
                    tombstoned_book_hashes
                        .entry(hash.to_lowercase())
                        .and_modify(|at| *at = deleted_at.max(*at))
                        .or_insert(deleted_at);
                    let mut stmt = connection.prepare(
                        "SELECT book_id, metadata_json FROM book_metadata WHERE LOWER(json_extract(metadata_json, '$.contentHash')) = LOWER(?1)",
                    )?;
                    let dup_ids: Vec<String> = stmt
                        .query_map(params![hash], |row| {
                            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                        })?
                        .filter_map(Result::ok)
                        .filter(|(_, json)| {
                            serde_json::from_str(json)
                                .map_or(true, |book| !added_after(&book, deleted_at))
                        })
                        .map(|(id, _)| id)
                        .collect();
                    for dup_id in dup_ids {
                        tombstoned_books.insert(dup_id.clone());
                        deleted_book_history::record(connection, &dup_id, deleted_at, None)?;
                        delete_book_rows(connection, &dup_id)?;
                        connection.execute(
                            "DELETE FROM kv_store WHERE key = ?1",
                            params![format!("cover:{dup_id}")],
                        )?;
                        deleted_books.push(dup_id);
                    }
                }
            }
            "annotation" => {
                tombstoned_annotations.insert(id.to_string());
                connection.execute("DELETE FROM book_annotations WHERE id = ?1", params![id])?;
                deleted_annotations.push(id.to_string());
            }
            "vocabulary" => {
                tombstoned_vocabulary.insert(id.to_string());
                connection.execute("DELETE FROM vocabulary WHERE id = ?1", params![id])?;
                deleted_vocabulary.push(id.to_string());
            }
            "rss_article" => {
                tombstoned_rss_articles.insert(id.to_string());
                connection.execute(
                    "DELETE FROM rss_article_content WHERE article_id = ?1",
                    params![id],
                )?;
                connection.execute("DELETE FROM rss_articles WHERE id = ?1", params![id])?;
                deleted_rss_articles.push(id.to_string());
            }
            "rss_feed" | "feed" => {
                let deleted_at = parse_sync_date(ts.get("deletedAt")).unwrap_or(i64::MAX);
                tombstoned_feeds
                    .entry(id.to_string())
                    .and_modify(|at| *at = deleted_at.max(*at))
                    .or_insert(deleted_at);
                let local_revived = connection
                    .query_row(
                        "SELECT added_at FROM rss_feeds WHERE id = ?1 AND url <> ''",
                        params![id],
                        |row| row.get::<_, i64>(0),
                    )
                    .optional()?
                    .is_some_and(|added_at| added_at > deleted_at);
                let batch_revived = incoming_feed_added_at
                    .get(id)
                    .is_some_and(|&added_at| added_at > deleted_at);
                if local_revived || batch_revived {
                    revived_feeds.insert(id.to_string());
                    continue;
                }
                connection.execute(
                    "DELETE FROM kv_store WHERE key = ?1",
                    params![format!("{FEED_ALIAS_PREFIX}{id}")],
                )?;
                let mut art_stmt = connection.prepare(
                    "SELECT id, is_saved, is_favorite,
                            EXISTS(SELECT 1 FROM book_annotations WHERE book_id = 'rss:' || rss_articles.id)
                     FROM rss_articles WHERE feed_id = ?1",
                )?;
                let arts: Vec<(String, i64, i64, i64)> = art_stmt
                    .query_map(params![id], |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                    })?
                    .filter_map(Result::ok)
                    .collect();
                drop(art_stmt);
                let kept_ids: Vec<String> = arts
                    .into_iter()
                    .filter_map(|(art_id, is_saved, is_favorite, has_ann)| {
                        let keep = !tombstoned_rss_articles.contains(&art_id)
                            && (is_saved != 0
                                || is_favorite != 0
                                || has_ann != 0
                                || batch_archived_articles.contains(&art_id));
                        keep.then_some(art_id)
                    })
                    .collect();
                if !kept_ids.is_empty() {
                    connection.execute(
                        "INSERT OR IGNORE INTO rss_feeds (id, title, url, added_at, updated_at) VALUES (?1, '', '', unixepoch() * 1000, unixepoch())",
                        params![ARCHIVE_FEED_ID],
                    )?;
                    for art_id in kept_ids {
                        connection.execute(
                            "UPDATE rss_articles SET feed_id = ?1, updated_at = unixepoch() WHERE id = ?2",
                            params![ARCHIVE_FEED_ID, art_id],
                        )?;
                    }
                }
                connection.execute(
                    "DELETE FROM rss_article_content WHERE article_id IN (SELECT id FROM rss_articles WHERE feed_id = ?1)",
                    params![id],
                )?;
                connection.execute("DELETE FROM rss_articles WHERE feed_id = ?1", params![id])?;
                connection.execute("DELETE FROM rss_feeds WHERE id = ?1", params![id])?;
            }
            _ => {}
        }
    }

    let deleted_by_hash = |book: &serde_json::Value| {
        book.get("contentHash")
            .and_then(|v| v.as_str())
            .and_then(|hash| tombstoned_book_hashes.get(&hash.to_lowercase()))
            .is_some_and(|deleted_at| !added_after(book, *deleted_at))
    };
    let mut record_domain = |d: &str| {
        if !domains_updated.iter().any(|existing| existing == d) {
            domains_updated.push(d.to_string());
        }
    };

    // 2. Feeds before their articles, which may use a peer's id for the feed.
    for (key, value) in &entries {
        let feeds = if key == "rss_feeds" {
            serde_json::from_str::<Vec<serde_json::Value>>(value).unwrap_or_default()
        } else if key.starts_with("rss_feed:") {
            serde_json::from_str(value).map_or_else(|_| Vec::new(), |feed| vec![feed])
        } else {
            continue;
        };
        for feed in &feeds {
            let id = feed.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let tombstone_deleted = tombstoned_feeds
                .get(id)
                .is_some_and(|&del| !added_after(feed, del));
            if !tombstone_deleted {
                if tombstoned_feeds.contains_key(id) {
                    revived_feeds.insert(id.to_string());
                }
                if upsert_sync_rss_feed(connection, feed)?.is_some() {
                    record_domain("rss_feeds");
                }
            }
        }
    }

    let in_deleted_feed = |article: &serde_json::Value| {
        let Some(feed) = article
            .get("feedId")
            .or_else(|| article.get("feed_id"))
            .and_then(|v| v.as_str())
        else {
            return false;
        };
        if feed == ARCHIVE_FEED_ID || revived_feeds.contains(feed) {
            return false;
        }
        tombstoned_feeds.get(feed).is_some_and(|&deleted_at| {
            let fetched_after = parse_sync_date(
                article
                    .get("fetchedAt")
                    .or_else(|| article.get("fetched_at")),
            )
            .is_some_and(|ts| ts > deleted_at);
            !added_after(article, deleted_at) && !fetched_after
        })
    };

    // 3. Everything else: books first, since annotations and covers may use a
    // peer's id for a book that is stored here under another one.
    let mut ordered: Vec<(&String, &String)> = entries.iter().collect();
    ordered.sort_by_key(|(key, _)| !(key.starts_with("book:") || *key == "books"));
    let mut collections: Vec<serde_json::Value> = Vec::new();
    for (key, value) in ordered {
        if key == "deletion_tombstones" {
            connection.execute(
                "INSERT INTO kv_store(key, value, updated_at) VALUES(?1, ?2, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = unixepoch()",
                params![key, value],
            )?;
            record_domain("deletion_tombstones");
        } else if let Some(book_id) = key.strip_prefix("book:") {
            // The ID becomes a file name in book-cache.
            if tombstoned_books.contains(book_id) || !crate::sync_access::is_valid_book_id(book_id)
            {
                continue;
            }
            let Ok(book_val) = serde_json::from_str::<serde_json::Value>(value) else {
                continue;
            };
            if deleted_by_hash(&book_val) || is_stale_deleted_book(connection, book_id, &book_val)?
            {
                continue;
            }
            if let Some(target_id) = merge_synced_book(
                connection,
                book_id,
                &book_val,
                app_data_dir,
                &tombstoned_books,
                &mut book_hashes,
                &mut conflicts,
            )? {
                books_count += 1;
                if target_id != book_id {
                    remapped_book_ids.push(book_id.to_string());
                }
                updated_books.push(target_id);
                record_domain("books");
            }
        } else if key == "books" {
            if let Ok(books_vec) = serde_json::from_str::<Vec<serde_json::Value>>(value) {
                for b in &books_vec {
                    if let Some(book_id) = b.get("id").and_then(|v| v.as_str()) {
                        if tombstoned_books.contains(book_id)
                            || !crate::sync_access::is_valid_book_id(book_id)
                            || deleted_by_hash(b)
                            || is_stale_deleted_book(connection, book_id, b)?
                        {
                            continue;
                        }
                        if let Some(target_id) = merge_synced_book(
                            connection,
                            book_id,
                            b,
                            app_data_dir,
                            &tombstoned_books,
                            &mut book_hashes,
                            &mut conflicts,
                        )? {
                            books_count += 1;
                            if target_id != book_id {
                                remapped_book_ids.push(book_id.to_string());
                            }
                            updated_books.push(target_id);
                        }
                    }
                }
                if !books_vec.is_empty() {
                    record_domain("books");
                }
            }
        } else if key.starts_with("anno:") || key.starts_with("annotation:") {
            if let Ok(ann_val) = serde_json::from_str::<serde_json::Value>(value) {
                // An annotation carries its own ID. One without cannot be
                // stored as itself (the app would load it back ID-less).
                let Some(id) = ann_val
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|id| !id.is_empty())
                    .map(String::from)
                else {
                    continue;
                };
                let book_id = ann_val
                    .get("bookId")
                    .or_else(|| ann_val.get("book_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");

                let stamp = parse_sync_date(ann_val.get("updatedAt"))
                    .or_else(|| parse_sync_date(ann_val.get("createdAt")));
                if !book_id.is_empty()
                    && !tombstoned_annotations.contains(&id)
                    && !tombstoned_books.contains(book_id)
                    && !is_stale_child_of_deleted_book(connection, book_id, stamp)?
                    && upsert_annotation_of_local_book(
                        connection,
                        &id,
                        book_id,
                        &ann_val,
                        value,
                        &mut conflicts,
                    )?
                {
                    annotations_count += 1;
                    updated_annotations.push(id);
                    record_domain("annotations");
                }
            }
        } else if key == "annotations" {
            if let Ok(anns_vec) = serde_json::from_str::<Vec<serde_json::Value>>(value) {
                for a in &anns_vec {
                    if let Some(id) = a.get("id").and_then(|v| v.as_str()) {
                        let book_id = a
                            .get("bookId")
                            .or_else(|| a.get("book_id"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        let stamp = parse_sync_date(a.get("updatedAt"))
                            .or_else(|| parse_sync_date(a.get("createdAt")));
                        if !book_id.is_empty()
                            && !tombstoned_annotations.contains(id)
                            && !tombstoned_books.contains(book_id)
                            && !is_stale_child_of_deleted_book(connection, book_id, stamp)?
                        {
                            let ann_json = serde_json::to_string(a).unwrap_or_default();
                            if upsert_annotation_of_local_book(
                                connection,
                                id,
                                book_id,
                                a,
                                &ann_json,
                                &mut conflicts,
                            )? {
                                annotations_count += 1;
                                updated_annotations.push(id.to_string());
                            }
                        }
                    }
                }
                if !anns_vec.is_empty() {
                    record_domain("annotations");
                }
            }
        } else if key.starts_with("vocab:") || key.starts_with("vocabulary:") {
            if let Ok(term_val) = serde_json::from_str::<serde_json::Value>(value) {
                let term_id = term_val.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if !term_id.is_empty() && !tombstoned_vocabulary.contains(term_id) {
                    if let Some(id) = upsert_sync_vocabulary_term(connection, &term_val)? {
                        updated_vocabulary.push(id);
                        record_domain("vocabulary");
                    }
                }
            }
        } else if key == "vocabulary" {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(value) {
                if let Some(terms_vec) = parsed.as_array() {
                    for t in terms_vec {
                        let term_id = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        if !term_id.is_empty() && !tombstoned_vocabulary.contains(term_id) {
                            if let Some(id) = upsert_sync_vocabulary_term(connection, t)? {
                                updated_vocabulary.push(id);
                            }
                        }
                    }
                    if !terms_vec.is_empty() {
                        record_domain("vocabulary");
                    }
                } else {
                    let term_id = parsed.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    if !term_id.is_empty() && !tombstoned_vocabulary.contains(term_id) {
                        if let Some(id) = upsert_sync_vocabulary_term(connection, &parsed)? {
                            updated_vocabulary.push(id);
                            record_domain("vocabulary");
                        }
                    }
                }
            }
        } else if key.starts_with("rss_article:") {
            if let Ok(art_val) = serde_json::from_str::<serde_json::Value>(value) {
                let art_id = art_val.get("id").and_then(|v| v.as_str()).unwrap_or("");
                if !art_id.is_empty()
                    && !tombstoned_rss_articles.contains(art_id)
                    && !in_deleted_feed(&art_val)
                {
                    if let Some(id) = upsert_sync_rss_article(connection, &art_val)? {
                        updated_rss_articles.push(id);
                        record_domain("rss_articles");
                    }
                }
            }
        } else if key == "rss_articles" {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(value) {
                if let Some(arts_vec) = parsed.as_array() {
                    for a in arts_vec {
                        let art_id = a.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        if !art_id.is_empty()
                            && !tombstoned_rss_articles.contains(art_id)
                            && !in_deleted_feed(a)
                        {
                            if let Some(id) = upsert_sync_rss_article(connection, a)? {
                                updated_rss_articles.push(id);
                            }
                        }
                    }
                    if !arts_vec.is_empty() {
                        record_domain("rss_articles");
                    }
                }
            }
        } else if is_syncable_kv_key(key) {
            if let Some(book_id) = key.strip_prefix("cover:") {
                if tombstoned_books.contains(book_id) {
                    continue;
                }
                let stamp = serde_json::from_str::<serde_json::Value>(value)
                    .ok()
                    .and_then(|v| parse_sync_date(v.get("updatedAt")));
                if is_stale_child_of_deleted_book(connection, book_id, stamp)? {
                    continue;
                }
                if merge_synced_cover(connection, book_id, value)? {
                    record_domain(key);
                    continue;
                }
            }
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(value) {
                match key.as_str() {
                    "settings" => {
                        merge_settings_state(connection, &parsed)?;
                    }
                    "reading_stats" => {
                        merge_stats_state(connection, &parsed)?;
                    }
                    "collections" => {
                        collections.extend(parsed.as_array().cloned().unwrap_or_default());
                    }
                    key if key.starts_with("collection:") => collections.push(parsed),
                    _ => {}
                }
            }
            connection.execute(
                "INSERT INTO kv_store(key, value, updated_at) VALUES(?1, ?2, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = unixepoch()",
                params![key, value],
            )?;
            record_domain(key);
        }
    }

    merge_library_state(connection, &collections, &collected_tombstones)?;

    if !updated_rss_articles.is_empty()
        || !deleted_rss_articles.is_empty()
        || domains_updated
            .iter()
            .any(|d| d == "rss_feeds" || d == "rss_articles")
    {
        connection.execute(
            "UPDATE rss_feeds
             SET unread_count = (
                 SELECT COUNT(*) FROM rss_articles
                 WHERE rss_articles.feed_id = rss_feeds.id AND rss_articles.is_read = 0
             )",
            [],
        )?;
    }

    fn dedup(v: &mut Vec<String>) {
        let mut seen = std::collections::HashSet::new();
        v.retain(|item| seen.insert(item.clone()));
    }
    dedup(&mut updated_books);
    dedup(&mut remapped_book_ids);
    dedup(&mut deleted_books);
    dedup(&mut updated_annotations);
    dedup(&mut deleted_annotations);
    dedup(&mut updated_vocabulary);
    dedup(&mut deleted_vocabulary);
    dedup(&mut updated_rss_articles);
    dedup(&mut deleted_rss_articles);

    Ok(SyncMergeResult {
        domains_updated,
        books_count,
        annotations_count,
        updated_books,
        remapped_book_ids,
        deleted_books,
        updated_annotations,
        deleted_annotations,
        updated_vocabulary,
        deleted_vocabulary,
        updated_rss_articles,
        deleted_rss_articles,
        conflicts,
    })
}

pub fn sqlite_merge_sync_entries(
    app: AppHandle,
    entries: std::collections::HashMap<String, String>,
) -> Result<SyncMergeResult, AppError> {
    let app_data_dir = app.path().app_data_dir().ok();
    crate::database::with_merge_connection(&app, |connection| {
        sqlite_merge_sync_entries_with_dir(connection, entries, app_data_dir.as_deref())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::test_support::*;

    fn book_tombstone(id: &str) -> std::collections::HashMap<String, String> {
        std::collections::HashMap::from([(
            "deletion_tombstones".to_string(),
            format!(
                r#"[{{"entityId":"{id}","entityType":"book","deletedAt":"2026-10-01T00:00:00Z"}}]"#
            ),
        )])
    }

    #[test]
    fn sync_book_tombstone_removes_every_related_row_and_cache_file() {
        let conn = setup_db();
        let dir = tempfile::tempdir().unwrap();
        seed_book(&conn, "gone", "Gone");
        seed_book(&conn, "kept", "Kept");
        let cache = materialized_book_path_in_dir(dir.path(), "gone");
        fs::create_dir_all(cache.parent().unwrap()).unwrap();
        fs::write(&cache, b"epub").unwrap();

        let result =
            sqlite_merge_sync_entries_with_dir(&conn, book_tombstone("gone"), Some(dir.path()))
                .unwrap();

        assert_eq!(result.deleted_books, ["gone"]);
        assert_eq!(rows_for_book(&conn, "gone"), []);
        assert_eq!(rows_for_book(&conn, "kept").len(), 6);
        assert!(!cache.exists());
    }

    /// Tombstone deletes ignored their errors (`let _ =`), so a failure left
    /// the book half-deleted while the merge reported success.
    #[test]
    fn sync_tombstone_failure_rolls_back_the_merge() {
        let conn = setup_db();
        seed_book(&conn, "b1", "Book");
        conn.execute_batch(
            "CREATE TRIGGER fail_meta_delete BEFORE DELETE ON book_metadata
             BEGIN SELECT RAISE(ABORT, 'boom'); END;",
        )
        .unwrap();
        let mut entries = book_tombstone("b1");
        entries.insert("vocab:v1".into(), r#"{"id":"v1","term":"word"}"#.into());

        assert!(sqlite_merge_sync_entries_with_dir(&conn, entries, None).is_err());
        assert_eq!(rows_for_book(&conn, "b1").len(), 6);
        let kv_tombstones: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM kv_store WHERE key = 'deletion_tombstones'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kv_tombstones, 0, "nothing of the failed merge is kept");
    }

    fn kv_value(conn: &Connection, key: &str) -> Option<String> {
        conn.query_row(
            "SELECT value FROM kv_store WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()
        .unwrap()
    }

    fn feed(id: &str, title: &str, fetched: i64) -> String {
        format!(
            r#"{{"id":"{id}","title":"{title}","url":"https://news.example/rss","siteUrl":null,"description":null,"iconUrl":null,"lastFetched":{fetched},"addedAt":1000,"errorMessage":null,"unreadCount":4}}"#
        )
    }

    /// #262: feeds were kept as an unread kv value and never reached the table.
    #[test]
    fn synced_feeds_are_stored_without_replacing_newer_details() {
        let conn = setup_db();
        let result = merge_one(&conn, "rss_feed:f1", &feed("f1", "News", 5000));
        assert!(result.domains_updated.contains(&"rss_feeds".to_string()));
        merge_one(
            &conn,
            "rss_feeds",
            &format!("[{}]", feed("f1", "Old", 4000)),
        );
        let feeds = sqlite_get_rss_feeds_inner(&conn).unwrap();
        assert_eq!(feeds.len(), 1);
        assert_eq!(&*feeds[0].title, "News");
        assert_eq!(feeds[0].last_fetched, Some(5000));
        merge_one(&conn, "rss_feed:f1", &feed("f1", "Newest", 6000));
        assert_eq!(
            &*sqlite_get_rss_feeds_inner(&conn).unwrap()[0].title,
            "Newest"
        );
    }

    #[test]
    fn an_article_before_its_feed_shows_no_blank_feed() {
        let conn = setup_db();
        let article =
            r#"{"id":"a1","feedId":"f1","title":"T","url":"https://e.x/1","content":"c"}"#;
        merge_one(&conn, "rss_article:a1", article);
        assert!(sqlite_get_rss_feeds_inner(&conn).unwrap().is_empty());
        let sent = collect_sqlite_sync_entries_inner(&conn, false).unwrap();
        assert!(!sent.iter().any(|entry| entry.key.starts_with("rss_")));

        merge_one(&conn, "rss_feed:f1", &feed("f1", "News", 1));
        assert_eq!(
            &*sqlite_get_rss_feeds_inner(&conn).unwrap()[0].title,
            "News"
        );
        let sent = collect_sqlite_sync_entries_inner(&conn, false).unwrap();
        assert!(sent.iter().any(|entry| entry.key == "rss_article:a1"));
    }

    #[test]
    fn a_feed_both_devices_added_stays_one_feed() {
        let conn = setup_db();
        merge_one(&conn, "rss_feed:mine", &feed("mine", "News", 1));
        merge_one(
            &conn,
            "rss_article:a1",
            r#"{"id":"a1","feedId":"theirs","title":"T","url":"https://e.x/1"}"#,
        );
        merge_one(&conn, "rss_feed:theirs", &feed("theirs", "News", 2));
        merge_one(
            &conn,
            "rss_article:a2",
            r#"{"id":"a2","feedId":"theirs","title":"T","url":"https://e.x/2"}"#,
        );
        assert_eq!(sqlite_get_rss_feeds_inner(&conn).unwrap().len(), 1);
        let articles = sqlite_get_rss_articles_inner(&conn, Some("mine"), None, None).unwrap();
        assert_eq!(articles.len(), 2);
    }

    /// #270: the batch that deletes a feed still carries its articles.
    #[test]
    fn articles_of_a_feed_deleted_in_the_same_batch_do_not_return() {
        let conn = setup_db();
        let entries = std::collections::HashMap::from([
            (
                "tomb:feed:f1".to_string(),
                r#"{"entityId":"f1","entityType":"feed","deletedAt":"2026-12-01T00:00:00Z"}"#
                    .to_string(),
            ),
            ("rss_feed:f1".to_string(), feed("f1", "News", 1)),
            (
                "rss_article:a1".to_string(),
                r#"{"id":"a1","feedId":"f1","title":"T","url":"https://e.x/1"}"#.to_string(),
            ),
        ]);
        sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        let rows: i64 = conn
            .query_row(
                "SELECT (SELECT COUNT(*) FROM rss_feeds) + (SELECT COUNT(*) FROM rss_articles)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(rows, 0);
    }

    /// #267: an update without them erased the saved flag, dates and full text.
    #[test]
    fn a_synced_article_keeps_what_the_update_lacks() {
        let conn = setup_db();
        seed_feed(&conn, "f1");
        merge_one(
            &conn,
            "rss_article:a1",
            r#"{"id":"a1","feedId":"f1","title":"T","url":"https://e.x/1","author":"A","content":"c","fullContent":"full","isSaved":true,"publishedAt":5000,"fetchedAt":6000}"#,
        );
        merge_one(
            &conn,
            "rss_article:a1",
            r#"{"id":"a1","feedId":"f1","title":"T","url":"https://e.x/1","author":null,"content":"","publishedAt":null}"#,
        );
        let article = &sqlite_get_rss_articles_inner(&conn, None, None, None).unwrap()[0];
        assert!(article.is_saved);
        assert_eq!(article.author.as_deref(), Some("A"));
        assert_eq!(article.published_at, Some(5000));
        assert_eq!(article.fetched_at, Some(6000));
        let content = sqlite_get_rss_article_content_inner(&conn, "a1")
            .unwrap()
            .unwrap();
        assert_eq!(&*content.content, "c");
        assert_eq!(content.full_content.as_deref(), Some("full"));

        merge_one(
            &conn,
            "rss_article:a2",
            r#"{"id":"a2","feedId":"f1","title":"T","url":"https://e.x/2"}"#,
        );
        let undated = sqlite_get_rss_article_inner(&conn, "a2").unwrap().unwrap();
        assert_eq!(undated.published_at, None, "not 1970");
    }

    /// #266
    #[test]
    fn a_word_looked_up_on_both_devices_is_merged_with_all_its_details() {
        let conn = setup_db();
        merge_one(
            &conn,
            "vocab:mine",
            r#"{"id":"mine","term":"Ephemeral","normalizedTerm":"ephemeral","language":"en","meanings":[{"provider":"a"}],"providerHistory":["a"],"createdAt":100,"updatedAt":2000,"lookupCount":2,"tags":["x"],"contexts":["one"]}"#,
        );
        let result = merge_one(
            &conn,
            "vocab:theirs",
            r#"{"id":"theirs","term":"ephemeral","normalizedTerm":"ephemeral","language":"en","meanings":[{"provider":"b"}],"providerHistory":["b"],"createdAt":200,"updatedAt":1000,"lookupCount":7,"tags":["y"],"contexts":["two"]}"#,
        );
        assert_eq!(result.updated_vocabulary, vec!["mine".to_string()]);
        let terms = sqlite_get_vocabulary_terms_inner(&conn).unwrap();
        assert_eq!(terms.len(), 1);
        let term = &terms[0];
        assert_eq!(&*term.id, "mine");
        assert_eq!(term.lookup_count, Some(7));
        assert_eq!(term.tags_json.as_deref(), Some(r#"["x","y"]"#));
        assert_eq!(term.contexts_json.as_deref(), Some(r#"["one","two"]"#));
        assert!(term.meanings_json.contains("\"a\"") && term.meanings_json.contains("\"b\""));

        // Sent on with every detail.
        let sent = collect_sqlite_sync_entries_inner(&conn, false).unwrap();
        let sent = &sent.iter().find(|e| e.key == "vocab:mine").unwrap().value;
        let sent: serde_json::Value = serde_json::from_str(sent).unwrap();
        assert_eq!(sent["lookupCount"], 7);
        assert_eq!(sent["contexts"], serde_json::json!(["one", "two"]));
    }

    #[test]
    fn a_word_without_dates_does_not_replace_a_dated_one() {
        let conn = setup_db();
        merge_one(
            &conn,
            "vocab:v1",
            r#"{"id":"v1","term":"word","language":"en","meanings":["mine"],"createdAt":100}"#,
        );
        let result = merge_one(
            &conn,
            "vocab:v1",
            r#"{"id":"v1","term":"word","language":"en","meanings":["theirs"]}"#,
        );
        assert!(result.updated_vocabulary.is_empty());
    }

    /// #269: annotations and covers of a book that is stored here under
    /// another id went to a book that does not exist.
    #[test]
    fn annotations_and_cover_follow_a_book_stored_under_another_id() {
        let conn = setup_db();
        merge_one(
            &conn,
            "book:mine",
            r#"{"id":"mine","title":"Dune","contentHash":"HASH"}"#,
        );
        let anno = |id: &str| {
            format!(r#"{{"id":"{id}","bookId":"theirs","selectedText":"x","createdAt":5}}"#)
        };
        // One arrives before the book is known to be the same.
        merge_one(&conn, "anno:theirs:early", &anno("early"));
        let result = sqlite_merge_sync_entries_inner(
            &conn,
            std::collections::HashMap::from([
                ("anno:theirs:a1".to_string(), anno("a1")),
                (
                    "book:theirs".to_string(),
                    r#"{"id":"theirs","title":"Dune","contentHash":"hash"}"#.to_string(),
                ),
                (
                    "cover:theirs".to_string(),
                    r#"{"id":"theirs","dataUrl":"data:image/png;base64,AAAA","updatedAt":"2026-12-01T00:00:00.000Z"}"#.to_string(),
                ),
            ]),
        )
        .unwrap();
        assert_eq!(result.remapped_book_ids, vec!["theirs".to_string()]);
        // And one later, on its own.
        merge_one(&conn, "anno:theirs:late", &anno("late"));

        let annotations = sqlite_get_book_annotations_inner(&conn, "mine").unwrap();
        assert_eq!(annotations.len(), 3);
        assert!(annotations.iter().all(|a| a.contains(r#""bookId":"mine""#)));
        assert_eq!(
            sqlite_get_cover_image_inner(&conn, "mine")
                .unwrap()
                .as_deref(),
            Some("data:image/png;base64,AAAA")
        );
        let books: Vec<String> = conn
            .prepare("SELECT id FROM books")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(books, ["mine"]);
    }

    /// #268: covers were kept a second time in kv_store, unread.
    #[test]
    fn a_synced_cover_is_stored_as_the_books_cover_and_can_be_removed() {
        let conn = setup_db();
        merge_one(&conn, "book:b1", r#"{"id":"b1","title":"Dune"}"#);
        let cover = |data: &str, at: &str, removed: bool| {
            format!(
                r#"{{"id":"b1","dataUrl":"data:image/png;base64,{data}","updatedAt":"{at}","removed":{removed}}}"#
            )
        };
        merge_one(
            &conn,
            "cover:b1",
            &cover("AAAA", "2026-12-02T00:00:00.000Z", false),
        );
        assert!(kv_value(&conn, "cover:b1").is_none());
        // An older cover does not replace it.
        merge_one(
            &conn,
            "cover:b1",
            &cover("BBBB", "2026-12-01T00:00:00.000Z", false),
        );
        assert_eq!(
            sqlite_get_cover_image_inner(&conn, "b1")
                .unwrap()
                .as_deref(),
            Some("data:image/png;base64,AAAA")
        );
        merge_one(
            &conn,
            "cover:b1",
            &cover("AAAA", "2026-12-03T00:00:00.000Z", true),
        );
        assert!(sqlite_get_cover_image_inner(&conn, "b1").unwrap().is_none());

        // The removal is sent on.
        let sent = collect_sqlite_sync_entries_inner(&conn, false).unwrap();
        let sent = &sent.iter().find(|e| e.key == "cover:b1").unwrap().value;
        let sent: serde_json::Value = serde_json::from_str(sent).unwrap();
        assert_eq!(sent["removed"], true);
        assert_eq!(sent["updatedAt"], "2026-12-03T00:00:00.000Z");
    }

    /// #270: the hash was compared case-sensitively, and a book imported again
    /// was deleted for as long as the old deletion was remembered.
    #[test]
    fn a_deletion_by_content_covers_every_spelling_but_not_a_new_import() {
        let conn = setup_db();
        let tombstone = (
            "tomb:book:old".to_string(),
            r#"{"entityId":"old","entityType":"book","contentHash":"abc","deletedAt":"2026-12-10T00:00:00Z"}"#.to_string(),
        );
        let result = sqlite_merge_sync_entries_inner(
            &conn,
            std::collections::HashMap::from([
                tombstone,
                (
                    "book:copy".to_string(),
                    r#"{"id":"copy","title":"T","contentHash":"ABC","addedAt":"2026-12-01T00:00:00Z"}"#.to_string(),
                ),
                (
                    "book:again".to_string(),
                    r#"{"id":"again","title":"T","contentHash":"ABC","addedAt":"2026-12-11T00:00:00Z"}"#.to_string(),
                ),
            ]),
        )
        .unwrap();
        assert_eq!(result.updated_books, vec!["again".to_string()]);
    }

    #[test]
    fn a_never_edited_copy_does_not_replace_an_edited_annotation() {
        let conn = setup_db();
        merge_one(
            &conn,
            "anno:b1:a1",
            r#"{"id":"a1","bookId":"b1","noteContent":"mine","createdAt":100,"updatedAt":200}"#,
        );
        let result = merge_one(
            &conn,
            "anno:b1:a1",
            r#"{"id":"a1","bookId":"b1","createdAt":100}"#,
        );
        assert!(result.updated_annotations.is_empty());
    }

    #[test]
    fn an_audiobook_streamed_from_the_web_keeps_its_parts() {
        let conn = setup_db();
        merge_one(
            &conn,
            "book:b1",
            r#"{"id":"b1","title":"T","format":"audiobook","audioTrack":{"filePath":"/theirs","parts":[{"url":"https://a.example/1.mp3"},{"url":"file:///etc/passwd"}]}}"#,
        );
        let book = stored_book(&conn, "b1");
        assert_eq!(book["filePath"], "https://a.example/1.mp3");
        assert_eq!(book["syncedWithoutFile"], false);
        assert_eq!(book["audioTrack"]["filePath"], "https://a.example/1.mp3");
        assert_eq!(book["audioTrack"]["parts"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn an_older_synced_note_does_not_replace_a_newer_local_edit() {
        let conn = setup_db();
        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "anno:b1:a1".to_string(),
            r#"{"id":"a1","bookId":"b1","note":"new","updatedAt":2000}"#.to_string(),
        );
        sqlite_merge_sync_entries_inner(&conn, entries).unwrap();

        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "anno:b1:a1".to_string(),
            r#"{"id":"a1","bookId":"b1","note":"old","updatedAt":1000}"#.to_string(),
        );
        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert!(res.updated_annotations.is_empty());
        let anns = sqlite_get_book_annotations_inner(&conn, "b1").unwrap();
        assert!(anns[0].contains("\"new\""), "{anns:?}");

        // A newer one does, in the bulk form too.
        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "annotations".to_string(),
            r#"[{"id":"a1","bookId":"b1","note":"newest","updatedAt":"2030-01-01T00:00:00Z"}]"#
                .to_string(),
        );
        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert_eq!(res.updated_annotations, vec!["a1".to_string()]);
        let anns = sqlite_get_book_annotations_inner(&conn, "b1").unwrap();
        assert!(anns[0].contains("newest"), "{anns:?}");
    }

    #[test]
    fn an_older_synced_word_does_not_replace_a_newer_one() {
        let conn = setup_db();
        let term = |meaning: &str, created: i64, updated: i64| {
            format!(
                r#"{{"id":"v1","term":"ephemeral","language":"en","meanings":["{meaning}"],"createdAt":{created},"updatedAt":{updated}}}"#
            )
        };
        let mut entries = std::collections::HashMap::new();
        entries.insert("vocab:v1".to_string(), term("new", 500, 2000));
        sqlite_merge_sync_entries_inner(&conn, entries).unwrap();

        let mut entries = std::collections::HashMap::new();
        entries.insert("vocab:v1".to_string(), term("old", 100, 1000));
        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert!(res.updated_vocabulary.is_empty());
        let (meanings, created): (String, i64) = conn
            .query_row(
                "SELECT meanings_json, created_at FROM vocabulary WHERE id = 'v1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(meanings.contains("new"));
        assert_eq!(created, 500);

        // Newer wins, and the earliest creation date is kept.
        let mut entries = std::collections::HashMap::new();
        entries.insert("vocab:v1".to_string(), term("newest", 900, 3000));
        sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        let (meanings, created): (String, i64) = conn
            .query_row(
                "SELECT meanings_json, created_at FROM vocabulary WHERE id = 'v1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(meanings.contains("newest"));
        assert_eq!(created, 500);
    }

    #[test]
    fn synced_articles_keep_read_favorite_and_furthest_progress() {
        let conn = setup_db();
        seed_feed(&conn, "f1");
        let article = |read: bool, fav: bool, progress: f64| {
            format!(
                r#"{{"id":"art1","feedId":"f1","title":"T","url":"https://e.x/1","isRead":{read},"isFavorite":{fav},"progress":{progress}}}"#
            )
        };
        let mut entries = std::collections::HashMap::new();
        entries.insert("rss_article:art1".to_string(), article(true, true, 0.8));
        sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        let mut entries = std::collections::HashMap::new();
        entries.insert("rss_article:art1".to_string(), article(false, false, 0.2));
        sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        let (read, fav, progress): (bool, bool, f64) = conn
            .query_row(
                "SELECT is_read, is_favorite, progress FROM rss_articles WHERE id = 'art1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(read && fav);
        assert_eq!(progress, 0.8);
    }

    #[test]
    fn a_merge_that_fails_halfway_changes_nothing() {
        let conn = setup_db();
        // The eleventh new kv_store row fails, so ten are written first.
        conn.execute_batch(
            "CREATE TRIGGER fail_eleventh BEFORE INSERT ON kv_store
             WHEN (SELECT COUNT(*) FROM kv_store) >= 10
             BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        )
        .unwrap();
        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "books".to_string(),
            r#"[{"id":"b1","title":"Dune"}]"#.to_string(),
        );
        for i in 0..30 {
            entries.insert(format!("collection:c{i}"), r#"{"ok":true}"#.to_string());
        }
        assert!(sqlite_merge_sync_entries_inner(&conn, entries).is_err());
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM kv_store", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0);
        assert!(sqlite_get_book_metadata_inner(&conn, "b1")
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_peer_cannot_plant_file_paths_in_a_synced_book() {
        let conn = setup_db();
        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "book:b1".to_string(),
            r#"{"id":"b1","title":"Dune","filePath":"/home/me/.ssh/id_ed25519","storagePath":"../theorem.db","file_path":"x","syncedWithoutFile":false,"coverPath":"file:///etc/passwd"}"#.to_string(),
        );
        sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        let meta: serde_json::Value = serde_json::from_str(
            &sqlite_get_book_metadata_inner(&conn, "b1")
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        for field in ["filePath", "storagePath", "file_path", "coverPath"] {
            assert!(
                meta.get(field).is_none(),
                "{field} came from the peer: {meta}"
            );
        }
        assert_eq!(meta["title"], "Dune");
        // A new book from a peer has no local file yet.
        assert_eq!(meta["syncedWithoutFile"], true);

        // An existing local path survives a peer's attempt to replace it, and
        // an inline cover image is still accepted.
        conn.execute(
            "UPDATE book_metadata SET metadata_json = ?1 WHERE book_id = 'b1'",
            params![r#"{"id":"b1","title":"Dune","filePath":"/books/dune.epub"}"#],
        )
        .unwrap();
        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "book:b1".to_string(),
            r#"{"id":"b1","title":"Dune Messiah","filePath":"/etc/shadow","coverPath":"data:image/webp;base64,AAAA"}"#.to_string(),
        );
        sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        let meta: serde_json::Value = serde_json::from_str(
            &sqlite_get_book_metadata_inner(&conn, "b1")
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(meta["filePath"], "/books/dune.epub");
        assert_eq!(meta["title"], "Dune Messiah");
        assert_eq!(meta["coverPath"], "data:image/webp;base64,AAAA");
    }

    #[test]
    fn the_newer_edit_and_the_newer_read_win_in_the_database() {
        let conn = setup_db();
        let merge = |json: &str| {
            let mut entries = std::collections::HashMap::new();
            entries.insert("book:b1".to_string(), json.to_string());
            sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        };
        merge(
            r#"{"id":"b1","title":"Dune","isFavorite":false,"tags":[],"metadataUpdatedAt":"2026-05-02T00:00:00Z","progress":0.1,"lastReadAt":"2026-05-03T00:00:00Z"}"#,
        );
        // An older copy: favourite and tag it had, and further progress read earlier.
        merge(
            r#"{"id":"b1","title":"Dune (old)","isFavorite":true,"tags":["sf"],"metadataUpdatedAt":"2026-05-01T00:00:00Z","progress":0.9,"lastReadAt":"2026-05-01T00:00:00Z"}"#,
        );
        let book = stored_book(&conn, "b1");
        assert_eq!(book["title"], "Dune");
        assert_eq!(book["isFavorite"], false);
        assert_eq!(book["tags"], serde_json::json!([]));
        assert_eq!(book["progress"], 0.1);

        // A copy without stamps (an older app) does not override stamped edits.
        merge(r#"{"id":"b1","title":"Legacy","isFavorite":true,"progress":0.5}"#);
        let book = stored_book(&conn, "b1");
        assert_eq!(book["title"], "Dune");
        assert_eq!(book["isFavorite"], false);
        assert_eq!(book["progress"], 0.1);

        // A newer edit and a newer read win, removals included.
        merge(
            r#"{"id":"b1","title":"Dune Messiah","isFavorite":false,"tags":["classic"],"metadataUpdatedAt":"2026-06-01T00:00:00Z","progress":0.4,"lastReadAt":"2026-06-01T00:00:00Z"}"#,
        );
        let book = stored_book(&conn, "b1");
        assert_eq!(book["title"], "Dune Messiah");
        assert_eq!(book["tags"], serde_json::json!(["classic"]));
        assert_eq!(book["progress"], 0.4);
    }

    #[test]
    fn removed_metadata_stays_removed_and_stale_titles_do_not_replace_search_terms() {
        let conn = setup_db();
        for value in [
            serde_json::json!({"id":"b1", "title":"Original", "author":"Old author", "rating":5, "series":"Old series", "metadataUpdatedAt":"2026-11-04T10:00:00Z"}),
            serde_json::json!({"id":"b1", "title":"Edited", "author":"New author", "metadataUpdatedAt":"2026-11-05T10:00:00Z"}),
            serde_json::json!({"id":"b1", "title":"Original", "author":"Old author", "rating":5, "series":"Old series", "metadataUpdatedAt":"2026-11-04T10:00:00Z", "progress":0.8, "lastReadAt":"2026-11-05T11:00:00Z"}),
        ] {
            let entries = std::collections::HashMap::from([("book:b1".into(), value.to_string())]);
            sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        }
        let book = stored_book(&conn, "b1");
        assert_eq!(book["title"], "Edited");
        assert!(book.get("rating").is_none());
        assert!(book.get("series").is_none());
        assert_eq!(book["progress"], 0.8);
        let indexed: (String, String) = conn
            .query_row(
                "SELECT title, author FROM books_fts WHERE id = 'b1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(indexed, ("Edited".into(), "New author".into()));
    }

    #[test]
    fn an_annotation_entry_without_its_id_is_not_stored() {
        let conn = setup_db();
        let result = merge_one(
            &conn,
            "anno:b1:undefined",
            r#"{"bookId":"b1","type":"highlight","location":"x","selectedText":"no id"}"#,
        );
        assert!(result.updated_annotations.is_empty());
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM book_annotations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn an_annotation_received_again_unchanged_is_not_rewritten() {
        let conn = setup_db();
        let record = r#"{"id":"a1","bookId":"b1","note":"n","updatedAt":5}"#;
        let first = merge_one(&conn, "anno:b1:a1", record);
        assert_eq!(first.updated_annotations, vec!["a1".to_string()]);
        let stamp = |c: &Connection| -> i64 {
            c.query_row(
                "SELECT updated_at FROM book_annotations WHERE id = 'a1'",
                [],
                |r| r.get(0),
            )
            .unwrap()
        };
        conn.execute("UPDATE book_annotations SET updated_at = 1", [])
            .unwrap();
        // The same record again (its book's other annotation changed).
        let again = merge_one(&conn, "anno:b1:a1", record);
        assert!(again.updated_annotations.is_empty());
        assert!(!again.domains_updated.contains(&"annotations".to_string()));
        assert_eq!(stamp(&conn), 1, "not written again");
        // A changed one still is.
        let edited = r#"{"id":"a1","bookId":"b1","note":"n2","updatedAt":6}"#;
        let changed = merge_one(&conn, "anno:b1:a1", edited);
        assert_eq!(changed.updated_annotations, vec!["a1".to_string()]);
    }

    #[test]
    fn an_unchanged_synced_book_is_not_rewritten() {
        let conn = setup_db();
        let entry = || {
            let mut entries = std::collections::HashMap::new();
            entries.insert(
                "book:b1".to_string(),
                r#"{"id":"b1","title":"Dune"}"#.to_string(),
            );
            entries
        };
        let first = sqlite_merge_sync_entries_inner(&conn, entry()).unwrap();
        assert_eq!(first.updated_books, vec!["b1".to_string()]);
        conn.execute(
            "UPDATE book_metadata SET updated_at = 1 WHERE book_id = 'b1'",
            [],
        )
        .unwrap();
        let again = sqlite_merge_sync_entries_inner(&conn, entry()).unwrap();
        assert!(again.updated_books.is_empty());
        assert_eq!(again.books_count, 0);
        let stamp: i64 = conn
            .query_row(
                "SELECT updated_at FROM book_metadata WHERE book_id = 'b1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stamp, 1, "the row was rewritten");
        assert_eq!(
            sqlite_search_books_inner(&conn, "Dune", 10).unwrap().len(),
            1
        );
    }

    #[test]
    fn book_ids_that_name_paths_are_not_merged() {
        let conn = setup_db();
        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "book:../../evil".to_string(),
            r#"{"title":"x"}"#.to_string(),
        );
        entries.insert(
            "books".to_string(),
            r#"[{"id":"/etc/passwd","title":"y"},{"id":"ok-1","title":"z"}]"#.to_string(),
        );
        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert_eq!(res.updated_books, vec!["ok-1".to_string()]);
        assert!(sqlite_get_book_metadata_inner(&conn, "../../evil")
            .unwrap()
            .is_none());
        assert!(sqlite_get_book_metadata_inner(&conn, "/etc/passwd")
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_peer_can_write_only_synced_keys() {
        let conn = setup_db();
        let mut entries = std::collections::HashMap::new();
        for key in [
            "settings",
            "reading_stats",
            "collections",
            "rss_feeds",
            "collection:c1",
            "cover:b1",
        ] {
            entries.insert(key.to_string(), r#"{"ok":true}"#.to_string());
        }
        for key in [
            "zustand:theorem-library",
            "persist:theorem-settings",
            "theorem-opds",
            "anything-else",
            "native-import-job:v1",
        ] {
            entries.insert(key.to_string(), r#"{"planted":true}"#.to_string());
        }
        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        for key in [
            "settings",
            "reading_stats",
            "collections",
            "rss_feeds",
            "collection:c1",
            "cover:b1",
        ] {
            assert!(kv_value(&conn, key).is_some(), "{key} should sync");
        }
        for key in [
            "zustand:theorem-library",
            "persist:theorem-settings",
            "theorem-opds",
            "anything-else",
            "native-import-job:v1",
        ] {
            assert!(
                kv_value(&conn, key).is_none(),
                "{key} must not be written by a peer"
            );
            assert!(!res.domains_updated.contains(&key.to_string()));
        }
    }

    #[test]
    fn test_sqlite_merge_sync_entries() {
        let conn = setup_db();
        seed_feed(&conn, "f1");
        let mut entries = std::collections::HashMap::new();

        entries.insert(
            "book:b1".to_string(),
            r#"{"id":"b1","title":"Dune","author":"Frank Herbert"}"#.to_string(),
        );
        entries.insert(
            "anno:b1:a1".to_string(),
            r#"{"id":"a1","bookId":"b1","text":"Fear is the mind-killer"}"#.to_string(),
        );
        entries.insert(
            "settings".to_string(),
            r#"{"fontSize":18,"theme":"sepia"}"#.to_string(),
        );

        entries.insert(
            "vocabulary".to_string(),
            r#"[{"id":"v1","term":"ephemeral","language":"en","meanings":[{"partOfSpeech":"adjective","definitions":[{"definition":"lasting a short time"}]}]}]"#.to_string(),
        );
        entries.insert(
            "rss_article:art1".to_string(),
            r#"{"id":"art1","feedId":"f1","title":"Test Article","url":"https://example.com/1","content":"Hello world"}"#.to_string(),
        );

        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert!(res.domains_updated.contains(&"books".to_string()));
        assert!(res.domains_updated.contains(&"annotations".to_string()));
        assert!(res.domains_updated.contains(&"settings".to_string()));
        assert!(res.domains_updated.contains(&"vocabulary".to_string()));
        assert!(res.domains_updated.contains(&"rss_articles".to_string()));
        assert_eq!(res.books_count, 1);
        assert_eq!(res.annotations_count, 1);
        assert_eq!(res.updated_books, vec!["b1".to_string()]);
        assert_eq!(res.updated_annotations, vec!["a1".to_string()]);
        assert_eq!(res.updated_vocabulary, vec!["v1".to_string()]);
        assert_eq!(res.updated_rss_articles, vec!["art1".to_string()]);

        // Verify book metadata and FTS
        let meta = sqlite_get_book_metadata_inner(&conn, "b1").unwrap();
        assert!(meta.is_some());
        assert!(meta.unwrap().contains("Frank Herbert"));

        let fts = sqlite_search_books_inner(&conn, "Dune", 10).unwrap();
        assert_eq!(fts.len(), 1);
        assert_eq!(fts[0].book_id, "b1");

        // Verify annotation
        let anns = sqlite_get_book_annotations_inner(&conn, "b1").unwrap();
        assert_eq!(anns.len(), 1);
        assert!(anns[0].contains("mind-killer"));

        // Verify vocabulary
        let vocab = sqlite_get_vocabulary_terms_inner(&conn).unwrap();
        assert_eq!(vocab.len(), 1);
        assert_eq!(&*vocab[0].term, "ephemeral");

        // Verify RSS article
        let arts = sqlite_get_rss_articles_inner(&conn, None, None, None).unwrap();
        assert_eq!(arts.len(), 1);
        assert_eq!(&*arts[0].title, "Test Article");

        // Verify settings in kv_store
        let settings = sqlite_get_kv_inner(&conn, "settings").unwrap();
        assert_eq!(
            settings,
            Some(r#"{"fontSize":18,"theme":"sepia"}"#.to_string())
        );

        // Test tombstone deletion
        let mut tombstone_entries = std::collections::HashMap::new();
        tombstone_entries.insert(
            "deletion_tombstones".to_string(),
            r#"[
                {"id":"b1","entityType":"book","deletedAt":1000},
                {"id":"a1","entityType":"annotation","deletedAt":1001},
                {"id":"v1","entityType":"vocabulary","deletedAt":1002},
                {"id":"art1","entityType":"rss_article","deletedAt":1003}
            ]"#
            .to_string(),
        );
        let del_res = sqlite_merge_sync_entries_inner(&conn, tombstone_entries).unwrap();
        assert!(del_res
            .domains_updated
            .contains(&"deletion_tombstones".to_string()));
        assert_eq!(del_res.deleted_books, vec!["b1".to_string()]);
        assert_eq!(del_res.deleted_annotations, vec!["a1".to_string()]);
        assert_eq!(del_res.deleted_vocabulary, vec!["v1".to_string()]);
        assert_eq!(del_res.deleted_rss_articles, vec!["art1".to_string()]);

        assert_eq!(sqlite_get_book_metadata_inner(&conn, "b1").unwrap(), None);
        assert_eq!(
            sqlite_get_book_annotations_inner(&conn, "b1")
                .unwrap()
                .len(),
            0
        );
        assert_eq!(
            sqlite_search_books_inner(&conn, "Dune", 10).unwrap().len(),
            0
        );
        assert_eq!(sqlite_get_vocabulary_terms_inner(&conn).unwrap().len(), 0);
        assert_eq!(
            sqlite_get_rss_articles_inner(&conn, None, None, None)
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn merge_sync_entries_never_resurrects_tombstoned_entities() {
        let conn = setup_db();
        sqlite_upsert_annotation_inner(&conn, "keep", "b1", r#"{"id":"keep","bookId":"b1"}"#)
            .unwrap();
        sqlite_upsert_annotation_inner(&conn, "a1", "b1", r#"{"id":"a1","bookId":"b1"}"#).unwrap();

        // The doc still carries the deleted annotation's per-entity key, the
        // full-list key and a book whose tombstone arrives in the same batch.
        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "deletion_tombstones".to_string(),
            r#"[{"entityId":"a1","entityType":"annotation","deletedAt":"2026-09-26T00:00:00Z"},
                {"entityId":"b2","entityType":"book","deletedAt":"2026-09-26T00:00:00Z"}]"#
                .to_string(),
        );
        entries.insert(
            "anno:b1:a1".to_string(),
            r#"{"id":"a1","bookId":"b1"}"#.to_string(),
        );
        entries.insert(
            "annotations".to_string(),
            r#"[{"id":"a1","bookId":"b1"},{"id":"a2","bookId":"b2"},{"id":"keep","bookId":"b1"}]"#
                .to_string(),
        );
        entries.insert(
            "anno:b2:a3".to_string(),
            r#"{"id":"a3","bookId":"b2"}"#.to_string(),
        );
        entries.insert(
            "book:b2".to_string(),
            r#"{"id":"b2","title":"Gone"}"#.to_string(),
        );
        entries.insert(
            "books".to_string(),
            r#"[{"id":"b2","title":"Gone"}]"#.to_string(),
        );

        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert_eq!(res.deleted_annotations, vec!["a1".to_string()]);
        assert_eq!(res.updated_annotations, vec!["keep".to_string()]);
        assert!(res.updated_books.is_empty());

        let all = sqlite_get_all_annotations_inner(&conn).unwrap();
        assert_eq!(all.len(), 1);
        assert!(all[0].contains("keep"));
        assert!(sqlite_get_book_annotations_inner(&conn, "b2")
            .unwrap()
            .is_empty());
        assert_eq!(sqlite_get_book_metadata_inner(&conn, "b2").unwrap(), None);
        assert!(sqlite_search_books_inner(&conn, "Gone", 10)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn test_sqlite_merge_sync_entries_preserves_local_paths() {
        let conn = setup_db();
        let temp_dir = tempfile::tempdir().unwrap();
        let book_cache_dir = temp_dir.path().join("book-cache");
        fs::create_dir_all(&book_cache_dir).unwrap();

        // 1. Existing local book with local paths
        sqlite_save_book_metadata_inner(
            &conn,
            "b1",
            r#"{"id":"b1","title":"Local Dune","author":"Frank Herbert","filePath":"/home/user/books/dune.epub","storagePath":"/app_data/book-cache/b1.book","syncedWithoutFile":false}"#,
        )
        .unwrap();

        // Also prepare b2 materialized in book_cache
        fs::write(book_cache_dir.join("b2.book"), b"dummy content").unwrap();

        // 2. Incoming sync entries
        let mut entries = std::collections::HashMap::new();
        // b1 has updated progress, but NO filePath, NO storagePath
        entries.insert(
            "book:b1".to_string(),
            r#"{"id":"b1","title":"Local Dune (Read)","author":"Frank Herbert","progress":0.75}"#
                .to_string(),
        );
        // b2 is new from peer, but already materialized on disk
        entries.insert(
            "book:b2".to_string(),
            r#"{"id":"b2","title":"Second Book","author":"Author Two"}"#.to_string(),
        );
        // b3 is new from peer and NOT on disk
        entries.insert(
            "book:b3".to_string(),
            r#"{"id":"b3","title":"Third Book","author":"Author Three"}"#.to_string(),
        );

        let res =
            sqlite_merge_sync_entries_with_dir(&conn, entries, Some(temp_dir.path())).unwrap();
        assert_eq!(res.books_count, 3);

        // Check b1: local paths preserved and syncedWithoutFile remains false
        let meta_b1: serde_json::Value = serde_json::from_str(
            &sqlite_get_book_metadata_inner(&conn, "b1")
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(meta_b1["title"], "Local Dune (Read)");
        assert_eq!(meta_b1["progress"], 0.75);
        assert_eq!(meta_b1["filePath"], "/home/user/books/dune.epub");
        assert_eq!(meta_b1["storagePath"], "/app_data/book-cache/b1.book");
        assert_eq!(meta_b1["syncedWithoutFile"], false);

        // Check b2: materialized file detected, syncedWithoutFile is false, storagePath populated
        let meta_b2: serde_json::Value = serde_json::from_str(
            &sqlite_get_book_metadata_inner(&conn, "b2")
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(meta_b2["title"], "Second Book");
        assert_eq!(meta_b2["syncedWithoutFile"], false);
        assert!(meta_b2["storagePath"]
            .as_str()
            .unwrap()
            .ends_with("b2.book"));

        // Check b3: not materialized, syncedWithoutFile is true
        let meta_b3: serde_json::Value = serde_json::from_str(
            &sqlite_get_book_metadata_inner(&conn, "b3")
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(meta_b3["title"], "Third Book");
        assert_eq!(meta_b3["syncedWithoutFile"], true);
    }

    #[test]
    fn synced_article_for_missing_feed_creates_stub_feed_and_succeeds() {
        let conn = setup_db();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();

        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "rss_article:art-fk-1".to_string(),
            r#"{
                "id": "art-fk-1",
                "feedId": "feed-missing-on-peer",
                "title": "Article Before Feed",
                "url": "https://example.com/1",
                "content": "<p>Body</p>",
                "fetchedAt": 1700000000000,
                "isRead": false,
                "isFavorite": false
            }"#
            .to_string(),
        );

        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert_eq!(res.updated_rss_articles, vec!["art-fk-1".to_string()]);

        let title: String = conn
            .query_row(
                "SELECT title FROM rss_articles WHERE id = 'art-fk-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(title, "Article Before Feed");

        let feed_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM rss_feeds WHERE id = 'feed-missing-on-peer')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(feed_exists);
    }

    #[test]
    fn incoming_audio_track_filepath_is_stripped_and_local_preserved() {
        let conn = setup_db();
        sqlite_save_book_metadata_inner(
            &conn,
            "b-local-audio",
            r#"{"id":"b-local-audio","title":"Dune","author":"Frank Herbert","audioTrack":{"filePath":"/local/path/dune.m4b","format":"m4b","durationSec":3600,"currentPositionSec":100,"playbackSpeed":1,"chapters":[],"lastListenedAt":"2026-11-01T10:00:00Z"}}"#,
        )
        .unwrap();

        let mut entries = std::collections::HashMap::new();
        // New peer book without local audio attached: peer's audioTrack + path must not leak onto device
        entries.insert(
            "book:b-no-audio".to_string(),
            r#"{"id":"b-no-audio","title":"Foundation","author":"Isaac Asimov","audioTrack":{"filePath":"/peer/secret/foundation.m4b","format":"m4b","durationSec":1800,"currentPositionSec":500,"playbackSpeed":1.2,"chapters":[]}}"#.to_string(),
        );
        // Existing local audio book with newer peer playback position + leaked peer path
        entries.insert(
            "book:b-local-audio".to_string(),
            r#"{"id":"b-local-audio","title":"Dune","author":"Frank Herbert","audioTrack":{"filePath":"/peer/leaked/dune.m4b","format":"m4b","durationSec":3600,"currentPositionSec":950,"playbackSpeed":1.5,"chapters":[],"lastListenedAt":"2026-11-02T12:00:00Z"}}"#.to_string(),
        );

        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert_eq!(res.books_count, 2);

        let no_audio_meta: serde_json::Value = serde_json::from_str(
            &sqlite_get_book_metadata_inner(&conn, "b-no-audio")
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert!(no_audio_meta.get("audioTrack").is_none());

        let local_audio_meta: serde_json::Value = serde_json::from_str(
            &sqlite_get_book_metadata_inner(&conn, "b-local-audio")
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            local_audio_meta["audioTrack"]["filePath"],
            "/local/path/dune.m4b"
        );
        assert_eq!(local_audio_meta["audioTrack"]["currentPositionSec"], 950);
    }

    #[test]
    fn sqlite_merge_deduplicates_offline_imports_by_content_hash() {
        let conn = setup_db();
        sqlite_save_book_metadata_inner(
            &conn,
            "local-uuid",
            r#"{"id":"local-uuid","title":"Dune","author":"Frank Herbert","contentHash":"SAMEHASH123","progress":0.2,"lastReadAt":"2026-11-01T00:00:00Z","syncedWithoutFile":false}"#,
        )
        .unwrap();

        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "book:remote-uuid".to_string(),
            r#"{"id":"remote-uuid","title":"Dune","author":"Frank Herbert","contentHash":"samehash123","progress":0.6,"lastReadAt":"2026-11-02T00:00:00Z"}"#.to_string(),
        );

        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert_eq!(res.updated_books, vec!["local-uuid".to_string()]);
        assert_eq!(res.remapped_book_ids, vec!["remote-uuid".to_string()]);
        assert_eq!(
            sqlite_get_book_metadata_inner(&conn, "remote-uuid").unwrap(),
            None
        );

        let local_meta: serde_json::Value = serde_json::from_str(
            &sqlite_get_book_metadata_inner(&conn, "local-uuid")
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(local_meta["id"], "local-uuid");
        assert_eq!(local_meta["progress"], 0.6);
        assert_eq!(local_meta["syncedWithoutFile"], false);
    }

    #[test]
    fn tombstone_with_content_hash_deletes_matching_duplicate_in_book_metadata() {
        let conn = setup_db();
        sqlite_save_book_metadata_inner(
            &conn,
            "local-dup",
            r#"{"id":"local-dup","title":"Dune","author":"Frank Herbert","contentHash":"SAMEHASH123"}"#,
        )
        .unwrap();

        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "tomb:book:remote-id".to_string(),
            r#"{"entityType":"book","entityId":"remote-id","deletedAt":"2026-11-02T00:00:00Z","contentHash":"samehash123"}"#.to_string(),
        );

        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert!(res.deleted_books.contains(&"local-dup".to_string()));
        assert_eq!(
            sqlite_get_book_metadata_inner(&conn, "local-dup").unwrap(),
            None
        );
    }

    #[test]
    fn legacy_feed_tombstone_deletes_the_feed_and_its_articles() {
        let conn = setup_db();
        seed_feed(&conn, "f1");
        sqlite_save_rss_article_inner(
            &conn,
            &RssArticleDto {
                id: "a1".into(),
                feed_id: "f1".into(),
                guid: None,
                title: "Article".into(),
                author: None,
                url: "https://example.com/a1".into(),
                summary: None,
                content_source: None,
                image_url: None,
                published_at: None,
                fetched_at: None,
                is_read: false,
                is_favorite: false,
                is_saved: false,
                progress: None,
            },
            Some("<p>body</p>"),
            None,
        )
        .unwrap();

        // Desktop clients wrote feed tombstones with entityType "feed";
        // per-item docs use "rss_feed". Both must delete the feed.
        merge_one(
            &conn,
            "tomb:feed:f1",
            r#"{"entityType":"feed","entityId":"f1","deletedAt":"2026-12-24T00:00:00Z"}"#,
        );
        assert!(sqlite_get_rss_feeds_inner(&conn).unwrap().is_empty());
        assert!(sqlite_get_rss_articles_inner(&conn, None, None, None)
            .unwrap()
            .is_empty());
        assert!(sqlite_get_rss_article_content_inner(&conn, "a1")
            .unwrap()
            .is_none());
    }

    #[test]
    fn feed_tombstone_preserves_highlighted_articles_and_allows_later_resubscribe() {
        let conn = setup_db();
        seed_feed(&conn, "f1");
        sqlite_save_rss_article_inner(
            &conn,
            &RssArticleDto {
                id: "a-ann".into(),
                feed_id: "f1".into(),
                guid: Some("g-ann".into()),
                title: "Annotated".into(),
                author: None,
                url: "https://example.com/ann".into(),
                summary: None,
                content_source: None,
                image_url: None,
                published_at: None,
                fetched_at: Some(1_000),
                is_read: false,
                is_favorite: false,
                is_saved: false,
                progress: None,
            },
            Some("<p>annotated body</p>"),
            None,
        )
        .unwrap();
        sqlite_save_rss_article_inner(
            &conn,
            &RssArticleDto {
                id: "a-plain".into(),
                feed_id: "f1".into(),
                guid: None,
                title: "Plain".into(),
                author: None,
                url: "https://example.com/plain".into(),
                summary: None,
                content_source: None,
                image_url: None,
                published_at: None,
                fetched_at: Some(1_000),
                is_read: false,
                is_favorite: false,
                is_saved: false,
                progress: None,
            },
            Some("<p>plain</p>"),
            None,
        )
        .unwrap();
        sqlite_upsert_annotation_inner(
            &conn,
            "hl1",
            "rss:a-ann",
            r#"{"id":"hl1","bookId":"rss:a-ann","type":"highlight","location":"loc1","createdAt":1000}"#,
        )
        .unwrap();

        merge_one(
            &conn,
            "tomb:feed:f1",
            r#"{"entityType":"feed","entityId":"f1","deletedAt":5000}"#,
        );
        assert!(sqlite_get_rss_feeds_inner(&conn).unwrap().is_empty());
        let kept = sqlite_get_rss_articles_inner(&conn, None, None, None).unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(&*kept[0].id, "a-ann");
        assert_eq!(&*kept[0].feed_id, "__saved_articles__");

        // Provisioning still includes archived articles without exposing the synthetic feed row.
        let provisioned = collect_sqlite_sync_entries_inner(&conn, false).unwrap();
        assert!(!provisioned
            .iter()
            .any(|e| e.key == "rss_feed:__saved_articles__"));
        assert!(provisioned.iter().any(|e| e.key == "rss_article:a-ann"));

        // Re-subscribing after deletion (addedAt = 6000 > deletedAt = 5000) revives the feed despite the stale tombstone.
        let mut resub = std::collections::HashMap::new();
        resub.insert(
            "tomb:feed:f1".to_string(),
            r#"{"entityType":"feed","entityId":"f1","deletedAt":5000}"#.to_string(),
        );
        resub.insert(
            "rss_feed:f1".to_string(),
            r#"{"id":"f1","title":"Re-added","url":"https://example.com/feed.xml","addedAt":6000,"lastFetched":6000}"#.to_string(),
        );
        resub.insert(
            "rss_article:a-ann".to_string(),
            r#"{"id":"a-ann","feedId":"f1","guid":"g-ann","title":"Annotated","url":"https://example.com/ann","fetchedAt":6000}"#.to_string(),
        );
        sqlite_merge_sync_entries_inner(&conn, resub).unwrap();
        let feeds = sqlite_get_rss_feeds_inner(&conn).unwrap();
        assert_eq!(feeds.len(), 1);
        let revived = sqlite_get_rss_article_inner(&conn, "a-ann")
            .unwrap()
            .unwrap();
        assert_eq!(&*revived.feed_id, "f1");
    }

    #[test]
    fn cross_version_rss_articles_coalesce_and_remap_annotations() {
        let conn = setup_db();
        seed_feed(&conn, "f1");
        sqlite_save_rss_article_inner(
            &conn,
            &RssArticleDto {
                id: "legacy-art-1".into(),
                feed_id: "f1".into(),
                guid: None,
                title: "Post".into(),
                author: None,
                url: "https://example.com/post-1/".into(),
                summary: None,
                content_source: None,
                image_url: None,
                published_at: None,
                fetched_at: Some(1_000),
                is_read: true,
                is_favorite: false,
                is_saved: false,
                progress: None,
            },
            Some("<p>body</p>"),
            None,
        )
        .unwrap();

        let mut incoming = std::collections::HashMap::new();
        incoming.insert(
            "rss_article:det-art-1".to_string(),
            r#"{"id":"det-art-1","feedId":"f1","guid":"post-guid-1","title":"Post","url":"https://example.com/post-1?utm_source=rss","fetchedAt":2000,"isFavorite":true}"#.to_string(),
        );
        incoming.insert(
            "anno:rss:det-art-1:hl-remote".to_string(),
            r#"{"id":"hl-remote","bookId":"rss:det-art-1","type":"highlight","location":"cfi1","selectedText":"hi","createdAt":2500}"#.to_string(),
        );
        sqlite_merge_sync_entries_inner(&conn, incoming).unwrap();

        let arts = sqlite_get_rss_articles_inner(&conn, None, None, None).unwrap();
        assert_eq!(arts.len(), 1);
        assert_eq!(&*arts[0].id, "legacy-art-1");
        assert!(arts[0].is_read);
        assert!(arts[0].is_favorite);
        assert_eq!(arts[0].guid.as_deref(), Some("post-guid-1"));

        let anns = sqlite_get_book_annotations_inner(&conn, "rss:legacy-art-1").unwrap();
        assert_eq!(anns.len(), 1);
        assert!(anns[0].contains(r#""bookId":"rss:legacy-art-1""#));
    }

    #[test]
    fn same_batch_vocab_article_and_cover_respect_tombstones() {
        let conn = setup_db();
        seed_feed(&conn, "f1");
        conn.execute(
            "INSERT INTO kv_store(key, value, updated_at) VALUES('cover:b-del', 'data:image/png;base64,abc', unixepoch())",
            [],
        )
        .unwrap();

        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "tomb:book:b-del".to_string(),
            r#"{"entityId":"b-del","entityType":"book","deletedAt":"2026-11-05T00:00:00Z"}"#
                .to_string(),
        );
        entries.insert(
            "tomb:vocabulary:v-del".to_string(),
            r#"{"entityId":"v-del","entityType":"vocabulary","deletedAt":"2026-11-05T00:00:00Z"}"#
                .to_string(),
        );
        entries.insert(
            "tomb:rss_article:art-del".to_string(),
            r#"{"entityId":"art-del","entityType":"rss_article","deletedAt":"2026-11-05T00:00:00Z"}"#
                .to_string(),
        );
        entries.insert(
            "cover:b-del".to_string(),
            r#"{"id":"b-del","dataUrl":"data:image/png;base64,stale"}"#.to_string(),
        );
        entries.insert(
            "vocab:v-del".to_string(),
            r#"{"id":"v-del","term":"ephemeral","language":"en"}"#.to_string(),
        );
        entries.insert(
            "rss_article:art-del".to_string(),
            r#"{"id":"art-del","feedId":"f1","title":"Deleted","url":"https://example.com/del","content":"body"}"#.to_string(),
        );

        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert_eq!(res.deleted_books, vec!["b-del".to_string()]);
        assert_eq!(res.deleted_vocabulary, vec!["v-del".to_string()]);
        assert_eq!(res.deleted_rss_articles, vec!["art-del".to_string()]);
        assert_eq!(kv_value(&conn, "cover:b-del"), None);
        assert!(sqlite_get_vocabulary_terms_inner(&conn).unwrap().is_empty());
        assert!(sqlite_get_rss_articles_inner(&conn, None, None, None)
            .unwrap()
            .is_empty());
    }

    /// #270: after the 90-day tombstone expires, a device that was offline
    /// must not bring a deleted book back through its `anno:` or `cover:`
    /// entries, which used to look like children arriving before their book.
    #[test]
    fn orphan_annotations_and_covers_of_a_long_deleted_book_do_not_resurrect_it() {
        let conn = setup_db();
        let deleted_at = chrono::Utc::now().timestamp_millis() - 100 * 86_400_000;
        let tombstone = format!(
            r#"{{"entityId":"gone","entityType":"book","deletedAt":{deleted_at},"contentHash":"HASH"}}"#
        );
        merge_one(&conn, "tomb:book:gone", &tombstone);

        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "anno:gone:a1".to_string(),
            format!(
                r#"{{"id":"a1","bookId":"gone","text":"stale","createdAt":{},"updatedAt":{}}}"#,
                deleted_at - 20_000,
                deleted_at - 10_000
            ),
        );
        entries.insert(
            "cover:gone".to_string(),
            format!(
                r#"{{"id":"gone","dataUrl":"data:image/png;base64,stale","updatedAt":{}}}"#,
                deleted_at - 10_000
            ),
        );
        entries.insert(
            "book:gone".to_string(),
            format!(
                r#"{{"id":"gone","title":"Ghost","addedAt":{},"updatedAt":{}}}"#,
                deleted_at - 50_000,
                deleted_at - 40_000
            ),
        );
        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert!(res.updated_books.is_empty());
        assert!(res.updated_annotations.is_empty());
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM books", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM book_annotations", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM covers", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(kv_value(&conn, "cover:gone"), None);
    }

    /// An edit made after the deletion is real even when its `book:` arrives
    /// later in the same batch.
    #[test]
    fn post_deletion_children_arriving_before_their_book_are_kept() {
        let conn = setup_db();
        let deleted_at = chrono::Utc::now().timestamp_millis() - 100 * 86_400_000;
        let tombstone =
            format!(r#"{{"entityId":"gone","entityType":"book","deletedAt":{deleted_at}}}"#);
        merge_one(&conn, "tomb:book:gone", &tombstone);

        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "anno:gone:a2".to_string(),
            format!(
                r#"{{"id":"a2","bookId":"gone","text":"fresh","createdAt":{},"updatedAt":{}}}"#,
                deleted_at + 5_000,
                deleted_at + 5_000
            ),
        );
        entries.insert(
            "cover:gone".to_string(),
            format!(
                r#"{{"id":"gone","dataUrl":"data:image/png;base64,fresh","updatedAt":{}}}"#,
                deleted_at + 5_000
            ),
        );
        let res = sqlite_merge_sync_entries_inner(&conn, entries).unwrap();
        assert_eq!(res.updated_annotations, vec!["a2".to_string()]);
        assert!(sqlite_get_cover_image_inner(&conn, "gone")
            .unwrap()
            .is_some());

        let book = format!(
            r#"{{"id":"gone","title":"Back","addedAt":{},"updatedAt":{},"coverUpdatedAt":{}}}"#,
            deleted_at + 1_000,
            deleted_at + 5_000,
            deleted_at + 5_000
        );
        merge_one(&conn, "book:gone", &book);
        assert_eq!(
            sqlite_get_book_metadata_inner(&conn, "gone")
                .unwrap()
                .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok())
                .and_then(|v| v.get("title").and_then(|t| t.as_str()).map(String::from)),
            Some("Back".to_string())
        );
    }

    /// A book imported again after its deletion (matching the old content hash)
    /// is a legitimate home for children stamped before that deletion.
    #[test]
    fn a_book_reimported_after_deletion_accepts_its_annotations() {
        let conn = setup_db();
        let deleted_at = chrono::Utc::now().timestamp_millis() - 100 * 86_400_000;
        let tombstone = format!(
            r#"{{"entityId":"gone","entityType":"book","deletedAt":{deleted_at},"contentHash":"HASH"}}"#
        );
        merge_one(&conn, "tomb:book:gone", &tombstone);

        let book = format!(
            r#"{{"id":"back","title":"Reimported","addedAt":{},"contentHash":"HASH"}}"#,
            deleted_at + 1_000
        );
        merge_one(&conn, "book:back", &book);
        let anno = format!(
            r#"{{"id":"a3","bookId":"back","text":"from backup","createdAt":{},"updatedAt":{}}}"#,
            deleted_at - 2_000,
            deleted_at - 1_000
        );
        let res = merge_one(&conn, "anno:back:a3", &anno);
        assert_eq!(res.updated_annotations, vec!["a3".to_string()]);
    }
}
