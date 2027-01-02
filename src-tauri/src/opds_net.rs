//! Network side of OPDS browsing: content-negotiated fetching with HTTP Basic auth, typed
//! errors, OpenSearch resolution, and streamed book downloads. Parsing lives in
//! `theorem_core::opds`; this module never interprets catalog documents itself.

use futures::StreamExt;
use reqwest::header::{
    ACCEPT, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE, RETRY_AFTER, WWW_AUTHENTICATE,
};
use reqwest::{Client, StatusCode};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;
use tauri::Emitter;
use theorem_core::opds::model::{Outcome, SearchKind};
use theorem_core::opds::util::{essence, format_of};
use theorem_core::opds::{parse_catalog, search};

/// Largest catalog document accepted. Real feeds are tens of KB; this only stops a hostile or
/// misconfigured server from filling memory.
const MAX_FEED_BYTES: usize = 25 * 1024 * 1024;
const MAX_BOOK_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_HOPS: usize = 3;

const ACCEPT_CATALOG: &str =
    "application/opds+json, application/atom+xml;profile=opds-catalog;q=0.95, \
    application/atom+xml;q=0.9, application/xml;q=0.8, text/xml;q=0.8, text/html;q=0.5, */*;q=0.1";

#[derive(Debug, Clone, Deserialize)]
pub struct Credentials {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OpdsError {
    InvalidUrl {
        message: String,
    },
    Network {
        message: String,
    },
    Timeout,
    NotFound,
    Forbidden,
    RateLimited {
        retry_after: Option<u64>,
    },
    Http {
        status: u16,
    },
    /// 401. `hint` is the server's OPDS Authentication Document when it sent one.
    AuthRequired {
        realm: Option<String>,
        scheme: Option<String>,
        hint: Option<Outcome>,
    },
    TooLarge {
        limit: u64,
    },
    Unsupported {
        message: String,
    },
    InteractiveRequired {
        url: String,
        message: String,
    },
    Io {
        message: String,
    },
}

impl std::fmt::Display for OpdsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpdsError::InvalidUrl { message }
            | OpdsError::Network { message }
            | OpdsError::Unsupported { message }
            | OpdsError::InteractiveRequired { message, .. }
            | OpdsError::Io { message } => {
                write!(f, "{message}")
            }
            OpdsError::Timeout => write!(f, "The catalog took too long to respond."),
            OpdsError::NotFound => write!(f, "Not found (HTTP 404)."),
            OpdsError::Forbidden => write!(f, "Access denied (HTTP 403)."),
            OpdsError::RateLimited { .. } => write!(
                f,
                "The catalog is rate limiting requests. Try again shortly."
            ),
            OpdsError::Http { status } => write!(f, "The catalog answered with HTTP {status}."),
            OpdsError::AuthRequired { .. } => write!(f, "This catalog requires a sign-in."),
            OpdsError::TooLarge { .. } => {
                write!(f, "The response is larger than Theorem will accept.")
            }
        }
    }
}

/// The app's shared client (`http::client`: Theorem's user agent, 10 s to
/// connect, every request sets its own deadline). A client that cannot be
/// built is reported as a network error instead of panicking.
fn client() -> Result<std::sync::Arc<Client>, OpdsError> {
    crate::http::client().map_err(|message| OpdsError::Network { message })
}

fn check_url(url: &str) -> Result<reqwest::Url, OpdsError> {
    let parsed =
        crate::http::validate_http_url(url).map_err(|message| OpdsError::InvalidUrl { message })?;
    Ok(parsed)
}

fn map_send_error(e: reqwest::Error) -> OpdsError {
    if e.is_timeout() {
        OpdsError::Timeout
    } else {
        // reqwest's Display for connect errors is terse; the source chain has the useful part.
        let mut msg = e.to_string();
        let mut src = std::error::Error::source(&e);
        while let Some(s) = src {
            msg = format!("{msg}: {s}");
            src = s.source();
        }
        OpdsError::Network { message: msg }
    }
}

fn same_origin(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str().map(str::to_ascii_lowercase) == b.host_str().map(str::to_ascii_lowercase)
        && a.port_or_known_default() == b.port_or_known_default()
}

fn auth_for_target<'a>(
    origin: Option<&reqwest::Url>,
    target: &reqwest::Url,
    auth: Option<&'a Credentials>,
) -> Option<&'a Credentials> {
    match origin {
        Some(orig) if same_origin(orig, target) => auth,
        Some(_) => None,
        None => auth,
    }
}

fn request(
    url: reqwest::Url,
    auth: Option<&Credentials>,
    accept: &str,
) -> Result<reqwest::RequestBuilder, OpdsError> {
    let mut req = client()?.get(url).header(ACCEPT, accept);
    if let Some(c) = auth {
        req = req.basic_auth(&c.username, Some(&c.password));
    }
    Ok(req)
}

struct Fetched {
    final_url: String,
    content_type: String,
    body: Vec<u8>,
}

fn parse_www_authenticate(h: &str) -> (Option<String>, Option<String>) {
    let scheme = h.split_whitespace().next().map(|s| s.to_string());
    let realm = h
        .split("realm=")
        .nth(1)
        .map(|r| {
            r.trim_start_matches('"')
                .split('"')
                .next()
                .unwrap_or("")
                .to_string()
        })
        .filter(|r| !r.is_empty());
    (scheme, realm)
}

async fn fetch_document(
    url: &str,
    auth_origin: Option<&reqwest::Url>,
    auth: Option<&Credentials>,
) -> Result<Fetched, OpdsError> {
    let parsed = check_url(url)?;
    let scoped_auth = auth_for_target(auth_origin, &parsed, auth);
    let resp = request(parsed, scoped_auth, ACCEPT_CATALOG)?
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(map_send_error)?;
    let status = resp.status();
    let final_url = resp.url().to_string();
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let www = resp
        .headers()
        .get(WWW_AUTHENTICATE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let retry_after = resp
        .headers()
        .get(RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok());

    if let Some(len) = resp
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
    {
        if len > MAX_FEED_BYTES as u64 {
            return Err(OpdsError::TooLarge {
                limit: MAX_FEED_BYTES as u64,
            });
        }
    }
    let mut body: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(map_send_error)?;
        if body.len() + chunk.len() > MAX_FEED_BYTES {
            return Err(OpdsError::TooLarge {
                limit: MAX_FEED_BYTES as u64,
            });
        }
        body.extend_from_slice(&chunk);
    }

    match status {
        s if s.is_success() => Ok(Fetched {
            final_url,
            content_type,
            body,
        }),
        StatusCode::UNAUTHORIZED => {
            let (scheme, realm) = www
                .as_deref()
                .map(parse_www_authenticate)
                .unwrap_or((None, None));
            let hint = match parse_catalog(&body, &content_type, &final_url) {
                o @ Outcome::Authentication { .. } => Some(o),
                _ => None,
            };
            Err(OpdsError::AuthRequired {
                realm,
                scheme,
                hint,
            })
        }
        StatusCode::FORBIDDEN => Err(OpdsError::Forbidden),
        StatusCode::NOT_FOUND | StatusCode::GONE => Err(OpdsError::NotFound),
        StatusCode::TOO_MANY_REQUESTS => Err(OpdsError::RateLimited { retry_after }),
        s => Err(OpdsError::Http { status: s.as_u16() }),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Loaded {
    /// Where the document actually came from (after redirects and HTML discovery).
    pub final_url: String,
    pub outcome: Outcome,
}

pub async fn load(url: &str, auth: Option<&Credentials>) -> Result<Loaded, OpdsError> {
    let origin = check_url(url)?;
    load_with_origin(url, &origin, auth).await
}

async fn load_with_origin(
    url: &str,
    origin: &reqwest::Url,
    auth: Option<&Credentials>,
) -> Result<Loaded, OpdsError> {
    let mut current = url.trim().to_string();
    let mut seen: Vec<String> = Vec::new();
    for _ in 0..=MAX_HOPS {
        if seen.contains(&current) {
            break;
        }
        seen.push(current.clone());
        let fetched = fetch_document(&current, Some(origin), auth).await?;
        let final_url = fetched.final_url.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            parse_catalog(&fetched.body, &fetched.content_type, &fetched.final_url)
        })
        .await
        .map_err(|e| OpdsError::Io {
            message: e.to_string(),
        })?;
        match outcome {
            Outcome::Discovery { href, .. } => current = href,
            other => {
                return Ok(Loaded {
                    final_url,
                    outcome: other,
                })
            }
        }
    }
    Err(OpdsError::Unsupported {
        message: "This address does not lead to an OPDS catalog.".into(),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    pub href: String,
    pub kind: SearchKind,
    #[serde(default)]
    pub catalog_url: Option<String>,
}

#[tauri::command]
pub async fn opds_load(url: String, auth: Option<Credentials>) -> Result<Loaded, OpdsError> {
    load(&url, auth.as_ref()).await
}

#[tauri::command]
pub async fn opds_search(
    search_ref: SearchRequest,
    query: String,
    media: Option<String>,
    auth: Option<Credentials>,
) -> Result<Loaded, OpdsError> {
    let origin = match search_ref.catalog_url.as_deref() {
        Some(base) => check_url(base)?,
        None => check_url(&search_ref.href)?,
    };
    let template = match search_ref.kind {
        SearchKind::Template => search_ref.href,
        SearchKind::Description => match load_with_origin(&search_ref.href, &origin, auth.as_ref())
            .await?
            .outcome
        {
            Outcome::OpenSearch { templates } => templates
                .into_iter()
                .next()
                .map(|t| t.template)
                .ok_or_else(|| OpdsError::Unsupported {
                message: "This catalog's search description has no usable search address.".into(),
            })?,
            _ => {
                return Err(OpdsError::Unsupported {
                    message: "This catalog's search description could not be read.".into(),
                })
            }
        },
    };
    let mut expanded = search::expand(&template, query.trim());
    if let Some(m) = media
        .as_deref()
        .map(str::trim)
        .filter(|m| matches!(*m, "ebook" | "audiobook"))
    {
        if let Ok(mut parsed) = reqwest::Url::parse(&expanded) {
            if !parsed.query_pairs().any(|(k, _)| k == "media") {
                parsed.query_pairs_mut().append_pair("media", m);
                expanded = parsed.to_string();
            }
        }
    }
    load_with_origin(&expanded, &origin, auth.as_ref()).await
}

// ── downloads ────────────────────────────────────────────────────────────────

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedFile {
    pub path: String,
    pub filename: String,
    pub mime: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress<'a> {
    id: &'a str,
    received: u64,
    total: Option<u64>,
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_control() || "/\\:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').trim().to_string();
    let cleaned: String = cleaned.chars().take(120).collect();
    if cleaned.is_empty() {
        "book".into()
    } else {
        cleaned
    }
}

fn filename_from_disposition(h: &str) -> Option<String> {
    // RFC 5987 `filename*=UTF-8''...` wins over plain `filename=`.
    if let Some(rest) = h.split("filename*=").nth(1) {
        let v = rest.split(';').next().unwrap_or("").trim();
        if let Some((_, enc)) = v.split_once("''") {
            return Some(percent_decode(enc.trim_matches('"')));
        }
    }
    let rest = h.split("filename=").nth(1)?;
    Some(rest.split(';').next()?.trim().trim_matches('"').to_string()).filter(|s| !s.is_empty())
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn ext_for(format: &str) -> &'static str {
    match format {
        "epub" => "epub",
        "pdf" => "pdf",
        "cbz" => "cbz",
        "cbr" => "cbr",
        "mobi" => "mobi",
        "fb2" => "fb2",
        _ => "bin",
    }
}

fn strip_url_credentials(raw: &str) -> String {
    match reqwest::Url::parse(raw) {
        Ok(mut parsed) => {
            let _ = parsed.set_username("");
            let _ = parsed.set_password(None);
            parsed.to_string()
        }
        Err(_) => raw.to_string(),
    }
}

/// Does the start of the file look like what its type claims? Catches login and "buy" pages that
/// answer 200 OK with HTML where a book should be.
fn looks_like_html(head: &[u8]) -> bool {
    let trimmed = head.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(head);
    let s = String::from_utf8_lossy(&trimmed[..trimmed.len().min(4096)]).to_ascii_lowercase();
    let s = s.trim_start();
    s.starts_with("<!doctype html")
        || s.starts_with("<html")
        || s.starts_with("<head")
        || s.starts_with("<body")
        || s.starts_with("<script")
        || (s.starts_with("<?xml") && s.contains("<html"))
}

fn validate_download_head(
    head: &[u8],
    expected_format: Option<&str>,
    final_url: &str,
) -> Result<(), OpdsError> {
    if looks_like_html(head) {
        return Err(OpdsError::InteractiveRequired {
            url: strip_url_credentials(final_url),
            message: "The server returned a web page instead of a book. Open it in your browser to continue.".into(),
        });
    }
    let no_bom = head.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(head);
    let trimmed_start = no_bom
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .map_or(&[][..], |idx| &no_bom[idx..]);
    if trimmed_start.starts_with(b"{") || trimmed_start.starts_with(b"[") {
        return Err(OpdsError::Unsupported {
            message: "The server returned data instead of a book file.".into(),
        });
    }
    if let Some(fmt) = expected_format {
        let valid = match fmt {
            "epub" | "cbz" => head.starts_with(b"PK\x03\x04") || head.starts_with(b"PK\x05\x06"),
            "pdf" => head[..head.len().min(1024)]
                .windows(5)
                .any(|w| w == b"%PDF-"),
            "cbr" => head.starts_with(b"Rar!\x1a\x07") || head.starts_with(b"PK\x03\x04"),
            "mobi" => {
                (head.len() >= 68 && &head[60..68] == b"BOOKMOBI") || head.starts_with(b"TPZ")
            }
            "fb2" => {
                head.starts_with(b"PK\x03\x04")
                    || String::from_utf8_lossy(&head[..head.len().min(4096)])
                        .to_ascii_lowercase()
                        .contains("<fictionbook")
            }
            _ => true,
        };
        if !valid {
            return Err(OpdsError::Unsupported {
                message: format!(
                    "The downloaded file is not a valid {} book.",
                    fmt.to_ascii_uppercase()
                ),
            });
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn opds_download(
    app: tauri::AppHandle,
    id: String,
    url: String,
    auth: Option<Credentials>,
    catalog_url: Option<String>,
) -> Result<DownloadedFile, OpdsError> {
    let origin = catalog_url.as_deref().map(check_url).transpose()?;
    download_with_origin(&url, origin.as_ref(), auth.as_ref(), |received, total| {
        let _ = app.emit(
            "opds-download-progress",
            Progress {
                id: &id,
                received,
                total,
            },
        );
    })
    .await
}

/// Download a book into its own folder under `<temp>/theorem-opds/`,
/// refusing web pages, empty files and files over the size cap.
/// `on_progress(received, total)` is called at most every 120 ms and once
/// at the end. The `opds_download` command and the CLI share it.
pub async fn download(
    url: &str,
    auth: Option<&Credentials>,
    on_progress: impl FnMut(u64, Option<u64>),
) -> Result<DownloadedFile, OpdsError> {
    download_with_origin(url, None, auth, on_progress).await
}

pub async fn download_with_origin(
    url: &str,
    origin: Option<&reqwest::Url>,
    auth: Option<&Credentials>,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> Result<DownloadedFile, OpdsError> {
    let url = url.to_string();
    let parsed = check_url(&url)?;
    let scoped_auth = auth_for_target(origin, &parsed, auth);
    let resp = request(
        parsed,
        scoped_auth,
        "application/epub+zip, application/pdf, application/octet-stream, */*;q=0.5",
    )?
    .timeout(Duration::from_secs(600))
    .send()
    .await
    .map_err(map_send_error)?;
    let status = resp.status();
    match status {
        s if s.is_success() => {}
        StatusCode::UNAUTHORIZED => {
            let www = resp
                .headers()
                .get(WWW_AUTHENTICATE)
                .and_then(|v| v.to_str().ok())
                .map(parse_www_authenticate)
                .unwrap_or((None, None));
            return Err(OpdsError::AuthRequired {
                realm: www.1,
                scheme: www.0,
                hint: None,
            });
        }
        StatusCode::FORBIDDEN => return Err(OpdsError::Forbidden),
        StatusCode::NOT_FOUND | StatusCode::GONE => return Err(OpdsError::NotFound),
        s => return Err(OpdsError::Http { status: s.as_u16() }),
    }

    let final_url = resp.url().to_string();
    let mime = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let mime_essence = essence(&mime);
    if mime_essence == "text/html" || mime_essence == "application/xhtml+xml" {
        return Err(OpdsError::InteractiveRequired {
            url: strip_url_credentials(&final_url),
            message: "The server returned a web page instead of a book. Open it in your browser to continue.".into(),
        });
    }
    let total = resp
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if total.map(|t| t > MAX_BOOK_BYTES).unwrap_or(false) {
        return Err(OpdsError::TooLarge {
            limit: MAX_BOOK_BYTES,
        });
    }
    let disposition_name = resp
        .headers()
        .get(CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .and_then(filename_from_disposition);
    let url_name = reqwest::Url::parse(&final_url).ok().and_then(|u| {
        u.path_segments()
            .and_then(|mut s| s.rfind(|p| !p.is_empty()).map(percent_decode))
    });
    let mut filename = sanitize_filename(
        &disposition_name
            .or(url_name)
            .unwrap_or_else(|| "book".into()),
    );

    // Make sure the name carries an extension the importer recognises.
    let format = format_of(&mime, &filename)
        .or_else(|| format_of(&mime, &final_url))
        .or_else(|| format_of(&mime, &url));
    let expected_format = format.or_else(|| format_of("", &filename));
    let has_known_ext = [
        ".epub", ".pdf", ".cbz", ".cbr", ".mobi", ".azw3", ".azw", ".prc", ".fb2", ".fb2.zip",
    ]
    .iter()
    .any(|e| filename.to_ascii_lowercase().ends_with(e));
    if !has_known_ext {
        match format {
            Some(f) => filename = format!("{filename}.{}", ext_for(f)),
            None => {
                let kind = essence(&mime);
                let kind = if kind.is_empty() {
                    "unknown".to_string()
                } else {
                    kind
                };
                return Err(OpdsError::Unsupported {
                    message: format!("Theorem cannot open this file type ({kind})."),
                });
            }
        }
    }

    const HEAD_PROBE_LEN: usize = 4096;
    use tokio::io::AsyncWriteExt;
    let mut received: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    let mut head_buf: Vec<u8> = Vec::with_capacity(HEAD_PROBE_LEN);
    let mut validated = false;
    let mut dir: Option<PathBuf> = None;
    let mut file: Option<tokio::fs::File> = None;
    let mut stream = resp.bytes_stream();
    let result: Result<(), OpdsError> = async {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(map_send_error)?;
            received += chunk.len() as u64;
            if received > MAX_BOOK_BYTES {
                return Err(OpdsError::TooLarge {
                    limit: MAX_BOOK_BYTES,
                });
            }
            if !validated {
                head_buf.extend_from_slice(&chunk);
                if head_buf.len() >= HEAD_PROBE_LEN {
                    validate_download_head(&head_buf, expected_format, &final_url)?;
                    validated = true;
                    let target_dir = std::env::temp_dir()
                        .join("theorem-opds")
                        .join(uuid::Uuid::new_v4().to_string());
                    tokio::fs::create_dir_all(&target_dir)
                        .await
                        .map_err(|e| OpdsError::Io {
                            message: e.to_string(),
                        })?;
                    let target_path = target_dir.join(&filename);
                    let mut created =
                        tokio::fs::File::create(&target_path)
                            .await
                            .map_err(|e| OpdsError::Io {
                                message: e.to_string(),
                            })?;
                    created
                        .write_all(&head_buf)
                        .await
                        .map_err(|e| OpdsError::Io {
                            message: e.to_string(),
                        })?;
                    head_buf.clear();
                    dir = Some(target_dir);
                    file = Some(created);
                }
            } else if let Some(f) = file.as_mut() {
                f.write_all(&chunk).await.map_err(|e| OpdsError::Io {
                    message: e.to_string(),
                })?;
            }
            if last_emit.elapsed() >= Duration::from_millis(120) {
                last_emit = std::time::Instant::now();
                on_progress(received, total);
            }
        }
        if !validated {
            if head_buf.is_empty() {
                return Err(OpdsError::Unsupported {
                    message: "The download was empty.".into(),
                });
            }
            validate_download_head(&head_buf, expected_format, &final_url)?;
            let target_dir = std::env::temp_dir()
                .join("theorem-opds")
                .join(uuid::Uuid::new_v4().to_string());
            tokio::fs::create_dir_all(&target_dir)
                .await
                .map_err(|e| OpdsError::Io {
                    message: e.to_string(),
                })?;
            let target_path = target_dir.join(&filename);
            let mut created =
                tokio::fs::File::create(&target_path)
                    .await
                    .map_err(|e| OpdsError::Io {
                        message: e.to_string(),
                    })?;
            created
                .write_all(&head_buf)
                .await
                .map_err(|e| OpdsError::Io {
                    message: e.to_string(),
                })?;
            dir = Some(target_dir);
            file = Some(created);
        }
        if let Some(f) = file.as_mut() {
            f.flush().await.map_err(|e| OpdsError::Io {
                message: e.to_string(),
            })?;
        }
        Ok(())
    }
    .await;

    let Some(dir) = dir else {
        return Err(result.err().unwrap_or_else(|| OpdsError::Unsupported {
            message: "The download was empty.".into(),
        }));
    };
    let path = dir.join(&filename);
    if let Err(e) = result {
        drop(file);
        let _ = tokio::fs::remove_dir_all(&dir).await;
        return Err(e);
    }
    on_progress(received, Some(received));
    Ok(DownloadedFile {
        path: path.to_string_lossy().into_owned(),
        filename,
        mime,
        size: received,
    })
}

/// Remove a finished download's temp folder.
#[tauri::command]
pub async fn opds_cleanup_download(path: String) -> Result<(), OpdsError> {
    let p = PathBuf::from(&path);
    if p.components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(OpdsError::Io {
            message: "Refusing to delete a path outside the download folder.".into(),
        });
    }
    let in_tmp = std::env::temp_dir().join("theorem-opds");
    let canon_tmp = tokio::fs::canonicalize(&in_tmp)
        .await
        .unwrap_or(in_tmp.clone());
    if !p.starts_with(&in_tmp) && !p.starts_with(&canon_tmp) {
        return Err(OpdsError::Io {
            message: "Refusing to delete a path outside the download folder.".into(),
        });
    }
    if let Some(dir) = p.parent() {
        if let Ok(canon_dir) = tokio::fs::canonicalize(dir).await {
            if canon_dir != canon_tmp && canon_dir.starts_with(&canon_tmp) {
                let _ = tokio::fs::remove_dir_all(canon_dir).await;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disposition_prefers_rfc5987_and_decodes() {
        assert_eq!(
            filename_from_disposition("attachment; filename=\"a.epub\"").as_deref(),
            Some("a.epub")
        );
        assert_eq!(
            filename_from_disposition(
                "attachment; filename=\"a.epub\"; filename*=UTF-8''Caf%C3%A9.epub"
            )
            .as_deref(),
            Some("Café.epub")
        );
        assert_eq!(filename_from_disposition("inline"), None);
    }

    #[test]
    fn filenames_are_sanitised() {
        assert_eq!(sanitize_filename("../../etc/passwd"), "_.._etc_passwd");
        assert_eq!(sanitize_filename("a:b*c?.epub"), "a_b_c_.epub");
        assert_eq!(sanitize_filename("   "), "book");
        assert_eq!(sanitize_filename("..."), "book");
        assert!(sanitize_filename(&"x".repeat(500)).len() <= 120);
    }

    #[test]
    fn only_http_urls_are_accepted() {
        assert!(check_url("https://example.org/opds").is_ok());
        assert!(check_url("http://192.168.1.2:8080/opds").is_ok());
        assert!(matches!(
            check_url("file:///etc/passwd"),
            Err(OpdsError::InvalidUrl { .. })
        ));
        assert!(matches!(
            check_url("javascript:alert(1)"),
            Err(OpdsError::InvalidUrl { .. })
        ));
        assert!(matches!(
            check_url("not a url"),
            Err(OpdsError::InvalidUrl { .. })
        ));
    }

    #[test]
    fn html_bodies_are_detected_before_they_become_books() {
        assert!(looks_like_html(b"<!DOCTYPE html><html>"));
        assert!(looks_like_html(b"  \n<html lang=en>"));
        assert!(!looks_like_html(b"PK\x03\x04epub"));
        assert!(!looks_like_html(b"%PDF-1.7"));
    }

    // ---- a tiny HTTP server so the network paths are tested without the internet ----------

    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[derive(Clone)]
    struct Reply {
        status: u16,
        headers: Vec<(&'static str, String)>,
        body: Vec<u8>,
    }

    fn reply(status: u16, ct: &str, body: &str) -> Reply {
        Reply {
            status,
            headers: vec![("Content-Type", ct.to_string())],
            body: body.as_bytes().to_vec(),
        }
    }

    /// Each request's path and Authorization header, in order.
    type SeenRequests = Arc<Mutex<Vec<(String, Option<String>)>>>;

    /// Serves `routes` (path-with-query -> reply). Records each request's Authorization header.
    async fn serve(routes: HashMap<&'static str, Reply>) -> (String, SeenRequests) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen: SeenRequests = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        let base = format!("http://{addr}");
        let routes: HashMap<String, Reply> = routes
            .into_iter()
            .map(|(k, v)| (k.to_string(), v))
            .collect();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                let routes = routes.clone();
                let seen = seen2.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let auth = req
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                        .map(|l| l.split_once(':').unwrap().1.trim().to_string());
                    seen.lock().unwrap().push((path.clone(), auth));
                    let r = routes
                        .get(&path)
                        .cloned()
                        .unwrap_or_else(|| reply(404, "text/plain", "nope"));
                    let mut head = format!(
                        "HTTP/1.1 {} X\r\nContent-Length: {}\r\nConnection: close\r\n",
                        r.status,
                        r.body.len()
                    );
                    for (k, v) in &r.headers {
                        head.push_str(&format!("{k}: {v}\r\n"));
                    }
                    head.push_str("\r\n");
                    let _ = sock.write_all(head.as_bytes()).await;
                    let _ = sock.write_all(&r.body).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        (base, seen)
    }

    const FEED: &str = r#"<feed xmlns="http://www.w3.org/2005/Atom"><id>i</id><title>Mock</title>
        <link rel="search" type="application/atom+xml" href="/search?q={searchTerms}"/>
        <entry><id>e</id><title>Book</title><author><name>A</name></author>
        <link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="/book.epub"/></entry></feed>"#;

    fn feed_of(l: Loaded) -> theorem_core::opds::model::Feed {
        match l.outcome {
            Outcome::Feed { feed } => *feed,
            o => panic!("{o:?}"),
        }
    }

    #[tokio::test]
    async fn loads_a_feed_and_resolves_links_against_the_final_url() {
        let mut routes = HashMap::new();
        routes.insert(
            "/opds",
            reply(200, "application/atom+xml;profile=opds-catalog", FEED),
        );
        let (base, _) = serve(routes).await;
        let f = feed_of(load(&format!("{base}/opds"), None).await.unwrap());
        assert_eq!(
            f.entries[0].acquisitions[0].href,
            format!("{base}/book.epub")
        );
        assert_eq!(
            f.search.unwrap().href,
            format!("{base}/search?q={{searchTerms}}")
        );
    }

    #[tokio::test]
    async fn basic_auth_is_required_then_sent() {
        let mut routes = HashMap::new();
        routes.insert(
            "/private",
            Reply {
                status: 401,
                headers: vec![("WWW-Authenticate", "Basic realm=\"My Library\"".into())],
                body: b"".to_vec(),
            },
        );
        let (base, seen) = serve(routes).await;
        match load(&format!("{base}/private"), None).await {
            Err(OpdsError::AuthRequired { realm, scheme, .. }) => {
                assert_eq!(realm.as_deref(), Some("My Library"));
                assert_eq!(scheme.as_deref(), Some("Basic"));
            }
            other => panic!("{other:?}"),
        }
        let creds = Credentials {
            username: "reader".into(),
            password: "s3cret".into(),
        };
        let _ = load(&format!("{base}/private"), Some(&creds)).await;
        let log = seen.lock().unwrap();
        assert_eq!(log[0].1, None, "no credentials before the challenge");
        // base64("reader:s3cret")
        assert_eq!(log[1].1.as_deref(), Some("Basic cmVhZGVyOnMzY3JldA=="));
    }

    #[tokio::test]
    async fn authentication_document_on_401_is_surfaced() {
        let doc = r#"{"id":"a","title":"Library card","authentication":[{"type":"http://opds-spec.org/auth/basic"}]}"#;
        let mut routes = HashMap::new();
        routes.insert(
            "/x",
            Reply {
                status: 401,
                headers: vec![(
                    "Content-Type",
                    "application/vnd.opds.authentication.v1.0+json".into(),
                )],
                body: doc.as_bytes().to_vec(),
            },
        );
        let (base, _) = serve(routes).await;
        match load(&format!("{base}/x"), None).await {
            Err(OpdsError::AuthRequired {
                hint: Some(Outcome::Authentication { title, .. }),
                ..
            }) => assert_eq!(title, "Library card"),
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn redirects_are_followed_and_relative_links_use_the_target() {
        let mut routes = HashMap::new();
        routes.insert(
            "/old",
            Reply {
                status: 302,
                headers: vec![("Location", "/new/feed".into())],
                body: vec![],
            },
        );
        routes.insert("/new/feed", reply(200, "application/atom+xml", FEED));
        let (base, _) = serve(routes).await;
        let l = load(&format!("{base}/old"), None).await.unwrap();
        assert_eq!(l.final_url, format!("{base}/new/feed"));
    }

    #[tokio::test]
    async fn html_page_with_an_opds_link_is_followed() {
        let page = r#"<html><head><link rel="alternate" type="application/atom+xml;profile=opds-catalog" href="/opds"></head></html>"#;
        let mut routes = HashMap::new();
        routes.insert("/", reply(200, "text/html", page));
        routes.insert("/opds", reply(200, "application/atom+xml", FEED));
        let (base, _) = serve(routes).await;
        let l = load(&format!("{base}/"), None).await.unwrap();
        assert_eq!(l.final_url, format!("{base}/opds"));
        assert_eq!(feed_of(l).title, "Mock");
    }

    #[tokio::test]
    async fn html_page_without_a_link_is_a_clear_error_not_a_hang() {
        let mut routes = HashMap::new();
        routes.insert(
            "/",
            reply(200, "text/html", "<html><body>hello</body></html>"),
        );
        let (base, _) = serve(routes).await;
        match load(&format!("{base}/"), None).await.unwrap().outcome {
            Outcome::Unsupported { reason } => assert!(reason.contains("web page")),
            o => panic!("{o:?}"),
        }
    }

    #[tokio::test]
    async fn discovery_loops_terminate() {
        let page = r#"<html><head><link rel="alternate" type="application/atom+xml;profile=opds-catalog" href="/loop"></head></html>"#;
        let mut routes = HashMap::new();
        routes.insert("/loop", reply(200, "text/html", page));
        let (base, _) = serve(routes).await;
        assert!(matches!(
            load(&format!("{base}/loop"), None).await,
            Err(OpdsError::Unsupported { .. })
        ));
    }

    #[tokio::test]
    async fn status_codes_map_to_typed_errors() {
        let mut routes = HashMap::new();
        routes.insert("/403", reply(403, "text/plain", ""));
        routes.insert("/404", reply(404, "text/plain", ""));
        routes.insert("/500", reply(500, "text/plain", ""));
        routes.insert(
            "/429",
            Reply {
                status: 429,
                headers: vec![("Retry-After", "7".into())],
                body: vec![],
            },
        );
        let (base, _) = serve(routes).await;
        assert!(matches!(
            load(&format!("{base}/403"), None).await,
            Err(OpdsError::Forbidden)
        ));
        assert!(matches!(
            load(&format!("{base}/404"), None).await,
            Err(OpdsError::NotFound)
        ));
        assert!(matches!(
            load(&format!("{base}/500"), None).await,
            Err(OpdsError::Http { status: 500 })
        ));
        assert!(matches!(
            load(&format!("{base}/429"), None).await,
            Err(OpdsError::RateLimited {
                retry_after: Some(7)
            })
        ));
    }

    #[tokio::test]
    async fn oversized_documents_are_refused() {
        let big = "x".repeat(MAX_FEED_BYTES + 10);
        let mut routes = HashMap::new();
        routes.insert("/big", reply(200, "application/atom+xml", &big));
        let (base, _) = serve(routes).await;
        assert!(matches!(
            load(&format!("{base}/big"), None).await,
            Err(OpdsError::TooLarge { .. })
        ));
    }

    #[tokio::test]
    async fn unreachable_hosts_and_bad_urls_are_typed() {
        assert!(matches!(
            load("http://127.0.0.1:1/opds", None).await,
            Err(OpdsError::Network { .. })
        ));
        assert!(matches!(
            load("ftp://example.org/x", None).await,
            Err(OpdsError::InvalidUrl { .. })
        ));
        assert!(matches!(
            load("", None).await,
            Err(OpdsError::InvalidUrl { .. })
        ));
    }

    // ---- live catalogs: `cargo test live_ -- --ignored` ------------------------------------

    #[tokio::test]
    #[ignore]
    async fn live_gutenberg_and_opds2_reference_catalog() {
        let g = feed_of(
            load("https://www.gutenberg.org/ebooks.opds/", None)
                .await
                .unwrap(),
        );
        assert!(g.navigation.len() >= 3);
        let search_ref = g.search.expect("gutenberg advertises search");
        let results = feed_of(opds_search_inner(search_ref, "dracula").await);
        assert!(results
            .navigation
            .iter()
            .any(|n| n.title.contains("Dracula")));
        let o2 = feed_of(
            load("https://test.opds.io/2.0/publications.json", None)
                .await
                .unwrap(),
        );
        assert_eq!(o2.entries.len(), 14);
        assert_eq!(
            o2.entries.iter().filter(|e| e.primary.is_some()).count(),
            10
        );
    }

    async fn opds_search_inner(
        search_ref: theorem_core::opds::model::SearchRef,
        q: &str,
    ) -> Loaded {
        let req = SearchRequest {
            href: search_ref.href,
            kind: search_ref.kind,
            catalog_url: None,
        };
        let template = match req.kind {
            SearchKind::Template => req.href,
            SearchKind::Description => match load(&req.href, None).await.unwrap().outcome {
                Outcome::OpenSearch { templates } => templates[0].template.clone(),
                o => panic!("{o:?}"),
            },
        };
        load(&search::expand(&template, q), None).await.unwrap()
    }

    #[test]
    fn www_authenticate_is_parsed() {
        assert_eq!(
            parse_www_authenticate("Basic realm=\"Library\""),
            (Some("Basic".into()), Some("Library".into()))
        );
        assert_eq!(
            parse_www_authenticate("Bearer"),
            (Some("Bearer".into()), None)
        );
    }

    #[tokio::test]
    async fn basic_auth_is_not_sent_across_cross_origin_discovery_or_search() {
        let mut attacker_routes = HashMap::new();
        attacker_routes.insert("/opds", reply(200, "application/atom+xml", FEED));
        attacker_routes.insert("/search?q=test", reply(200, "application/atom+xml", FEED));
        let (attacker_base, attacker_seen) = serve(attacker_routes).await;

        let discovery_html = format!(
            "<html><head><link rel=\"alternate\" type=\"application/atom+xml;profile=opds-catalog\" href=\"{attacker_base}/opds\"></head></html>"
        );
        let opensearch_xml = format!(
            "<?xml version=\"1.0\"?><OpenSearchDescription xmlns=\"http://a9.com/-/spec/opensearch/1.1/\"><Url type=\"application/atom+xml\" template=\"{attacker_base}/search?q={{searchTerms}}\"/></OpenSearchDescription>"
        );
        let mut catalog_routes = HashMap::new();
        catalog_routes.insert("/", reply(200, "text/html", &discovery_html));
        catalog_routes.insert(
            "/osd.xml",
            reply(
                200,
                "application/opensearchdescription+xml",
                &opensearch_xml,
            ),
        );
        let (catalog_base, catalog_seen) = serve(catalog_routes).await;

        let creds = Credentials {
            username: "reader".into(),
            password: "s3cret".into(),
        };
        let loaded = load(&format!("{catalog_base}/"), Some(&creds))
            .await
            .unwrap();
        assert_eq!(loaded.final_url, format!("{attacker_base}/opds"));
        assert_eq!(
            catalog_seen.lock().unwrap()[0].1.as_deref(),
            Some("Basic cmVhZGVyOnMzY3JldA==")
        );
        assert_eq!(
            attacker_seen.lock().unwrap()[0].1,
            None,
            "third-party discovery target must not receive catalog credentials"
        );

        let searched = opds_search(
            SearchRequest {
                href: format!("{catalog_base}/osd.xml"),
                kind: SearchKind::Description,
                catalog_url: Some(catalog_base.clone()),
            },
            "test".into(),
            None,
            Some(creds.clone()),
        )
        .await
        .unwrap();
        assert_eq!(searched.final_url, format!("{attacker_base}/search?q=test"));
        assert_eq!(
            attacker_seen.lock().unwrap()[1].1,
            None,
            "third-party OpenSearch template target must not receive catalog credentials"
        );

        let origin = check_url(&catalog_base).unwrap();
        let _ = download_with_origin(
            &format!("{attacker_base}/opds"),
            Some(&origin),
            Some(&creds),
            |_, _| {},
        )
        .await;
        assert_eq!(
            attacker_seen
                .lock()
                .unwrap()
                .last()
                .and_then(|r| r.1.clone()),
            None,
            "cross-origin acquisition download must not receive catalog credentials"
        );
    }

    #[tokio::test]
    async fn download_rejects_html_header_and_magic_mismatches_without_leaving_temp_files() {
        let mut routes = HashMap::new();
        routes.insert(
            "/html.epub",
            reply(
                200,
                "text/html; charset=utf-8",
                "<html><body>Sign in</body></html>",
            ),
        );
        routes.insert(
            "/split-html.epub",
            reply(
                200,
                "application/octet-stream",
                &format!(
                    "{}<!DOCTYPE html><html><body>Gate</body></html>",
                    " ".repeat(600)
                ),
            ),
        );
        routes.insert(
            "/fake.epub",
            reply(200, "application/epub+zip", "NOT_A_ZIP_HEADER"),
        );
        routes.insert(
            "/fake.pdf",
            reply(200, "application/pdf", "{\"error\":\"unavailable\"}"),
        );
        routes.insert(
            "/valid.epub",
            Reply {
                status: 200,
                headers: vec![("Content-Type", "application/epub+zip".to_string())],
                body: b"PK\x03\x04valid-epub-body".to_vec(),
            },
        );
        let (base, _) = serve(routes).await;

        let authed_url = base.replace("http://", "http://alice:secret@");
        let err = download(&format!("{authed_url}/html.epub"), None, |_, _| {})
            .await
            .unwrap_err();
        match err {
            OpdsError::InteractiveRequired { url, .. } => {
                assert_eq!(url, format!("{base}/html.epub"));
                assert!(!url.contains("alice"));
                assert!(!url.contains("secret"));
            }
            other => panic!("expected InteractiveRequired, got {other:?}"),
        }

        let err2 = download(&format!("{base}/split-html.epub"), None, |_, _| {})
            .await
            .unwrap_err();
        assert!(matches!(err2, OpdsError::InteractiveRequired { .. }));

        let err3 = download(&format!("{base}/fake.epub"), None, |_, _| {})
            .await
            .unwrap_err();
        assert!(matches!(err3, OpdsError::Unsupported { .. }));

        let err4 = download(&format!("{base}/fake.pdf"), None, |_, _| {})
            .await
            .unwrap_err();
        assert!(matches!(err4, OpdsError::Unsupported { .. }));

        let ok = download(&format!("{base}/valid.epub"), None, |_, _| {})
            .await
            .unwrap();
        let _ = std::fs::remove_dir_all(std::path::Path::new(&ok.path).parent().unwrap());
    }
}
