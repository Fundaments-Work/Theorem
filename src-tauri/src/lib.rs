#![allow(unknown_lints)]
#![allow(clippy::chunks_exact_to_as_chunks)]

#[cfg(not(target_os = "android"))]
pub mod app_lock;
pub mod article_epub;
pub mod article_extractor;
pub mod audio_player;
pub mod audiobook;
pub mod audiobook_gen;
pub mod batch_ingest;
mod book_import;
pub mod book_search;
pub mod cbr;
#[cfg(not(target_os = "android"))]
pub mod cli;
#[cfg(not(target_os = "android"))]
mod cli_text;
#[cfg(not(target_os = "android"))]
pub mod cli_tui;
pub mod cloud_keystore;
pub mod cloud_sync;
pub mod cover_protocol;
mod database;
mod db_backup;
mod db_maintenance;
mod device_name;
mod diagnostics;
#[cfg(feature = "e2e")]
mod e2e_hooks;
pub mod epub_entries;
mod epub_parser;
mod epub_rewriter;
pub mod epubcfi;
pub mod error;
mod file_transfer;
pub mod folder_walk;
pub mod fuzzy_search;
pub(crate) mod http;
pub mod image_ops;
mod import_jobs;
mod iroh_sync;
pub mod linux_audiobook;
pub mod mdict;
pub mod mobi_parser;
mod offload_commands;
pub mod opds_net;
pub mod opus_audiobook;
pub mod rss_parser;
mod smart_shelves;
pub mod stardict;
pub mod stemmer;
pub mod supertonic;
mod sync_access;
mod sync_annotations;
mod sync_commands;
mod sync_deletions;
mod sync_state;
pub use theorem_core::text_normalizer;
#[cfg(not(target_os = "android"))]
mod tts_desktop;
#[cfg(target_os = "linux")]
mod tts_linux;
pub mod tts_model;
pub mod vault_export;
mod zip_util;

mod android;
mod cli_install;
mod dictionary_net;
mod library_folder;
mod lifecycle;
mod linux_sandbox;
mod open_files;
mod pdf;
mod reader_files;
mod setup;
#[cfg(desktop)]
mod tray;
mod tts_platform;
mod web_fetch;
mod window;

#[cfg(desktop)]
use tauri::Manager;
use tauri::WindowEvent;

#[cfg(target_os = "linux")]
use setup::apply_linux_webkit_workarounds;
use setup::dialog_plugin;

#[cfg(desktop)]
use lifecycle::trim_memory_soon;
use lifecycle::QuitCoordinator;
use open_files::PendingOpenFiles;
#[cfg(all(
    not(any(target_os = "android", target_os = "ios")),
    not(debug_assertions)
))]
use open_files::{collect_open_paths, enqueue_open_paths};
#[cfg(desktop)]
use window::close_reader_windows;

// Paths other modules (and the CLI) use from the crate root.
pub use cli_install::{setup_linux_cli_symlink_inner, CliSetupStatus};
pub use window::open_reader_window;

pub(crate) use cli_install::cli_setup_status;
#[cfg(not(target_os = "android"))]
pub(crate) use dictionary_net::fetch_online_definition;
pub(crate) use library_folder::scan_library_folder_desktop;
#[cfg(feature = "e2e")]
pub(crate) use lifecycle::request_graceful_quit;
pub(crate) use lifecycle::trim_memory;
pub(crate) use pdf::{
    get_pdf_metadata, prefetch_pdf_structure, read_pdf_file, read_pdf_file_size, read_pdf_range,
    PdfMetadata, PdfStructure,
};
pub(crate) use reader_files::{prepare_cbr_as_cbz, read_cbr_as_cbz, read_file};
pub(crate) use tts_platform::tts_get_voices;
pub(crate) use web_fetch::{fetch_binary_content, fetch_rss_feed, fetch_url_content};

/// The shared blocking HTTP client (see `http::blocking_client`). Building it
/// can fail (no usable TLS backend); the failure is returned to the caller,
/// never a panic, and is remembered so each request does not retry the build.
fn shared_http_client() -> Result<&'static reqwest::blocking::Client, String> {
    http::blocking_client()
}

/// The single-instance plugin. Its D-Bus name is built from the Tauri
/// identifier; a Flatpak may only own names under its own ID, and the plugin
/// starts a second instance when it cannot own its name.
#[cfg(all(
    not(any(target_os = "android", target_os = "ios")),
    not(debug_assertions)
))]
fn single_instance_plugin<F>(callback: F) -> tauri::plugin::TauriPlugin<tauri::Wry>
where
    F: FnMut(&tauri::AppHandle, Vec<String>, String) + Send + Sync + 'static,
{
    let builder = tauri_plugin_single_instance::Builder::new().callback(callback);
    match linux_sandbox::flatpak_id() {
        Some(id) => builder.dbus_id(id).build(),
        None => builder.build(),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First, so a panic anywhere below is written to the log file once the
    // log plugin is up (and still reaches the default hook before that).
    diagnostics::install_panic_hook();

    #[cfg(target_os = "linux")]
    apply_linux_webkit_workarounds();

    // Keep ring as process default for Android NDK compatibility without aws-lc-sys toolchains.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    // Tell `theorem` commands that the app is running, so they do not write
    // to the library behind its back (see `app_lock`).
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if let Ok(dir) = cli::app_data_dir() {
        app_lock::hold_for_app(&dir);
    }

    let builder = tauri::Builder::default()
        .manage(PendingOpenFiles::default())
        .manage(QuitCoordinator::default());
    #[cfg(desktop)]
    let builder = builder.manage(tray::TrayState::default());
    let builder = builder
        .register_asynchronous_uri_scheme_protocol(
            cover_protocol::COVER_SCHEME,
            |ctx, request, responder| {
                let app = ctx.app_handle().clone();
                tauri::async_runtime::spawn_blocking(move || {
                    responder.respond(cover_protocol::respond(&app, &request));
                });
            },
        )
        .on_window_event(|window, event| {
            // Give memory back when the user switches away, from here rather than from the
            // page: a webview being hidden cancels IPC requests, and WebKit logs each one as
            // "Fetch API cannot load ipc://localhost/… due to access control checks".
            #[cfg(desktop)]
            if let WindowEvent::Focused(false) = event {
                trim_memory_soon(window.app_handle());
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    // Reader windows are separate webviews, so closing the main
                    // window used to leave them open on screen. Close them with it.
                    #[cfg(desktop)]
                    close_reader_windows(window.app_handle());

                    #[cfg(not(debug_assertions))]
                    {
                        // A hidden window comes back through the tray. Without
                        // one the page's own close handler decides instead.
                        #[cfg(target_os = "linux")]
                        let hide = window.state::<tray::TrayState>().is_built();
                        #[cfg(not(target_os = "linux"))]
                        let hide = true;
                        if hide {
                            let _ = window.hide();
                            api.prevent_close();
                        }
                    }
                }
            }
            if let WindowEvent::Destroyed = event {
                #[cfg(desktop)]
                {
                    linux_audiobook::close_for_window(window.label());
                    opus_audiobook::close_for_window(window.label());
                }
            }
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(dialog_plugin())
        // Info and up in shipped builds (JNI/network trace output can overwhelm
        // Android during startup), to stdout/logcat and a rotating log file.
        .plugin(diagnostics::log_plugin())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_mobile_folder_scan::init())
        .plugin(tauri_plugin_android_tts_audio::init());

    // Release builds only: `tauri dev` shares the identifier with the installed
    // app, so with this plugin a dev run found the installed app (often still
    // alive in the tray), handed it the arguments and exited, which also
    // stopped `pnpm dev:tauri`.
    #[cfg(all(
        not(any(target_os = "android", target_os = "ios")),
        not(debug_assertions)
    ))]
    let builder = builder.plugin(single_instance_plugin(|app, argv, cwd| {
        if let Some(book_id) = argv
            .iter()
            .find_map(|a| a.strip_prefix("--open-book=").map(str::to_string))
        {
            let _ = open_reader_window(app, &book_id, "Theorem Reader");
            return;
        }
        let paths = collect_open_paths(argv, Some(&cwd));
        enqueue_open_paths(app, paths, true);

        let window = app
            .get_webview_window("main")
            .or_else(|| app.webview_windows().into_values().next());
        if let Some(window) = window {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));

    #[cfg(desktop)]
    let builder = builder
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        & !tauri_plugin_window_state::StateFlags::VISIBLE,
                )
                .build(),
        )
        .plugin(tauri_plugin_global_shortcut::Builder::new().build());

    // Flatpak updates the app itself, and `/app` is read-only.
    #[cfg(desktop)]
    let builder = if linux_sandbox::flatpak_id().is_some() {
        builder
    } else {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    };

    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());

    builder
        .setup(setup::setup)
        .invoke_handler(tauri::generate_handler![
            smart_shelves::evaluate_smart_shelves,
            diagnostics::export_logs_bundle,
            cli_install::setup_linux_cli_symlink,
            window::print_webview,
            offload_commands::tts_get_engines,
            offload_commands::tts_set_engine,
            offload_commands::tts_synthesize_to_file,
            offload_commands::tts_model_status,
            tts_model::tts_model_download_asset,
            offload_commands::tts_model_remove,
            supertonic::tts_synthesize,
            offload_commands::extract_audiobook_metadata,
            offload_commands::extract_audiobook_folder_metadata,
            offload_commands::prepare_audiobook_source,
            offload_commands::pick_native_import_documents,
            offload_commands::native_import_start,
            offload_commands::native_import_resume,
            offload_commands::native_import_cancel,
            offload_commands::native_import_discard,
            offload_commands::native_import_snapshot,
            offload_commands::native_import_results,
            offload_commands::linux_audiobook_open,
            offload_commands::linux_audiobook_snapshot,
            offload_commands::linux_audiobook_play,
            offload_commands::linux_audiobook_pause,
            offload_commands::linux_audiobook_seek,
            offload_commands::linux_audiobook_set_rate,
            offload_commands::linux_audiobook_close,
            offload_commands::opus_audiobook_open,
            offload_commands::opus_audiobook_snapshot,
            offload_commands::opus_audiobook_play,
            offload_commands::opus_audiobook_pause,
            offload_commands::opus_audiobook_seek,
            offload_commands::opus_audiobook_set_rate,
            offload_commands::opus_audiobook_close,
            offload_commands::android_audiobook_open,
            offload_commands::android_audiobook_snapshot,
            offload_commands::android_audiobook_play,
            offload_commands::android_audiobook_pause,
            offload_commands::android_audiobook_seek,
            offload_commands::android_audiobook_set_rate,
            offload_commands::android_audiobook_close,
            offload_commands::tts_set_narration_queue,
            offload_commands::tts_audio_play,
            offload_commands::tts_audio_append,
            supertonic::tts_engine_preload,
            offload_commands::tts_text_chunks,
            offload_commands::tts_audio_pause,
            offload_commands::tts_audio_resume,
            offload_commands::tts_audio_stop,
            offload_commands::tts_audio_seek,
            offload_commands::tts_audio_set_speed,
            offload_commands::tts_audio_get_speed,
            offload_commands::tts_audio_set_volume,
            offload_commands::tts_audio_get_volume,
            offload_commands::tts_audio_position,
            offload_commands::tts_audio_finished,
            offload_commands::tts_audio_status,
            audiobook_gen::generate_audiobook,
            audiobook_gen::generate_audiobook_cancel,
            audiobook_gen::delete_generated_audiobook,
            supertonic::tts_prefetch,
            offload_commands::tts_neural_status,
            offload_commands::tts_engine_unload,
            offload_commands::trim_memory,
            lifecycle::app_quit_ready,
            lifecycle::app_restart,
            offload_commands::sqlite_list_cover_versions,
            offload_commands::cli_setup_status,
            cli_install::remove_linux_cli_symlink,
            offload_commands::tts_speak,
            offload_commands::tts_stop,
            offload_commands::tts_pause,
            offload_commands::tts_resume,
            offload_commands::tts_get_voices,
            epub_parser::prefetch_zip_metadata,
            epub_entries::epub_read_entry,
            offload_commands::rewrite_epub_metadata,
            offload_commands::read_file,
            offload_commands::read_cbr_as_cbz,
            offload_commands::prepare_cbr_as_cbz,
            offload_commands::read_pdf_file,
            offload_commands::read_pdf_file_size,
            offload_commands::read_pdf_range,
            offload_commands::get_pdf_metadata,
            offload_commands::prefetch_pdf_structure,
            open_files::take_pending_open_files,
            lifecycle::app_build_info,
            offload_commands::fetch_rss_feed,
            offload_commands::fetch_url_content,
            offload_commands::fetch_binary_content,
            offload_commands::fetch_cover_image,
            library_folder::pick_library_folder_mobile,
            library_folder::scan_library_folder_mobile,
            library_folder::cancel_import_job,
            offload_commands::scan_library_folder_desktop,
            android::save_share_image_mobile,
            android::save_file_mobile,
            android::materialize_android_content_uri,
            offload_commands::sqlite_save_book_data,
            offload_commands::finish_book_import,
            offload_commands::import_book_path,
            offload_commands::sqlite_register_materialized_book,
            offload_commands::sqlite_get_book_data,
            offload_commands::sqlite_delete_book_data,
            offload_commands::sqlite_get_materialized_book_path,
            offload_commands::sqlite_save_cover_image,
            offload_commands::sqlite_get_cover_image,
            offload_commands::sqlite_delete_cover_image,
            offload_commands::sqlite_get_storage_stats,
            offload_commands::sqlite_cleanup_orphaned_storage,
            offload_commands::sqlite_clear_all_storage,
            offload_commands::sqlite_get_kv,
            offload_commands::sqlite_check_goal_reminder,
            offload_commands::sqlite_batch_get_kv,
            offload_commands::sqlite_set_kv,
            offload_commands::sqlite_delete_kv,
            offload_commands::sqlite_count_kv_by_prefix,
            offload_commands::sqlite_delete_kv_by_prefix,
            offload_commands::sqlite_set_blob,
            offload_commands::sqlite_get_blob,
            offload_commands::sqlite_delete_blob,
            offload_commands::sqlite_delete_blobs_by_prefix,
            offload_commands::sqlite_get_blob_stats,
            offload_commands::sqlite_index_book_fts,
            offload_commands::sqlite_index_books_fts_batch,
            offload_commands::sqlite_search_books,
            offload_commands::sqlite_save_book_metadata,
            offload_commands::sqlite_get_book_metadata,
            offload_commands::sqlite_delete_book_metadata,
            offload_commands::sqlite_load_all_books,
            offload_commands::sqlite_update_book_progress,
            offload_commands::sqlite_save_book_annotations,
            offload_commands::sqlite_get_book_annotations,
            offload_commands::sqlite_load_all_annotations,
            offload_commands::sqlite_upsert_annotation,
            offload_commands::sqlite_delete_annotation,
            offload_commands::sqlite_merge_sync_entries,
            offload_commands::sqlite_list_sync_conflicts,
            offload_commands::sqlite_dismiss_sync_conflicts,
            offload_commands::sqlite_shrink_memory,
            offload_commands::sqlite_query_books_window,
            offload_commands::sqlite_get_rss_feeds,
            offload_commands::sqlite_save_rss_feed,
            offload_commands::sqlite_delete_rss_feed,
            offload_commands::sqlite_get_rss_articles,
            offload_commands::sqlite_get_rss_article,
            offload_commands::sqlite_get_rss_article_content,
            offload_commands::sqlite_save_rss_article,
            offload_commands::sqlite_mark_article_read,
            offload_commands::sqlite_mark_article_favorite,
            offload_commands::sqlite_mark_article_saved,
            offload_commands::sqlite_delete_rss_article,
            offload_commands::sqlite_cleanup_old_rss_articles,
            offload_commands::sqlite_record_reading_session,
            offload_commands::sqlite_record_reading_chunk,
            offload_commands::evaluate_reading_rhythm,
            offload_commands::sqlite_get_reading_sessions,
            offload_commands::sqlite_get_vocabulary_terms,
            offload_commands::sqlite_save_vocabulary_term,
            offload_commands::sqlite_delete_vocabulary_term,
            fuzzy_search::fuzzy_rank_candidates,
            fuzzy_search::two_tier_search_books,
            sync_commands::iroh_start,
            sync_commands::iroh_stop,
            sync_commands::iroh_network_change,
            sync_commands::generate_pairing_qr,
            sync_commands::submit_pairing_code,
            sync_commands::get_device_identity,
            sync_commands::set_device_fingerprint,
            sync_commands::get_paired_devices,
            sync_commands::unpair_device,
            sync_commands::set_device_name,
            sync_commands::sync_probe_device,
            sync_commands::respond_pairing_request,
            sync_commands::close_pairing_qr,
            sync_commands::docs_create_sync_doc,
            sync_commands::docs_import_sync_doc,
            sync_commands::docs_set_entry,
            sync_commands::docs_set_entries,
            sync_commands::docs_retain_own_entries,
            sync_commands::docs_get_all_entries,
            sync_commands::docs_get_changed_entries,
            sync_commands::docs_ack_entries,
            sync_commands::docs_purge_entities,
            sync_commands::docs_sync_now,
            sync_commands::sync_provision_from_sqlite,
            sync_commands::sync_hydrate_from_docs,
            sync_commands::sync_run_round_rust,
            file_transfer::download_book_file,
            sync_commands::clear_sync_databases,
            cloud_sync::cloud_auth_status,
            cloud_sync::cloud_auth_start_device_login,
            cloud_sync::cloud_auth_poll_device_login,
            cloud_sync::cloud_auth_logout,
            cloud_sync::cloud_redeem_coupon,
            cloud_sync::cloud_key_setup,
            cloud_sync::cloud_key_unlock,
            cloud_sync::cloud_sync_now,
            cloud_sync::cloud_sync_cancel,
            cloud_sync::cloud_upload_book_blob,
            cloud_sync::cloud_download_book_blob,
            cloud_sync::cloud_download_book,
            cloud_sync::cloud_start_event_stream,
            cloud_sync::cloud_stop_event_stream,
            android::set_android_fingerprint,
            android::reminder_status,
            android::system_insets,
            android::configure_reading_reminder,
            android::open_exact_alarm_settings,
            android::open_notification_settings,
            window::hide_to_tray,
            dictionary_net::download_and_extract_stardict,
            dictionary_net::cancel_stardict_download,
            stardict::stardict_lookup,
            stardict::stardict_delete,
            dictionary_net::fetch_online_definition,
            batch_ingest::ingest_books_native,
            book_search::search_book_content,
            offload_commands::decompress_palmdoc_record,
            offload_commands::get_mobi_metadata,
            article_extractor::fetch_and_extract_article_native,
            offload_commands::extract_article_from_html_native,
            opds_net::opds_load,
            opds_net::opds_search,
            opds_net::opds_download,
            opds_net::opds_cleanup_download,
            window::open_book_in_new_window,
            mdict::mdx_lookup,
            mdict::mdx_import_bytes,
            vault_export::vault_export_snapshot,
            rss_parser::parse_rss_feed_native,
            rss_parser::fetch_and_parse_rss_feed,
            rss_parser::render_markdown_to_html,
            rss_parser::render_markdown_batch,
            offload_commands::evaluate_rss_feed_intelligence,
            offload_commands::record_rss_signal_feedback,
            image_ops::downsample_cover,
            image_ops::extract_cover_palette,
            stemmer::lemmatize_word,
            article_epub::create_article_epub_native,
            db_backup::db_health_status,
            db_backup::db_health_dismiss,
            db_backup::db_list_snapshots,
            db_backup::db_delete_snapshot,
            db_backup::db_backup_create,
            db_backup::db_backup_inspect,
            db_backup::db_backup_restore,
            db_backup::db_restore_snapshot,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
