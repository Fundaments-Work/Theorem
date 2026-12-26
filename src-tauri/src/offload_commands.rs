//! Async wrappers for blocking commands.
//!
//! A `#[tauri::command]` that is not `async` runs inline on the thread that
//! receives the IPC message, which on Linux (WebKitGTK) and Android is the UI
//! thread: every PDF/EPUB range read, SQLite query or blocking HTTP request
//! froze input and painting for its duration. Each wrapper here keeps the
//! command name (so JS call sites are unchanged) and runs the original,
//! still-synchronous function on the blocking thread pool. Rust callers
//! (CLI, sync) keep using the originals directly.
//!
//! Ordering: SQLite KV calls execute in FIFO order via [`KvSlotGuard`] (using a
//! per-chain oneshot slot reserved synchronously before awaiting) so write-then-read
//! KV sequences stay deterministic without blocking unrelated SQLite queries or
//! requiring a JS-side serialized command queue.
//!
//! Generated from the command signatures; when adding a blocking command,
//! add a wrapper here and register `offload_commands::<name>` in `lib.rs`.

#![allow(clippy::too_many_arguments)]

use std::collections::HashMap;
use std::sync::Mutex;
use tauri::ipc::Response;
use tauri::AppHandle;
use tokio::sync::oneshot;

use crate::error::AppError;

static KV_TAIL: Mutex<Option<oneshot::Receiver<()>>> = Mutex::new(None);

struct KvSlotGuard {
    prev: Option<oneshot::Receiver<()>>,
    next: oneshot::Sender<()>,
}

impl KvSlotGuard {
    fn reserve() -> Self {
        Self::reserve_on(&KV_TAIL)
    }

    fn reserve_on(tail: &Mutex<Option<oneshot::Receiver<()>>>) -> Self {
        let (next, rx) = oneshot::channel();
        let prev = tail.lock().unwrap_or_else(|e| e.into_inner()).replace(rx);
        Self { prev, next }
    }

    async fn wait(self) -> oneshot::Sender<()> {
        if let Some(prev) = self.prev {
            let _ = prev.await;
        }
        self.next
    }
}

/// Errors keep their kind when the command returns an `AppError` and become
/// `Internal` when it returns a `String`; either way the webview receives the
/// same message string as before (see `crate::error`).
async fn offload<T, E, F>(task: F) -> Result<T, AppError>
where
    T: Send + 'static,
    E: Send + 'static,
    AppError: From<E>,
    F: FnOnce() -> Result<T, E> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|e| AppError::internal(format!("Background task failed: {e}")))?
        .map_err(AppError::from)
}

async fn offload_kv<T, F>(task: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    let slot = KvSlotGuard::reserve();
    let release = slot.wait().await;
    offload(move || {
        let _release = release;
        task()
    })
    .await
}

#[tauri::command]
pub async fn linux_audiobook_open(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<u32, AppError> {
    let label = window.label().to_string();
    offload(move || crate::linux_audiobook::open_for_window(path, label)).await
}

#[tauri::command]
pub async fn linux_audiobook_snapshot(
    id: u32,
) -> Result<crate::linux_audiobook::PlaybackSnapshot, AppError> {
    offload(move || crate::linux_audiobook::snapshot(id)).await
}

#[tauri::command]
pub async fn linux_audiobook_play(id: u32) -> Result<(), AppError> {
    offload(move || crate::linux_audiobook::play(id)).await
}

#[tauri::command]
pub async fn linux_audiobook_pause(id: u32) -> Result<(), AppError> {
    offload(move || crate::linux_audiobook::pause(id)).await
}

#[tauri::command]
pub async fn linux_audiobook_seek(id: u32, seconds: f64) -> Result<(), AppError> {
    offload(move || crate::linux_audiobook::seek(id, seconds)).await
}

#[tauri::command]
pub async fn linux_audiobook_set_rate(id: u32, rate: f64) -> Result<(), AppError> {
    offload(move || crate::linux_audiobook::set_rate(id, rate)).await
}

#[tauri::command]
pub async fn linux_audiobook_close(id: u32) -> Result<(), AppError> {
    offload(move || crate::linux_audiobook::close(id)).await
}

#[tauri::command]
pub async fn opus_audiobook_open(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<u32, AppError> {
    let label = window.label().to_string();
    offload(move || crate::opus_audiobook::open_for_window(path, label)).await
}

#[tauri::command]
pub async fn opus_audiobook_snapshot(
    id: u32,
) -> Result<crate::linux_audiobook::PlaybackSnapshot, AppError> {
    offload(move || crate::opus_audiobook::snapshot(id)).await
}

#[tauri::command]
pub async fn opus_audiobook_play(id: u32) -> Result<(), AppError> {
    offload(move || crate::opus_audiobook::play(id)).await
}

#[tauri::command]
pub async fn opus_audiobook_pause(id: u32) -> Result<(), AppError> {
    offload(move || crate::opus_audiobook::pause(id)).await
}

#[tauri::command]
pub async fn opus_audiobook_seek(id: u32, seconds: f64) -> Result<(), AppError> {
    offload(move || crate::opus_audiobook::seek(id, seconds)).await
}

#[tauri::command]
pub async fn opus_audiobook_set_rate(id: u32, rate: f64) -> Result<(), AppError> {
    offload(move || crate::opus_audiobook::set_rate(id, rate)).await
}

#[tauri::command]
pub async fn opus_audiobook_close(id: u32) -> Result<(), AppError> {
    offload(move || crate::opus_audiobook::close(id)).await
}

#[tauri::command]
pub async fn prepare_cbr_as_cbz(app: AppHandle, path: String) -> Result<String, AppError> {
    offload(move || crate::prepare_cbr_as_cbz(&app, path)).await
}

#[tauri::command]
pub async fn prefetch_pdf_structure(
    app: AppHandle,
    path: String,
) -> Result<crate::PdfStructure, AppError> {
    offload(move || crate::pdf::prefetch_pdf_structure_for_app(&app, path)).await
}

#[tauri::command]
pub async fn read_file(app: AppHandle, path: String) -> Result<Response, AppError> {
    offload(move || crate::read_file(&app, path)).await
}

#[tauri::command]
pub async fn read_cbr_as_cbz(app: AppHandle, path: String) -> Result<Response, AppError> {
    offload(move || crate::read_cbr_as_cbz(&app, path)).await
}

#[tauri::command]
pub async fn read_pdf_file(app: AppHandle, path: String) -> Result<Response, AppError> {
    offload(move || crate::read_pdf_file(&app, path)).await
}

#[tauri::command]
pub async fn read_pdf_file_size(app: AppHandle, path: String) -> Result<u64, AppError> {
    offload(move || crate::read_pdf_file_size(&app, path)).await
}

#[tauri::command]
pub async fn read_pdf_range(
    app: AppHandle,
    path: String,
    offset: u64,
    length: u64,
) -> Result<Response, AppError> {
    offload(move || crate::read_pdf_range(&app, path, offset, length)).await
}

#[tauri::command]
pub async fn get_pdf_metadata(
    app: AppHandle,
    path: String,
) -> Result<crate::PdfMetadata, AppError> {
    offload(move || crate::get_pdf_metadata(&app, path)).await
}

#[tauri::command]
pub async fn fetch_rss_feed(url: String) -> Result<String, AppError> {
    offload(move || crate::fetch_rss_feed(url)).await
}

#[tauri::command]
pub async fn fetch_url_content(url: String) -> Result<String, AppError> {
    offload(move || crate::fetch_url_content(url)).await
}

#[tauri::command]
pub async fn fetch_binary_content(url: String) -> Result<Response, AppError> {
    offload(move || crate::fetch_binary_content(url)).await
}

#[tauri::command]
pub async fn scan_library_folder_desktop(
    folder_path: String,
    job_id: Option<String>,
) -> Result<tauri_plugin_mobile_folder_scan::FolderScan, AppError> {
    offload(move || crate::scan_library_folder_desktop(folder_path, job_id)).await
}

#[tauri::command]
pub async fn sqlite_save_book_data(
    app: AppHandle,
    id: String,
    data: Vec<u8>,
) -> Result<String, AppError> {
    offload(move || crate::database::sqlite_save_book_data(app, id, data)).await
}

#[tauri::command]
pub async fn sqlite_register_materialized_book(app: AppHandle, id: String) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_register_materialized_book(app, id)).await
}

#[tauri::command]
pub async fn sqlite_get_book_data(app: AppHandle, id: String) -> Result<Option<Vec<u8>>, AppError> {
    offload(move || crate::database::sqlite_get_book_data(app, id)).await
}

#[tauri::command]
pub async fn sqlite_delete_book_data(app: AppHandle, id: String) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_delete_book_data(app, id)).await
}

#[tauri::command]
pub async fn sqlite_get_materialized_book_path(
    app: AppHandle,
    id: String,
) -> Result<Option<String>, AppError> {
    offload(move || crate::database::sqlite_get_materialized_book_path(app, id)).await
}

#[tauri::command]
pub async fn sqlite_save_cover_image(
    app: AppHandle,
    book_id: String,
    data_url: String,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_save_cover_image(app, book_id, data_url)).await
}

#[tauri::command]
pub async fn sqlite_get_cover_image(
    app: AppHandle,
    book_id: String,
) -> Result<Option<String>, AppError> {
    offload(move || crate::database::sqlite_get_cover_image(app, book_id)).await
}

#[tauri::command]
pub async fn sqlite_delete_cover_image(app: AppHandle, book_id: String) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_delete_cover_image(app, book_id)).await
}

#[tauri::command]
pub async fn sqlite_get_storage_stats(
    app: AppHandle,
) -> Result<crate::database::SqliteStorageStats, AppError> {
    offload(move || crate::database::sqlite_get_storage_stats(app)).await
}

#[tauri::command]
pub async fn sqlite_cleanup_orphaned_storage(
    app: AppHandle,
    existing_book_ids: Vec<String>,
) -> Result<crate::database::SqliteCleanupResult, AppError> {
    offload(move || crate::database::sqlite_cleanup_orphaned_storage(app, existing_book_ids)).await
}

#[tauri::command]
pub async fn sqlite_clear_all_storage(app: AppHandle) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_clear_all_storage(app)).await
}

#[tauri::command]
pub async fn sqlite_get_kv(app: AppHandle, key: String) -> Result<Option<String>, AppError> {
    offload_kv(move || crate::database::sqlite_get_kv(app, key)).await
}

#[tauri::command]
pub async fn sqlite_check_goal_reminder(
    app: AppHandle,
) -> Result<Option<crate::database::GoalReminderData>, AppError> {
    offload(move || crate::database::sqlite_check_goal_reminder(app)).await
}

#[tauri::command]
pub async fn sqlite_batch_get_kv(
    app: AppHandle,
    keys: Vec<String>,
) -> Result<Vec<(String, String)>, AppError> {
    offload_kv(move || crate::database::sqlite_batch_get_kv(app, keys)).await
}

#[tauri::command]
pub async fn sqlite_set_kv(app: AppHandle, key: String, value: String) -> Result<(), AppError> {
    offload_kv(move || crate::database::sqlite_set_kv(app, key, value)).await
}

#[tauri::command]
pub async fn sqlite_delete_kv(app: AppHandle, key: String) -> Result<(), AppError> {
    offload_kv(move || crate::database::sqlite_delete_kv(app, key)).await
}

#[tauri::command]
pub async fn sqlite_count_kv_by_prefix(app: AppHandle, prefix: String) -> Result<u64, AppError> {
    offload_kv(move || crate::database::sqlite_count_kv_by_prefix(app, prefix)).await
}

#[tauri::command]
pub async fn sqlite_delete_kv_by_prefix(app: AppHandle, prefix: String) -> Result<u64, AppError> {
    offload_kv(move || crate::database::sqlite_delete_kv_by_prefix(app, prefix)).await
}

#[tauri::command]
pub async fn sqlite_set_blob(app: AppHandle, key: String, data: Vec<u8>) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_set_blob(app, key, data)).await
}

#[tauri::command]
pub async fn sqlite_get_blob(app: AppHandle, key: String) -> Result<Option<Vec<u8>>, AppError> {
    offload(move || crate::database::sqlite_get_blob(app, key)).await
}

#[tauri::command]
pub async fn sqlite_delete_blob(app: AppHandle, key: String) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_delete_blob(app, key)).await
}

#[tauri::command]
pub async fn sqlite_delete_blobs_by_prefix(
    app: AppHandle,
    prefix: String,
) -> Result<u64, AppError> {
    offload(move || crate::database::sqlite_delete_blobs_by_prefix(app, prefix)).await
}

#[tauri::command]
pub async fn sqlite_get_blob_stats(
    app: AppHandle,
    prefix: Option<String>,
) -> Result<crate::database::SqliteBlobStats, AppError> {
    offload(move || crate::database::sqlite_get_blob_stats(app, prefix)).await
}

#[tauri::command]
pub async fn sqlite_index_book_fts(
    app: AppHandle,
    book_id: String,
    title: String,
    author: String,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_index_book_fts(app, book_id, title, author)).await
}

#[tauri::command]
pub async fn sqlite_index_books_fts_batch(
    app: AppHandle,
    entries: Vec<(String, String, String)>,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_index_books_fts_batch(app, entries)).await
}

#[tauri::command]
pub async fn sqlite_search_books(
    app: AppHandle,
    query: String,
    limit: u32,
) -> Result<Vec<crate::database::SqliteBookSearchResult>, AppError> {
    offload(move || crate::database::sqlite_search_books(app, query, limit)).await
}

#[tauri::command]
pub async fn sqlite_save_book_metadata(
    app: AppHandle,
    book_id: String,
    metadata_json: String,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_save_book_metadata(app, book_id, metadata_json)).await
}

#[tauri::command]
pub async fn sqlite_get_book_metadata(
    app: AppHandle,
    book_id: String,
) -> Result<Option<String>, AppError> {
    offload(move || crate::database::sqlite_get_book_metadata(app, book_id)).await
}

#[tauri::command]
pub async fn sqlite_delete_book_metadata(app: AppHandle, book_id: String) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_delete_book_metadata(app, book_id)).await
}

#[tauri::command]
pub async fn sqlite_load_all_books(app: AppHandle) -> Result<Vec<String>, AppError> {
    offload(move || crate::database::sqlite_load_all_books(app)).await
}

#[tauri::command]
pub async fn sqlite_update_book_progress(
    app: AppHandle,
    book_id: String,
    update: crate::database::BookProgressUpdate,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_update_book_progress(app, book_id, update)).await
}

#[tauri::command]
pub async fn sqlite_save_book_annotations(
    app: AppHandle,
    book_id: String,
    annotations_json: Vec<String>,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_save_book_annotations(app, book_id, annotations_json))
        .await
}

#[tauri::command]
pub async fn sqlite_get_book_annotations(
    app: AppHandle,
    book_id: String,
) -> Result<Vec<String>, AppError> {
    offload(move || crate::database::sqlite_get_book_annotations(app, book_id)).await
}

#[tauri::command]
pub async fn sqlite_load_all_annotations(
    app: AppHandle,
) -> Result<crate::database::AnnotationsLoad, AppError> {
    offload(move || crate::database::sqlite_load_all_annotations(app)).await
}

#[tauri::command]
pub async fn sqlite_upsert_annotation(
    app: AppHandle,
    id: String,
    book_id: String,
    annotation_json: String,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_upsert_annotation(app, id, book_id, annotation_json))
        .await
}

#[tauri::command]
pub async fn sqlite_delete_annotation(app: AppHandle, id: String) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_delete_annotation(app, id)).await
}

#[tauri::command]
pub async fn sqlite_merge_sync_entries(
    app: AppHandle,
    entries: HashMap<String, String>,
) -> Result<crate::database::SyncMergeResult, AppError> {
    offload(move || crate::database::sqlite_merge_sync_entries(app, entries)).await
}

#[tauri::command]
pub async fn sqlite_list_sync_conflicts(
    app: AppHandle,
) -> Result<Vec<crate::database::SyncConflictRecord>, AppError> {
    offload(move || crate::database::sqlite_list_sync_conflicts(app)).await
}

#[tauri::command]
pub async fn sqlite_dismiss_sync_conflicts(
    app: AppHandle,
    ids: Vec<String>,
) -> Result<usize, AppError> {
    offload(move || crate::database::sqlite_dismiss_sync_conflicts(app, ids)).await
}

#[tauri::command]
pub async fn sqlite_shrink_memory(app: AppHandle) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_shrink_memory(app)).await
}

#[tauri::command]
pub async fn sqlite_query_books_window(
    app: AppHandle,
    limit: u32,
    offset: u32,
) -> Result<crate::database::BookWindowResult, AppError> {
    offload(move || crate::database::sqlite_query_books_window(app, limit, offset)).await
}

#[tauri::command]
pub async fn sqlite_get_rss_feeds(
    app: AppHandle,
) -> Result<Vec<crate::database::RssFeedDto>, AppError> {
    offload(move || crate::database::sqlite_get_rss_feeds(app)).await
}

#[tauri::command]
pub async fn sqlite_save_rss_feed(
    app: AppHandle,
    feed: crate::database::RssFeedDto,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_save_rss_feed(app, feed)).await
}

#[tauri::command]
pub async fn sqlite_delete_rss_feed(app: AppHandle, feed_id: String) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_delete_rss_feed(app, feed_id)).await
}

#[tauri::command]
pub async fn sqlite_get_rss_articles(
    app: AppHandle,
    feed_id: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<Vec<crate::database::RssArticleDto>, AppError> {
    offload(move || crate::database::sqlite_get_rss_articles(app, feed_id, limit, offset)).await
}

#[tauri::command]
pub async fn sqlite_get_rss_article(
    app: AppHandle,
    article_id: String,
) -> Result<Option<crate::database::RssArticleDto>, AppError> {
    offload(move || crate::database::sqlite_get_rss_article(app, article_id)).await
}

#[tauri::command]
pub async fn sqlite_get_rss_article_content(
    app: AppHandle,
    article_id: String,
) -> Result<Option<crate::database::RssArticleContentDto>, AppError> {
    offload(move || crate::database::sqlite_get_rss_article_content(app, article_id)).await
}

#[tauri::command]
pub async fn sqlite_save_rss_article(
    app: AppHandle,
    article: crate::database::RssArticleDto,
    content: Option<String>,
    full_content: Option<String>,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_save_rss_article(app, article, content, full_content))
        .await
}

#[tauri::command]
pub async fn sqlite_mark_article_read(
    app: AppHandle,
    article_id: String,
    is_read: bool,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_mark_article_read(app, article_id, is_read)).await
}

#[tauri::command]
pub async fn sqlite_mark_article_favorite(
    app: AppHandle,
    article_id: String,
    is_favorite: bool,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_mark_article_favorite(app, article_id, is_favorite))
        .await
}

#[tauri::command]
pub async fn sqlite_delete_rss_article(app: AppHandle, article_id: String) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_delete_rss_article(app, article_id)).await
}

#[tauri::command]
pub async fn sqlite_mark_article_saved(
    app: AppHandle,
    article_id: String,
    is_saved: bool,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_mark_article_saved(app, article_id, is_saved)).await
}

#[tauri::command]
pub async fn sqlite_cleanup_old_rss_articles(
    app: AppHandle,
    retention_days: u32,
    keep_unread: bool,
) -> Result<u32, AppError> {
    offload(move || {
        crate::database::sqlite_cleanup_old_rss_articles(app, retention_days, keep_unread)
    })
    .await
}

#[tauri::command]
pub async fn sqlite_record_reading_session(
    app: AppHandle,
    session_id: String,
    date: String,
    minutes: f64,
    book_id: Option<String>,
    books_read_json: Option<String>,
) -> Result<(), AppError> {
    offload(move || {
        crate::database::sqlite_record_reading_session(
            app,
            session_id,
            date,
            minutes,
            book_id,
            books_read_json,
        )
    })
    .await
}

#[tauri::command]
pub async fn sqlite_record_reading_chunk(
    app: AppHandle,
    chunk_id: String,
    date: String,
    minutes: f64,
    book_id: String,
) -> Result<(), AppError> {
    offload(move || {
        crate::database::sqlite_record_reading_chunk(app, chunk_id, date, minutes, book_id)
    })
    .await
}

#[tauri::command]
pub async fn sqlite_get_reading_sessions(
    app: AppHandle,
    start_date: Option<String>,
    end_date: Option<String>,
) -> Result<Vec<crate::database::ReadingSessionDto>, AppError> {
    offload(move || crate::database::sqlite_get_reading_sessions(app, start_date, end_date)).await
}

#[tauri::command]
pub async fn sqlite_get_vocabulary_terms(
    app: AppHandle,
) -> Result<Vec<crate::database::SqliteVocabularyTerm>, AppError> {
    offload(move || crate::database::sqlite_get_vocabulary_terms(app)).await
}

#[tauri::command]
pub async fn sqlite_save_vocabulary_term(
    app: AppHandle,
    term: crate::database::SqliteVocabularyTerm,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_save_vocabulary_term(app, term)).await
}

#[tauri::command]
pub async fn sqlite_delete_vocabulary_term(
    app: AppHandle,
    term_id: String,
) -> Result<(), AppError> {
    offload(move || crate::database::sqlite_delete_vocabulary_term(app, term_id)).await
}

#[tauri::command]
pub async fn sqlite_list_cover_versions(
    app: AppHandle,
) -> Result<Vec<crate::cover_protocol::CoverVersion>, AppError> {
    offload(move || crate::cover_protocol::sqlite_list_cover_versions(app)).await
}

#[tauri::command]
pub async fn extract_article_from_html_native(
    html: String,
    base_url: Option<String>,
) -> Result<crate::article_extractor::NativeExtractedArticle, AppError> {
    offload(move || crate::article_extractor::extract_article_from_html_native(html, base_url))
        .await
}

#[tauri::command]
pub async fn decompress_palmdoc_record(record_bytes: Vec<u8>) -> Result<String, AppError> {
    offload(move || crate::mobi_parser::decompress_palmdoc_record(record_bytes)).await
}

#[tauri::command]
pub async fn get_mobi_metadata(
    app: AppHandle,
    path: String,
) -> Result<crate::mobi_parser::MobiMetadata, AppError> {
    offload(move || crate::mobi_parser::get_mobi_metadata_for_app(&app, path)).await
}

#[tauri::command]
pub async fn extract_audiobook_metadata(
    path: String,
) -> Result<crate::audiobook::AudiobookMetadata, AppError> {
    offload(move || crate::audiobook::extract_audiobook_metadata(path)).await
}

#[tauri::command]
pub async fn extract_audiobook_folder_metadata(
    path: String,
) -> Result<crate::audiobook::AudiobookFolderMetadata, AppError> {
    offload(move || crate::audiobook::extract_audiobook_folder_metadata(path)).await
}

/// Move a temporary Android `content://` copy (from `theorem_import/`) into
/// persistent app storage under `<app_data_dir>/audiobooks/` so companion tracks
/// stay readable across restarts. Desktop paths pass through unchanged.
#[tauri::command]
pub async fn prepare_audiobook_source(app: AppHandle, path: String) -> Result<String, AppError> {
    offload(move || {
        use tauri::Manager;
        let src = std::path::Path::new(&path);
        let in_temp_import = src
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|n| n.to_str())
            .is_some_and(|name| name == "theorem_import");
        if !in_temp_import {
            return Ok::<_, AppError>(path);
        }
        let app_data = app
            .path()
            .app_data_dir()
            .map_err(|e| AppError::io(e.to_string()))?;
        let dest_dir = app_data.join("audiobooks");
        std::fs::create_dir_all(&dest_dir)?;
        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .filter(|e| !e.is_empty())
            .unwrap_or("mp3");
        let dest = dest_dir.join(format!("{}.{}", uuid::Uuid::new_v4(), ext));
        if std::fs::rename(src, &dest).is_err() {
            std::fs::copy(src, &dest)?;
            let _ = std::fs::remove_file(src);
        }
        Ok(dest.to_string_lossy().into_owned())
    })
    .await
}

const RSS_SIGNAL_MODEL_KV_KEY: &str = "rss-signal-model:v1";

#[tauri::command]
pub async fn evaluate_rss_feed_intelligence(
    app: AppHandle,
    articles: Vec<theorem_core::rss_signal::RssSignalInput>,
) -> Result<theorem_core::rss_signal::RssSignalEvaluation, AppError> {
    offload(move || {
        let model = crate::database::with_connection(&app, |conn| {
            crate::database::sqlite_get_kv_inner(conn, RSS_SIGNAL_MODEL_KV_KEY)
        })
        .ok()
        .flatten();
        let state =
            theorem_core::rss_signal::SignalModelState::from_json_or_default(model.as_deref());
        Ok::<_, AppError>(theorem_core::rss_signal::evaluate_articles(
            &state, &articles,
        ))
    })
    .await
}

#[tauri::command]
pub async fn record_rss_signal_feedback(
    app: AppHandle,
    article: theorem_core::rss_signal::RssSignalInput,
    positive: bool,
) -> Result<u32, AppError> {
    offload_kv(move || {
        crate::database::with_connection(&app, |conn| {
            let existing = crate::database::sqlite_get_kv_inner(conn, RSS_SIGNAL_MODEL_KV_KEY)?;
            let mut state = theorem_core::rss_signal::SignalModelState::from_json_or_default(
                existing.as_deref(),
            );
            state.update_feedback(&article, positive);
            if let Ok(serialized) = serde_json::to_string(&state) {
                crate::database::sqlite_set_kv_inner(conn, RSS_SIGNAL_MODEL_KV_KEY, &serialized)?;
            }
            Ok(state.trained_updates)
        })
    })
    .await
}

#[tauri::command]
pub async fn rewrite_epub_metadata(
    app: AppHandle,
    book_id: String,
    metadata: Option<crate::epub_rewriter::EpubMetadataEdit>,
    cover: Option<Vec<u8>>,
) -> Result<crate::epub_rewriter::RewriteResult, AppError> {
    offload(move || crate::epub_rewriter::rewrite_epub_metadata(app, book_id, metadata, cover))
        .await
}

// Formerly synchronous commands that can block for long enough to matter:
// malloc_trim over the whole heap, ONNX session teardown, spawning
// `spd-say -L`, file-system scans, sentence chunking of whole books.

#[tauri::command]
pub async fn trim_memory(app: AppHandle) -> Result<(), AppError> {
    offload(move || {
        crate::trim_memory(app);
        Ok::<(), AppError>(())
    })
    .await
}

#[tauri::command]
pub async fn tts_engine_unload() -> Result<(), AppError> {
    offload(crate::supertonic::tts_engine_unload).await
}

#[tauri::command]
pub async fn tts_get_voices(app: AppHandle) -> Result<Vec<serde_json::Value>, AppError> {
    offload(move || crate::tts_get_voices(app)).await
}

#[tauri::command]
pub async fn tts_neural_status(app: AppHandle) -> Result<serde_json::Value, AppError> {
    offload(move || crate::supertonic::tts_neural_status(app)).await
}

#[tauri::command]
pub async fn tts_model_status(
    app: AppHandle,
) -> Result<crate::tts_model::TtsModelStatus, AppError> {
    offload(move || crate::tts_model::tts_model_status(app)).await
}

#[tauri::command]
pub async fn tts_model_remove(app: AppHandle) -> Result<u64, AppError> {
    offload(move || crate::tts_model::tts_model_remove(app)).await
}

#[tauri::command]
pub async fn tts_text_chunks(text: String, lang: String) -> Result<Vec<String>, AppError> {
    offload(move || crate::supertonic::tts_text_chunks(text, lang)).await
}

#[tauri::command]
pub async fn cli_setup_status() -> Result<crate::CliSetupStatus, AppError> {
    offload(crate::cli_setup_status).await
}

#[tauri::command]
pub async fn finish_book_import(
    app: AppHandle,
    id: String,
    format: String,
    expected_size: u64,
) -> Result<crate::book_import::ImportedBinary, AppError> {
    offload(move || crate::book_import::finish_book_import(app, id, format, expected_size)).await
}

#[tauri::command]
pub async fn import_book_path(
    app: AppHandle,
    id: String,
    path: String,
    format: String,
) -> Result<crate::book_import::ImportedBinary, AppError> {
    offload(move || crate::book_import::import_book_path(app, id, path, format)).await
}

/// Pure Rust goal evaluation; never execute WebAssembly in the native webview.
#[tauri::command]
pub async fn evaluate_reading_rhythm(
    request: theorem_core::reading_rhythm::RhythmRequest,
) -> Result<theorem_core::reading_rhythm::RhythmProgress, AppError> {
    offload(move || {
        theorem_core::reading_rhythm::evaluate(request)
            .map_err(|error| AppError::invalid_input(error.to_string()))
    })
    .await
}

#[tauri::command]
pub async fn fetch_cover_image(url: String) -> Result<Box<str>, AppError> {
    offload(move || crate::web_fetch::fetch_cover_image(url)).await
}

#[tauri::command]
pub async fn native_import_start(
    app: AppHandle,
    requests: Vec<crate::import_jobs::checkpoint::Request>,
) -> Result<Box<str>, AppError> {
    offload(move || crate::import_jobs::start(app, requests)).await
}

#[tauri::command]
pub async fn native_import_resume(app: AppHandle, job_id: String) -> Result<Box<str>, AppError> {
    offload(move || crate::import_jobs::resume(app, &job_id)).await
}

#[tauri::command]
pub async fn native_import_cancel(app: AppHandle, job_id: String) -> Result<(), AppError> {
    offload(move || {
        crate::import_jobs::cancel(&job_id)?;
        #[cfg(target_os = "android")]
        tauri_plugin_mobile_folder_scan::stop_import_service(&app).map_err(AppError::io)?;
        #[cfg(not(target_os = "android"))]
        let _ = app;
        Ok::<_, AppError>(())
    })
    .await
}

#[tauri::command]
pub async fn native_import_snapshot(
    app: AppHandle,
) -> Result<crate::import_jobs::Snapshot, AppError> {
    offload(move || crate::import_jobs::snapshot(&app)).await
}

#[tauri::command]
pub async fn pick_native_import_documents(
    app: AppHandle,
) -> Result<Vec<tauri_plugin_mobile_folder_scan::ImportDocument>, AppError> {
    #[cfg(target_os = "android")]
    {
        offload(move || tauri_plugin_mobile_folder_scan::pick_import_books(&app)).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(AppError::invalid_input(
            "This picker is only available on Android",
        ))
    }
}

#[tauri::command]
pub async fn native_import_results(
    app: AppHandle,
    job_id: String,
    offset: usize,
    limit: usize,
) -> Result<crate::import_jobs::ResultPage, AppError> {
    offload(move || crate::import_jobs::results(&app, &job_id, offset, limit)).await
}

#[tauri::command]
pub async fn native_import_discard(app: AppHandle, job_id: String) -> Result<(), AppError> {
    offload(move || crate::import_jobs::discard(&app, &job_id)).await
}

#[tauri::command]
pub async fn tts_audio_status() -> Result<crate::audio_player::AudioPlayerStatus, AppError> {
    offload(crate::audio_player::tts_audio_status).await
}

#[tauri::command]
pub async fn tts_audio_play(path: String) -> Result<(), AppError> {
    offload(move || crate::audio_player::tts_audio_play(path)).await
}

#[tauri::command]
pub async fn tts_audio_append(path: String) -> Result<(), AppError> {
    offload(move || crate::audio_player::tts_audio_append(path)).await
}

#[tauri::command]
pub async fn tts_audio_pause() -> Result<(), AppError> {
    offload(crate::audio_player::tts_audio_pause).await
}

#[tauri::command]
pub async fn tts_audio_resume() -> Result<(), AppError> {
    offload(crate::audio_player::tts_audio_resume).await
}

#[tauri::command]
pub async fn tts_audio_stop() -> Result<(), AppError> {
    offload(crate::audio_player::tts_audio_stop).await
}

#[tauri::command]
pub async fn tts_audio_seek(seconds: f64) -> Result<(), AppError> {
    offload(move || crate::audio_player::tts_audio_seek(seconds)).await
}

#[tauri::command]
pub async fn tts_audio_set_speed(speed: f32) -> Result<(), AppError> {
    offload(move || crate::audio_player::tts_audio_set_speed(speed)).await
}

#[tauri::command]
pub async fn tts_audio_get_speed() -> Result<f32, AppError> {
    offload(crate::audio_player::tts_audio_get_speed).await
}

#[tauri::command]
pub async fn tts_audio_set_volume(volume: f32) -> Result<(), AppError> {
    offload(move || crate::audio_player::tts_audio_set_volume(volume)).await
}

#[tauri::command]
pub async fn tts_audio_get_volume() -> Result<f32, AppError> {
    offload(crate::audio_player::tts_audio_get_volume).await
}

#[tauri::command]
pub async fn tts_audio_position() -> Result<f64, AppError> {
    offload(crate::audio_player::tts_audio_position).await
}

#[tauri::command]
pub async fn tts_audio_finished() -> Result<bool, AppError> {
    offload(crate::audio_player::tts_audio_finished).await
}

#[tauri::command]
pub async fn tts_speak(
    app: AppHandle,
    text: String,
    voice: String,
    speed: Option<f32>,
    lang: Option<String>,
    utterance_id: Option<String>,
    title: Option<String>,
    author: Option<String>,
    queued_pages: Option<Vec<String>>,
) -> Result<serde_json::Value, AppError> {
    offload(move || {
        crate::tts_platform::tts_speak(
            app,
            tauri_plugin_android_tts_audio::SpeakRequest {
                text,
                voice,
                speed,
                lang,
                utterance_id,
                title,
                author,
                queued_pages,
            },
        )
    })
    .await
}

#[tauri::command]
pub async fn tts_set_narration_queue(
    app: AppHandle,
    pages: Vec<String>,
) -> Result<serde_json::Value, AppError> {
    offload(move || {
        tauri_plugin_android_tts_audio::tts_set_narration_queue(&app, pages)
            .map_err(AppError::internal)
    })
    .await
}

#[tauri::command]
pub async fn android_audiobook_open(
    app: AppHandle,
    path: String,
    parts: Option<Vec<String>>,
    title: Option<String>,
    author: Option<String>,
    start_position_sec: Option<f64>,
) -> Result<u32, AppError> {
    offload(move || {
        tauri_plugin_android_tts_audio::android_audiobook_open(
            &app,
            path,
            parts,
            title,
            author,
            start_position_sec,
        )
        .map_err(AppError::internal)
    })
    .await
}

#[tauri::command]
pub async fn android_audiobook_snapshot(
    app: AppHandle,
    _id: Option<u32>,
) -> Result<serde_json::Value, AppError> {
    offload(move || {
        tauri_plugin_android_tts_audio::android_audiobook_snapshot(&app).map_err(AppError::internal)
    })
    .await
}

#[tauri::command]
pub async fn android_audiobook_play(app: AppHandle, _id: Option<u32>) -> Result<(), AppError> {
    offload(move || {
        tauri_plugin_android_tts_audio::android_audiobook_play(&app).map_err(AppError::internal)
    })
    .await
}

#[tauri::command]
pub async fn android_audiobook_pause(app: AppHandle, _id: Option<u32>) -> Result<(), AppError> {
    offload(move || {
        tauri_plugin_android_tts_audio::android_audiobook_pause(&app).map_err(AppError::internal)
    })
    .await
}

#[tauri::command]
pub async fn android_audiobook_seek(
    app: AppHandle,
    _id: Option<u32>,
    seconds: f64,
) -> Result<(), AppError> {
    offload(move || {
        tauri_plugin_android_tts_audio::android_audiobook_seek(&app, seconds)
            .map_err(AppError::internal)
    })
    .await
}

#[tauri::command]
pub async fn android_audiobook_set_rate(
    app: AppHandle,
    _id: Option<u32>,
    rate: f64,
) -> Result<(), AppError> {
    offload(move || {
        tauri_plugin_android_tts_audio::android_audiobook_set_rate(&app, rate)
            .map_err(AppError::internal)
    })
    .await
}

#[tauri::command]
pub async fn android_audiobook_close(app: AppHandle, _id: Option<u32>) -> Result<(), AppError> {
    offload(move || {
        tauri_plugin_android_tts_audio::android_audiobook_close(&app).map_err(AppError::internal)
    })
    .await
}

#[tauri::command]
pub async fn tts_stop(app: AppHandle) -> Result<(), AppError> {
    offload(move || crate::tts_platform::tts_stop(app)).await
}

#[tauri::command]
pub async fn tts_pause(app: AppHandle) -> Result<(), AppError> {
    offload(move || crate::tts_platform::tts_pause(app)).await
}

#[tauri::command]
pub async fn tts_resume(app: AppHandle) -> Result<(), AppError> {
    offload(move || crate::tts_platform::tts_resume(app)).await
}

#[tauri::command]
pub async fn tts_get_engines(app: AppHandle) -> Result<serde_json::Value, AppError> {
    offload(move || crate::tts_platform::tts_get_engines(app)).await
}

#[tauri::command]
pub async fn tts_set_engine(app: AppHandle, engine: String) -> Result<serde_json::Value, AppError> {
    offload(move || crate::tts_platform::tts_set_engine(app, engine)).await
}

#[tauri::command]
pub async fn tts_synthesize_to_file(
    app: AppHandle,
    text: String,
    voice: String,
    file_name: String,
) -> Result<serde_json::Value, AppError> {
    offload(move || crate::tts_platform::tts_synthesize_to_file(app, text, voice, file_name)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex as StdMutex};

    #[tokio::test]
    async fn kv_slots_preserve_fifo_order_without_blocking_independent_work() {
        let tail = Arc::new(Mutex::new(None));
        let log = Arc::new(StdMutex::new(Vec::new()));
        let (first_started_tx, first_started_rx) = oneshot::channel::<()>();
        let (allow_first_finish_tx, allow_first_finish_rx) = oneshot::channel::<()>();

        let slot1 = KvSlotGuard::reserve_on(&tail);
        let slot2 = KvSlotGuard::reserve_on(&tail);
        let slot3 = KvSlotGuard::reserve_on(&tail);

        let log1 = log.clone();
        let h1 = tokio::spawn(async move {
            let release = slot1.wait().await;
            let _ = first_started_tx.send(());
            let _ = allow_first_finish_rx.await;
            log1.lock().unwrap().push("kv1");
            drop(release);
        });

        let log2 = log.clone();
        let h2 = tokio::spawn(async move {
            let release = slot2.wait().await;
            log2.lock().unwrap().push("kv2");
            drop(release);
        });

        let log3 = log.clone();
        let h3 = tokio::spawn(async move {
            let release = slot3.wait().await;
            log3.lock().unwrap().push("kv3");
            drop(release);
        });

        let _ = first_started_rx.await;

        // Non-KV work completes immediately while KV slots wait on kv1.
        let non_kv_log = log.clone();
        let non_kv = tokio::spawn(async move {
            non_kv_log.lock().unwrap().push("non_kv");
        });
        non_kv.await.unwrap();

        let _ = allow_first_finish_tx.send(());
        let _ = tokio::join!(h1, h2, h3);

        let recorded = log.lock().unwrap().clone();
        assert_eq!(recorded, vec!["non_kv", "kv1", "kv2", "kv3"]);
    }
}
