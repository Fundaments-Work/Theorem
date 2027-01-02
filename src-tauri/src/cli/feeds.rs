//! `theorem feeds` (RSS) and `theorem extract`.

use super::*;

#[derive(Subcommand)]
pub(super) enum FeedsCommand {
    /// List feeds with unread counts
    List,
    /// Subscribe to a new feed
    Add { url: String },
    /// Unsubscribe from a feed (by url or id)
    Remove { feed: String },
    /// Fetch every feed and merge new articles into the library
    Refresh,
    /// Import feeds from an OPML file
    Import {
        /// Path to OPML file
        file: PathBuf,
    },
    /// Export subscribed feeds to OPML format
    Export {
        /// Write to a file instead of stdout
        #[arg(long)]
        out: Option<PathBuf>,
    },
}

// Feeds live in SQLite (`rss_feeds`, `rss_articles`, `rss_article_content`),
// as the 1.6.0 app keeps them; parsing is the app's `rss_parser`. A removed
// feed leaves a tombstone in the library store, as the app's `removeFeed`.

/// Canonicalizes a feed or article URL identically to `normalizeFeedUrl` in
/// `src/core/lib/rss-identity.ts`.
fn normalize_feed_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower_head = trimmed.to_ascii_lowercase();
    if lower_head.starts_with("http://") || lower_head.starts_with("https://") {
        if let Ok(mut parsed) = url::Url::parse(trimmed) {
            let _ = parsed.set_port(None);
            parsed.set_fragment(None);
            let mut kept: Vec<(String, String)> = parsed
                .query_pairs()
                .filter(|(k, _)| !is_tracking_param(k))
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            kept.sort_by(|(ka, va), (kb, vb)| ka.cmp(kb).then_with(|| va.cmp(vb)));
            if kept.is_empty() {
                parsed.set_query(None);
            } else {
                let mut pairs = parsed.query_pairs_mut();
                pairs.clear();
                for (k, v) in &kept {
                    pairs.append_pair(k, v);
                }
            }
            let collapsed = collapse_slashes(parsed.path());
            let trimmed_path = collapsed.trim_end_matches('/');
            let new_path = if trimmed_path.is_empty() {
                "/"
            } else {
                trimmed_path
            };
            parsed.set_path(new_path);
            return parsed.as_str().trim_end_matches('/').to_string();
        }
    }
    lower_head.trim_end_matches('/').to_string()
}

fn is_tracking_param(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    lower.starts_with("utm_")
        || matches!(
            lower.as_str(),
            "fbclid" | "gclid" | "mc_cid" | "mc_eid" | "ref_src"
        )
}

fn collapse_slashes(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut prev_slash = false;
    for ch in path.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push(ch);
            }
            prev_slash = true;
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    out
}

fn is_http_or_https(raw: &str) -> bool {
    let trimmed = raw.trim().to_ascii_lowercase();
    trimmed.starts_with("http://") || trimmed.starts_with("https://")
}

fn sha256_hex_32(input: &str) -> String {
    use sha2::Digest;
    let digest = sha2::Sha256::digest(input.as_bytes());
    hex::encode(&digest[..16])
}

fn derive_feed_id(feed_url: &str) -> String {
    sha256_hex_32(&format!("feed:{}", normalize_feed_url(feed_url)))
}

fn canonical_article_identity(
    guid: Option<&str>,
    url: Option<&str>,
    title: &str,
    published_at: Option<i64>,
) -> String {
    if let Some(g) = guid.map(str::trim).filter(|s| !s.is_empty()) {
        return if is_http_or_https(g) {
            format!("url:{}", normalize_feed_url(g))
        } else {
            format!("guid:{g}")
        };
    }
    if let Some(u) = url.map(str::trim).filter(|s| !s.is_empty()) {
        return format!("url:{}", normalize_feed_url(u));
    }
    let pub_str = published_at.map(|v| v.to_string()).unwrap_or_default();
    format!("fallback:{}|{pub_str}", title.trim())
}

fn derive_article_id(
    feed_id: &str,
    guid: Option<&str>,
    url: Option<&str>,
    title: &str,
    published_at: Option<i64>,
) -> String {
    let identity = canonical_article_identity(guid, url, title, published_at);
    sha256_hex_32(&format!("article:{feed_id}:{identity}"))
}

fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// A feed's date (RFC 2822 for RSS, RFC 3339 for Atom) in milliseconds.
fn parse_feed_date(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    chrono::DateTime::parse_from_rfc2822(raw)
        .or_else(|_| chrono::DateTime::parse_from_rfc3339(raw))
        .ok()
        .map(|date| date.timestamp_millis())
}

/// Fetch and parse a feed. Network failures are `Network` errors (exit code
/// 4), anything that is not a feed `InvalidInput` (exit code 1).
fn fetch_feed(url: &str) -> Result<crate::rss_parser::ParsedFeed, AppError> {
    let client = crate::shared_http_client().map_err(AppError::network)?;
    let response = client
        .get(url)
        .header(
            reqwest::header::ACCEPT,
            "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5",
        )
        .send()
        .map_err(|e| AppError::network(format!("cannot fetch {url}: {e}")))?;
    if !response.status().is_success() {
        return Err(AppError::network(format!(
            "HTTP {} for {url}",
            response.status()
        )));
    }
    let bytes = response
        .bytes()
        .map_err(|e| AppError::network(format!("cannot read {url}: {e}")))?;
    if !crate::rss_parser::is_feed_document(&bytes) {
        return Err(AppError::invalid_input(format!(
            "{url} is not an RSS or Atom feed"
        )));
    }
    crate::rss_parser::parse_feed_bytes(&bytes)
        .map_err(|e| AppError::invalid_input(format!("{url}: {e}")))
}

/// Save the articles whose address is not in `known` (normalized); returns
/// how many were new.
fn save_new_articles(
    conn: &rusqlite::Connection,
    feed_id: &str,
    parsed: &crate::rss_parser::ParsedFeed,
    known: &mut std::collections::HashSet<String>,
    fetched_at: i64,
) -> rusqlite::Result<u32> {
    let mut added = 0;
    for article in parsed.articles.iter() {
        if !known.insert(normalize_feed_url(&article.url)) {
            continue;
        }
        let published_at = article.published_at.as_deref().and_then(parse_feed_date);
        let article_id = derive_article_id(
            feed_id,
            article.guid.as_deref(),
            Some(&article.url),
            &article.title,
            published_at,
        );
        let row = crate::database::RssArticleDto {
            id: article_id.into(),
            feed_id: feed_id.into(),
            guid: article.guid.clone(),
            title: article.title.clone(),
            author: article.author.clone(),
            url: article.url.clone(),
            summary: article.summary.clone(),
            content_source: None,
            image_url: article.image_url.clone(),
            published_at,
            fetched_at: Some(fetched_at),
            is_read: false,
            is_favorite: false,
            is_saved: false,
            progress: None,
        };
        crate::database::sqlite_save_rss_article_inner(conn, &row, Some(&article.content), None)?;
        added += 1;
    }
    Ok(added)
}

fn article_urls(
    conn: &rusqlite::Connection,
    feed_id: Option<&str>,
) -> rusqlite::Result<std::collections::HashSet<String>> {
    let mut stmt =
        conn.prepare("SELECT url FROM rss_articles WHERE (?1 IS NULL OR feed_id = ?1)")?;
    let rows = stmt.query_map(rusqlite::params![feed_id], |row| row.get::<_, String>(0))?;
    rows.map(|url| url.map(|u| normalize_feed_url(&u)))
        .collect()
}

fn unread_count(conn: &rusqlite::Connection, feed_id: &str) -> rusqlite::Result<u32> {
    conn.query_row(
        "SELECT COUNT(*) FROM rss_articles WHERE feed_id = ?1 AND is_read = 0",
        rusqlite::params![feed_id],
        |row| row.get(0),
    )
}

fn load_feeds(ctx: &Ctx) -> Result<Vec<crate::database::RssFeedDto>, AppError> {
    ctx.store
        .with_connection(crate::database::sqlite_get_rss_feeds_inner)
}

pub(super) fn run_feeds(output: &Output, ctx: &Ctx, command: FeedsCommand) -> i32 {
    match command {
        FeedsCommand::List => feeds_list(output, ctx),
        FeedsCommand::Add { url } => feeds_add(output, ctx, &url),
        FeedsCommand::Remove { feed } => feeds_remove(output, ctx, &feed),
        FeedsCommand::Refresh => feeds_refresh(output, ctx),
        FeedsCommand::Import { file } => feeds_import(output, ctx, &file),
        FeedsCommand::Export { out } => feeds_export(output, ctx, out),
    }
}

fn feeds_list(output: &Output, ctx: &Ctx) -> i32 {
    let feeds = match load_feeds(ctx) {
        Ok(feeds) => feeds,
        Err(e) => return output.error(&e),
    };
    if output.json {
        return output.print_json(&feeds);
    }
    for feed in &feeds {
        let error = feed
            .error_message
            .as_deref()
            .map(|e| format!("  error: {e}"))
            .unwrap_or_default();
        println!(
            "{}  {}  {}{}",
            output.dim(&feed.id),
            output.bold(&feed.title),
            output.dim(&format!("({} unread) {}", feed.unread_count, feed.url)),
            output.red(&error)
        );
    }
    output.note(&format!("# {} feeds", feeds.len()));
    0
}

fn feeds_add(output: &Output, ctx: &Ctx, url: &str) -> i32 {
    let url = url.trim();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return output.usage("a feed address starts with http:// or https://");
    }
    match load_feeds(ctx) {
        Ok(feeds) => {
            let wanted = normalize_feed_url(url);
            if feeds.iter().any(|f| normalize_feed_url(&f.url) == wanted) {
                return output.error(format!("feed already subscribed: {url}"));
            }
        }
        Err(e) => return output.error(&e),
    }
    let parsed = match fetch_feed(url) {
        Ok(parsed) => parsed,
        Err(e) => return output.error(e),
    };

    let id = derive_feed_id(url);
    let now = now_millis();
    let saved = ctx.store.with_connection(|conn| {
        let tx =
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        // As the app: an article already stored under another active feed is not
        // added twice, while archived articles (`__saved_articles__`) rebind cleanly.
        let mut feed = crate::database::RssFeedDto {
            id: id.as_str().into(),
            title: parsed.title.clone(),
            url: url.into(),
            site_url: parsed.site_url.clone(),
            description: parsed.description.clone(),
            icon_url: parsed.icon_url.clone(),
            last_fetched: Some(now),
            added_at: Some(now),
            error_message: None,
            unread_count: 0,
        };
        // The feed row first: articles refer to it.
        crate::database::sqlite_save_rss_feed_inner(&tx, &feed)?;
        let mut known = {
            let mut stmt =
                tx.prepare("SELECT url FROM rss_articles WHERE feed_id <> '__saved_articles__'")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.map(|u| u.map(|s| normalize_feed_url(&s)))
                .collect::<rusqlite::Result<std::collections::HashSet<String>>>()?
        };
        let added = save_new_articles(&tx, &id, &parsed, &mut known, now)?;
        feed.unread_count = unread_count(&tx, &id)?;
        crate::database::sqlite_save_rss_feed_inner(&tx, &feed)?;
        tx.commit()?;
        Ok(added)
    });
    let added = match saved {
        Ok(added) => added,
        Err(e) => return output.error(&e),
    };

    if output.json {
        output.print_json(&serde_json::json!({
            "id": id,
            "url": url,
            "title": parsed.title,
            "articles": added,
        }))
    } else {
        println!(
            "{} {} {}",
            output.green("subscribed"),
            output.bold(&parsed.title),
            output.dim(&format!("({added} articles)"))
        );
        0
    }
}

fn feeds_remove(output: &Output, ctx: &Ctx, feed: &str) -> i32 {
    let feeds = match load_feeds(ctx) {
        Ok(feeds) => feeds,
        Err(e) => return output.error(&e),
    };
    let wanted = normalize_feed_url(feed);
    let Some(found) = feeds
        .iter()
        .find(|f| &*f.id == feed)
        .or_else(|| feeds.iter().find(|f| normalize_feed_url(&f.url) == wanted))
    else {
        return output.error(AppError::not_found(format!("feed '{feed}' not found")));
    };
    let feed_id = found.id.to_string();

    // As the app's `removeFeed`: the feed and its articles go, and a
    // tombstone tells sync to remove them on other devices.
    let removed = update_library_kv(ctx, |conn, envelope| {
        // `sqlite_delete_rss_feed_inner`'s statements, inside this transaction.
        for sql in [
            "DELETE FROM rss_article_content WHERE article_id IN \
             (SELECT id FROM rss_articles WHERE feed_id = ?1)",
            "DELETE FROM rss_articles WHERE feed_id = ?1",
            "DELETE FROM rss_feeds WHERE id = ?1",
        ] {
            conn.execute(sql, rusqlite::params![feed_id])
                .map_err(|e| e.to_string())?;
        }
        let state = envelope_state(envelope, LIBRARY_STORE)?;
        state_list(state, "deletionTombstones", LIBRARY_STORE)?.push(tombstone(&feed_id, "feed"));
        Ok(())
    });
    if let Err(e) = removed {
        return output.error(&e);
    }

    if output.json {
        output.print_json(&serde_json::json!({ "removed": feed_id, "title": found.title }))
    } else {
        println!("{} {}", output.green("unsubscribed"), found.title);
        0
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FeedRefresh {
    id: String,
    title: String,
    new_articles: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn feeds_refresh(output: &Output, ctx: &Ctx) -> i32 {
    let feeds = match load_feeds(ctx) {
        Ok(feeds) => feeds,
        Err(e) => return output.error(&e),
    };
    if feeds.is_empty() {
        output.note("no feeds subscribed");
        if output.json {
            return output.print_json(&Vec::<FeedRefresh>::new());
        }
        return 0;
    }

    let mut results = Vec::with_capacity(feeds.len());
    let mut code = 0;
    for feed in &feeds {
        let fetched = fetch_feed(&feed.url);
        let now = now_millis();
        let saved = ctx.store.with_connection(|conn| {
            let tx = rusqlite::Transaction::new_unchecked(
                conn,
                rusqlite::TransactionBehavior::Immediate,
            )?;
            let mut updated = feed.clone();
            let (added, error) = match &fetched {
                Ok(parsed) => {
                    let mut known = article_urls(&tx, Some(&feed.id))?;
                    let added = save_new_articles(&tx, &feed.id, parsed, &mut known, now)?;
                    if !parsed.title.is_empty() {
                        updated.title = parsed.title.clone();
                    }
                    updated.last_fetched = Some(now);
                    updated.error_message = None;
                    (added, None)
                }
                Err(e) => {
                    updated.error_message = Some(e.message().into());
                    (0, Some(e.message().to_string()))
                }
            };
            updated.unread_count = unread_count(&tx, &feed.id)?;
            crate::database::sqlite_save_rss_feed_inner(&tx, &updated)?;
            tx.commit()?;
            Ok((updated.title.to_string(), added, error))
        });
        match saved {
            Ok((title, new_articles, error)) => {
                if let Err(failure) = &fetched {
                    code = if code == 0 {
                        exit_code_for(failure.kind())
                    } else {
                        code
                    };
                }
                results.push(FeedRefresh {
                    id: feed.id.to_string(),
                    title,
                    new_articles,
                    error,
                });
            }
            Err(e) => return output.error(&e),
        }
    }

    if output.json {
        let printed = output.print_json(&results);
        return if printed != 0 { printed } else { code };
    }
    let mut total = 0;
    for result in &results {
        total += result.new_articles;
        match &result.error {
            None => println!(
                "{} {} {}",
                output.green("refreshed"),
                output.bold(&result.title),
                output.dim(&format!("({} new)", result.new_articles))
            ),
            Some(e) => eprintln!("{} {}: {e}", output.red("failed"), result.title),
        }
    }
    output.note(&format!(
        "# {total} new articles across {} feeds",
        results.len()
    ));
    code
}

pub(super) fn run_extract(output: &Output, url: &str) -> i32 {
    let article = match block_on(|| {
        crate::article_extractor::fetch_and_extract_article_native(url.to_string())
    }) {
        Ok(article) => article,
        Err(e) => return output.error(&e),
    };

    if output.json {
        output.print_json(&article)
    } else {
        println!("{}", output.bold(&article.title));
        if let Some(byline) = &article.byline {
            println!("{}", output.dim(&format!("by {byline}")));
        }
        println!();
        match &article.text_content {
            Some(text) => print!("{text}"),
            None => print!("{}", article.content),
        }
        0
    }
}

fn feeds_import(output: &Output, ctx: &Ctx, file: &std::path::Path) -> i32 {
    let bytes = match std::fs::read(file) {
        Ok(b) => b,
        Err(e) => return output.error(format!("cannot read {}: {e}", file.display())),
    };

    let mut reader = quick_xml::Reader::from_reader(bytes.as_slice());
    let mut buf = Vec::new();

    struct OpmlOutline {
        title: String,
        xml_url: String,
        html_url: Option<String>,
    }

    let mut outlines = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(quick_xml::events::Event::Start(ref e))
            | Ok(quick_xml::events::Event::Empty(ref e)) => {
                if e.local_name().as_ref().eq_ignore_ascii_case(b"outline") {
                    let mut xml_url: Option<String> = None;
                    let mut title: Option<String> = None;
                    let mut html_url: Option<String> = None;

                    for attr in e.attributes().flatten() {
                        let key = String::from_utf8_lossy(attr.key.as_ref()).to_ascii_lowercase();
                        let val = String::from_utf8_lossy(&attr.value).into_owned();
                        match key.as_str() {
                            "xmlurl" => xml_url = Some(val),
                            "htmlurl" => html_url = Some(val),
                            "title" | "text" if title.is_none() => {
                                title = Some(val);
                            }
                            _ => {}
                        }
                    }

                    if let Some(url) = xml_url {
                        let url = url.trim().to_string();
                        if url.starts_with("http://") || url.starts_with("https://") {
                            let t = title.unwrap_or_else(|| url.clone());
                            outlines.push(OpmlOutline {
                                title: t,
                                xml_url: url,
                                html_url,
                            });
                        }
                    }
                }
            }
            Ok(quick_xml::events::Event::Eof) => break,
            Err(e) => return output.error(format!("{}: invalid XML: {e}", file.display())),
            _ => {}
        }
        buf.clear();
    }

    if outlines.is_empty() {
        return output.error(format!(
            "{}: no feed outlines found in OPML",
            file.display()
        ));
    }

    let existing_feeds = match load_feeds(ctx) {
        Ok(feeds) => feeds,
        Err(e) => return output.error(&e),
    };
    let mut known_urls: std::collections::HashSet<String> = existing_feeds
        .iter()
        .map(|f| normalize_feed_url(&f.url))
        .collect();

    let mut added = 0;
    let mut skipped = 0;
    let now = now_millis();

    let save_res = ctx.store.with_connection(|conn| {
        let tx =
            rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        for item in &outlines {
            let normalized = normalize_feed_url(&item.xml_url);
            if !known_urls.insert(normalized) {
                skipped += 1;
                continue;
            }
            let feed_id = derive_feed_id(&item.xml_url);
            let feed_dto = crate::database::RssFeedDto {
                id: feed_id.into(),
                title: item.title.clone().into(),
                url: item.xml_url.clone().into(),
                site_url: item.html_url.clone().map(Into::into),
                description: None,
                icon_url: None,
                last_fetched: None,
                added_at: Some(now),
                error_message: None,
                unread_count: 0,
            };
            crate::database::sqlite_save_rss_feed_inner(&tx, &feed_dto)?;
            added += 1;
        }
        tx.commit()?;
        Ok(())
    });

    if let Err(e) = save_res {
        return output.error(&e);
    }

    if output.json {
        output.print_json(&serde_json::json!({
            "imported": added,
            "skipped": skipped,
            "totalFound": outlines.len(),
        }))
    } else {
        println!(
            "{} {} feeds from {} ({} skipped, already subscribed)",
            output.green("imported"),
            added,
            output.bold(&file.display().to_string()),
            skipped
        );
        0
    }
}

fn feeds_export(output: &Output, ctx: &Ctx, out: Option<PathBuf>) -> i32 {
    let feeds = match load_feeds(ctx) {
        Ok(feeds) => feeds,
        Err(e) => return output.error(&e),
    };

    let mut xml = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<opml version=\"2.0\">\n  <head>\n    <title>Theorem Feeds</title>\n  </head>\n  <body>\n");
    for f in &feeds {
        let title_esc = xml_escape(&f.title);
        let url_esc = xml_escape(&f.url);
        let site_attr = match f.site_url.as_deref() {
            Some(site) => format!(" htmlUrl=\"{}\"", xml_escape(site)),
            None => String::new(),
        };
        xml.push_str(&format!(
            "    <outline text=\"{title_esc}\" title=\"{title_esc}\" type=\"rss\" xmlUrl=\"{url_esc}\"{site_attr} />\n"
        ));
    }
    xml.push_str("  </body>\n</opml>\n");

    match out {
        Some(path) => {
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    let _ = std::fs::create_dir_all(parent);
                }
            }
            if let Err(e) = std::fs::write(&path, xml.as_bytes()) {
                return output.error(format!("Failed to write {}: {e}", path.display()));
            }
            if output.json {
                output.print_json(&serde_json::json!({
                    "path": path.display().to_string(),
                    "feeds": feeds.len(),
                }))
            } else {
                println!(
                    "{} {} feeds to {}",
                    output.green("exported"),
                    feeds.len(),
                    output.bold(&path.display().to_string())
                );
                0
            }
        }
        None => {
            print!("{xml}");
            0
        }
    }
}

fn xml_escape(val: &str) -> String {
    val.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_feed_and_article_ids_match_canonical_normalization() {
        let f1 = derive_feed_id("https://example.com/rss/?utm_source=test");
        let f2 = derive_feed_id("HTTPS://EXAMPLE.COM/rss");
        assert_eq!(f1.len(), 32);
        assert_eq!(f1, f2);

        let a1 = derive_article_id(
            &f1,
            Some("urn:uuid:ABC-123"),
            Some("https://example.com/post/1/"),
            "Post 1",
            None,
        );
        let a2 = derive_article_id(
            &f2,
            Some("urn:uuid:ABC-123"),
            Some("https://example.com/post/1?fbclid=xyz"),
            "Post 1",
            None,
        );
        assert_eq!(a1, a2);
        // Non-URL GUID preserves case.
        let a_lower = derive_article_id(
            &f2,
            Some("urn:uuid:abc-123"),
            Some("https://example.com/post/1"),
            "Post 1",
            None,
        );
        assert_ne!(a1, a_lower);
    }
}
