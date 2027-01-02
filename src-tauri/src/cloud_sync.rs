//! End-to-end encrypted Cloud Sync client for Theorem.
//!
//! Uses `theorem_sync_core::cloud_crypto` for `KEK`-wraps-`DEK` key custody,
//! blinded object/deletion HMACs, compressed delta batches, and streaming
//! chunked book blob transfers directly against presigned R2 URLs.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures::StreamExt;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Manager;
use theorem_sync_core::{cloud_crypto, sync_engine, sync_protocol};
use zeroize::Zeroizing;

use crate::cloud_keystore::{self, CloudAccount, CloudCredentials};
use crate::database::{
    clear_cloud_provision_hashes_inner, collect_sqlite_sync_entries_inner,
    collect_sqlite_tombstones_inner, load_cloud_provision_hashes_inner,
    materialized_book_path_in_dir, parse_sync_date, save_cloud_provision_hashes_inner,
    sqlite_get_book_metadata_inner, sqlite_merge_sync_entries_with_dir,
    sqlite_register_materialized_book_inner, sqlite_save_book_metadata_inner, with_atomic_write,
    DataStore, ProvisionCandidate,
};
use crate::error::{AppError, ErrorKind, StructuredAppError};

pub const DEFAULT_CLOUD_API_ORIGIN: &str = "https://sync.fundaments.work";
pub const DEFAULT_CLOUD_PORTAL_ORIGIN: &str = "https://cloud.fundaments.work";
const EXTERNAL_OBJECT_THRESHOLD_BYTES: usize = 16 * 1024;
const CLOUD_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// A download that receives nothing for this long has stalled. There is no
/// limit on the whole transfer: a large book on a slow connection takes long.
const DOWNLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// The same for uploads. The last of an upload waits in network buffers, where
/// its progress cannot be seen, so this is longer.
const UPLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// Pieces an upload is handed to the network in.
const UPLOAD_PIECE_BYTES: usize = 64 * 1024;
/// Objects uploaded or downloaded at the same time.
const OBJECT_CONCURRENCY: usize = 6;
/// The server sends a keepalive every 25 seconds; without one, the stream is dead.
const EVENT_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_EVENT_LINE_BYTES: usize = 64 * 1024;
/// Settings waits for this answer before it offers to set up or unlock sync.
const ACCOUNT_PROFILE_TIMEOUT: Duration = Duration::from_secs(8);
/// Book uploads that may fail in a row on the network before the round gives
/// up on the rest: each can take `UPLOAD_IDLE_TIMEOUT` to fail.
const MAX_CONSECUTIVE_BLOB_NETWORK_FAILURES: usize = 2;
const MAX_DELTA_PAYLOAD_BYTES: usize = 32 * 1024 * 1024;
/// Metadata put inline in one pushed delta; a larger change set is pushed as
/// several. Escaping can double it, which stays under `MAX_DELTA_PAYLOAD_BYTES`.
const MAX_DELTA_INLINE_BYTES: usize = 12 * 1024 * 1024;
/// Objects one push may hold: the server refuses more.
const MAX_PUSH_OBJECTS: usize = 1_000;
/// Object bytes in one push, which are encrypted in memory before they upload.
const MAX_PUSH_OBJECT_BYTES: usize = 64 * 1024 * 1024;
/// The upload gateway refuses larger book files.
const MAX_BLOB_FILE_BYTES: u64 = 60 * 1024 * 1024;
const MAX_ENCRYPTED_BLOB_BYTES: u64 = 256 * 1024 * 1024;
/// What encryption adds to a chunk of a book file: its length, nonce and tag.
const BLOB_CHUNK_OVERHEAD_BYTES: u64 = 4 + 12 + 16;
/// Largest delta read back. Versions before 1.6.5 pushed any size in one delta.
const MAX_PULLED_DELTA_BYTES: usize = 256 * 1024 * 1024;
const MAX_SEQ_CONFLICT_RETRIES: usize = 2;
/// `syncd` rejects checkpoint ciphertext above this size.
const MAX_CHECKPOINT_BYTES: usize = 64 * 1024 * 1024;
/// Compact old deltas into a checkpoint once this many sit after the last one.
const CHECKPOINT_COMPACT_AFTER_DELTAS: u64 = 50;

static CLOUD_SYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Wakes the running round; `CLOUD_SYNC_CANCEL_ROUND` makes a cancel that
/// arrives before the round reaches its wait target only that round.
static CLOUD_SYNC_CANCEL: tokio::sync::Notify = tokio::sync::Notify::const_new();
static CLOUD_SYNC_CANCEL_ROUND: StdMutex<Option<String>> = StdMutex::new(None);
static CLOUD_AUTH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Added to the pause between sign-in polls: 5 seconds each time the server
/// says `slow_down` (RFC 8628).
static DEVICE_POLL_EXTRA_SECS: AtomicU64 = AtomicU64::new(0);
const MAX_DEVICE_POLL_EXTRA_SECS: u64 = 30;
static CLOUD_EVENT_STREAM_CANCEL: std::sync::Mutex<Option<tokio::sync::watch::Sender<bool>>> =
    std::sync::Mutex::new(None);

fn stop_event_stream_internal() {
    if let Some(tx) = CLOUD_EVENT_STREAM_CANCEL
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
    {
        let _ = tx.send(true);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceLoginStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudStatus {
    pub signed_in: bool,
    pub uid: Option<String>,
    pub email: Option<String>,
    pub key_epoch: u32,
    pub key_unlocked: bool,
    pub last_cloud_seq: u64,
    pub last_cloud_sync_at: Option<String>,
    pub api_origin: String,
    /// Whether the plan includes automatic sync, as the server last said;
    /// `None` when it has not said.
    pub auto_sync: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncReport {
    pub pulled_deltas: usize,
    pub merged_entries: usize,
    pub pushed_seq: Option<u64>,
    pub last_cloud_seq: u64,
    #[serde(default)]
    pub pulled_entries: HashMap<String, String>,
    /// Book ID to `blobHash`, for the books whose metadata in SQLite got one
    /// in this round. The app's own copy of the book needs it too.
    #[serde(default)]
    pub uploaded_blob_hashes: HashMap<String, String>,
}

/// How a round started by the app ended. Entries it pulled are already in
/// SQLite and will not be pulled again, so they reach the webview even when the
/// round was cancelled or failed afterwards.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncOutcome {
    #[serde(flatten)]
    pub report: CloudSyncReport,
    pub cancelled: bool,
    pub failure: Option<StructuredAppError>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CloudSyncPhase {
    Connecting,
    Pulling,
    UploadingBooks,
    Pushing,
}

/// Payload of `cloud-sync-progress`. `total` is 0 when a phase has no count.
/// While pulling it counts change sets, then also the large entries stored
/// apart from them, so `total` grows once when those are known.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncProgress {
    pub phase: CloudSyncPhase,
    pub done: usize,
    pub total: usize,
}

type ProgressSink<'a> = &'a (dyn Fn(CloudSyncProgress) + Send + Sync);

fn report_phase(progress: ProgressSink<'_>, phase: CloudSyncPhase) {
    progress(CloudSyncProgress {
        phase,
        done: 0,
        total: 0,
    });
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySetupResult {
    pub key_epoch: u32,
    pub recovery_words: String,
}

/// The part of `GET /v1/me` this client reads.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountProfile {
    key_epoch: Option<u32>,
    entitlement: Option<Entitlement>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entitlement {
    auto_sync: Option<bool>,
    #[serde(default)]
    blob_quota_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncKeyEnvelope {
    key_epoch: u32,
    kdf_salt_b64: String,
    kdf_mem_kib: u32,
    kdf_iters: u32,
    kdf_lanes: u32,
    wrapped_dek_b64: String,
    key_check_tag_hex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceTokenResponse {
    access_token: String,
    refresh_token: String,
    uid: String,
    device_id: String,
    expires_in: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresignedUploadTarget {
    key: String,
    upload_url: String,
    content_length: u64,
    expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObjectUploadSpec {
    obj_hmac: String,
    size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PushPrepareResponse {
    reservation_id: String,
    delta_target: PresignedUploadTarget,
    object_targets: Vec<PresignedUploadTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeletedMarkerWire {
    entity_hmac: String,
    deleted_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PushCommitResponse {
    seq: u64,
    key_epoch: u32,
    server_time_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PullDeltaDescriptor {
    seq: u64,
    device_id: String,
    size_bytes: u64,
    download_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PullResponse {
    key_epoch: u32,
    latest_seq: u64,
    active_checkpoint_seq: u64,
    checkpoint_download_url: Option<String>,
    deltas: Vec<PullDeltaDescriptor>,
    deleted_markers: Vec<DeletedMarkerWire>,
    server_time_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckpointPrepareResponse {
    reservation_id: String,
    target: PresignedUploadTarget,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeltaEnvelopePayload {
    format_version: u16,
    protocol: u8,
    uid: String,
    device_id: String,
    key_epoch: u32,
    sent_at_ms: i64,
    entries: HashMap<String, String>,
    external_objects: HashMap<String, String>,
    deleted_keys: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlobPrepareResponse {
    already_exists: bool,
    reservation_id: Option<String>,
    upload_target: Option<PresignedUploadTarget>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BlobDownloadResponse {
    blob_hmac: String,
    size_bytes: u64,
    download_url: String,
    expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObjectDownloadResponse {
    obj_hmac: String,
    size_bytes: u64,
    download_url: String,
    expires_at_ms: i64,
}

#[derive(Deserialize)]
struct ProblemBody {
    code: Option<String>,
    title: Option<String>,
}

pub fn resolve_api_origin() -> String {
    std::env::var("THEOREM_CLOUD_ORIGIN")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_CLOUD_API_ORIGIN.to_string())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(0))
        .unwrap_or(0)
}

/// An ISO 8601 time, the form the app stores dates in.
fn iso_from_ms(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn map_http_error(status: reqwest::StatusCode, body: &[u8]) -> AppError {
    let parsed = serde_json::from_slice::<ProblemBody>(body).ok();
    let code = parsed
        .as_ref()
        .and_then(|p| p.code.as_deref())
        .unwrap_or("");
    let title = parsed
        .as_ref()
        .and_then(|p| p.title.as_deref())
        .unwrap_or("Cloud Sync request failed");

    let kind = match (status.as_u16(), code) {
        (401, _) | (_, "unauthorized") => ErrorKind::Unauthorized,
        (403, _) | (_, "forbidden") => ErrorKind::Forbidden,
        (413, _) | (_, "quota_exceeded") => ErrorKind::QuotaExceeded,
        (429, _) | (_, "rate_limited") => ErrorKind::RateLimited,
        (409, _) | (_, "seq_conflict" | "key_epoch_mismatch") => ErrorKind::Conflict,
        (404, _) | (_, "not_found") => ErrorKind::NotFound,
        (400 | 428, _) => ErrorKind::InvalidInput,
        _ => ErrorKind::Network,
    };
    let message = match code {
        "key_epoch_mismatch" => {
            "Your sync key changed on another device. Unlock it again to keep syncing.".to_string()
        }
        "seq_conflict" => {
            "Another device was syncing at the same time. Try again in a moment.".to_string()
        }
        _ => format!("{title} (HTTP {})", status.as_u16()),
    };
    AppError::new(kind, message)
}

fn store_cloud_state(
    conn: &Connection,
    uid: &str,
    email: Option<&str>,
    api_origin: &str,
    key_epoch: u32,
    last_cloud_seq: u64,
    last_sync_at: Option<&str>,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO cloud_sync_state (id, uid, email, portal_origin, api_origin, key_epoch, last_cloud_seq, last_cloud_sync_at)
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
             uid = excluded.uid,
             email = COALESCE(excluded.email, cloud_sync_state.email),
             api_origin = excluded.api_origin,
             key_epoch = excluded.key_epoch,
             last_cloud_seq = excluded.last_cloud_seq,
             last_cloud_sync_at = COALESCE(excluded.last_cloud_sync_at, cloud_sync_state.last_cloud_sync_at)",
        params![
            uid,
            email,
            DEFAULT_CLOUD_PORTAL_ORIGIN,
            api_origin,
            key_epoch,
            i64::try_from(last_cloud_seq).unwrap_or(0),
            last_sync_at,
        ],
    )?;
    Ok(())
}

/// Forgets what this device recorded about the cloud's contents.
fn forget_cloud_contents(conn: &Connection) -> rusqlite::Result<()> {
    clear_cloud_provision_hashes_inner(conn)?;
    conn.execute("DELETE FROM cloud_deleted_markers", [])?;
    conn.execute("DELETE FROM cloud_blob_state", [])?;
    Ok(())
}

/// Records a key epoch that another device set. Resetting the key clears the
/// cloud backup, so this device starts again from the first delta and offers
/// everything it has.
fn adopt_key_epoch(
    conn: &Connection,
    uid: &str,
    api_origin: &str,
    key_epoch: u32,
) -> rusqlite::Result<()> {
    forget_cloud_contents(conn)?;
    // Strip stale blobHash references pointing at blobs encrypted under the old epoch
    // for books whose file never lived locally (`syncedWithoutFile = true`).
    conn.execute(
        "UPDATE book_metadata
         SET metadata_json = json_remove(metadata_json, '$.blobHash'),
             updated_at = unixepoch()
         WHERE json_extract(metadata_json, '$.syncedWithoutFile') = 1
           AND json_extract(metadata_json, '$.blobHash') IS NOT NULL",
        [],
    )?;
    store_cloud_state(conn, uid, None, api_origin, key_epoch, 0, None)
}

type CloudStateRow = (String, Option<String>, String, u32, u64, Option<String>);

fn load_cloud_state(conn: &Connection) -> rusqlite::Result<Option<CloudStateRow>> {
    conn.query_row(
        "SELECT uid, email, api_origin, key_epoch, last_cloud_seq, last_cloud_sync_at
         FROM cloud_sync_state WHERE id = 1",
        [],
        |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                u64::try_from(r.get::<_, i64>(4)?).unwrap_or(0),
                r.get(5)?,
            ))
        },
    )
    .optional()
}

pub async fn start_device_login(
    api_origin: &str,
    device_name: &str,
    platform: &str,
) -> Result<DeviceLoginStart, AppError> {
    let client = crate::http::client().map_err(AppError::network)?;
    DEVICE_POLL_EXTRA_SECS.store(0, Ordering::Relaxed);
    start_device_login_with_client(api_origin, device_name, platform, &client).await
}

async fn start_device_login_with_client(
    api_origin: &str,
    device_name: &str,
    platform: &str,
    client: &reqwest::Client,
) -> Result<DeviceLoginStart, AppError> {
    let url = format!("{api_origin}/v1/auth/device/code");
    let resp = client
        .post(url)
        .timeout(CLOUD_REQUEST_TIMEOUT)
        .json(&serde_json::json!({
            "deviceName": device_name,
            "platform": platform,
        }))
        .send()
        .await
        .map_err(|e| AppError::network(format!("device login start failed: {e}")))?;
    let status = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid device code response: {e}")))
}

/// Asks whether the sign-in was approved. After a `slow_down` answer this
/// waits before it asks, which lengthens the caller's own interval.
pub async fn poll_device_login(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    device_code: &str,
) -> Result<Option<CloudCredentials>, AppError> {
    let extra = DEVICE_POLL_EXTRA_SECS.load(Ordering::Relaxed);
    if extra > 0 {
        tokio::time::sleep(Duration::from_secs(extra)).await;
    }
    let client = crate::http::client().map_err(AppError::network)?;
    poll_device_login_with_client(data_dir, store, api_origin, device_code, &client).await
}

async fn poll_device_login_with_client(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    device_code: &str,
    client: &reqwest::Client,
) -> Result<Option<CloudCredentials>, AppError> {
    let url = format!("{api_origin}/v1/auth/device/token");
    let resp = client
        .post(url)
        .timeout(CLOUD_REQUEST_TIMEOUT)
        .json(&serde_json::json!({ "deviceCode": device_code }))
        .send()
        .await
        .map_err(|e| AppError::network(format!("device token poll failed: {e}")))?;
    let status = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;

    if status == reqwest::StatusCode::PRECONDITION_REQUIRED {
        return Ok(None);
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        let mut current = DEVICE_POLL_EXTRA_SECS.load(Ordering::Relaxed);
        loop {
            let next = (current + 5).min(MAX_DEVICE_POLL_EXTRA_SECS);
            match DEVICE_POLL_EXTRA_SECS.compare_exchange_weak(
                current,
                next,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(observed) => current = observed,
            }
        }
        return Ok(None);
    }
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    let tok: DeviceTokenResponse = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid device token response: {e}")))?;

    // Guard against silently switching accounts across an existing local cloud root.
    let existing = store.with_connection(load_cloud_state)?;
    if let Some((prev, ..)) = &existing {
        if *prev != tok.uid {
            return Err(AppError::new(
                ErrorKind::Conflict,
                "signed into a different Theorem account; sign out or clear cloud state before switching accounts",
            ));
        }
    }

    let creds = CloudCredentials {
        uid: tok.uid.clone(),
        device_id: tok.device_id,
        access_token: tok.access_token,
        refresh_token: tok.refresh_token,
        expires_at_ms: now_ms() + i64::try_from(tok.expires_in * 1000).unwrap_or(3_600_000),
    };
    cloud_keystore::save_credentials(data_dir, &creds)?;
    // Signing in again to the same account keeps its key epoch and position.
    let (key_epoch, last_cloud_seq) = existing.map_or((0, 0), |s| (s.3, s.4));
    store.with_connection(|conn| {
        store_cloud_state(
            conn,
            &tok.uid,
            None,
            api_origin,
            key_epoch,
            last_cloud_seq,
            None,
        )
    })?;
    Ok(Some(creds))
}

/// The stored credentials, refreshed when they are about to expire or when the
/// server refused their access token (`rejected`).
///
/// Runs as a task of its own: a refresh spends the old refresh token, so a
/// cancelled round must not drop it before the new one is saved.
async fn valid_credentials(
    data_dir: &Path,
    api_origin: &str,
    client: &reqwest::Client,
    rejected: Option<String>,
) -> Result<CloudCredentials, AppError> {
    let (data_dir, api_origin, client) = (
        data_dir.to_path_buf(),
        api_origin.to_string(),
        client.clone(),
    );
    tokio::spawn(async move {
        load_or_refresh_credentials(&data_dir, &api_origin, &client, rejected.as_deref()).await
    })
    .await
    .map_err(|e| AppError::internal(format!("credential refresh stopped: {e}")))?
}

async fn load_or_refresh_credentials(
    data_dir: &Path,
    api_origin: &str,
    client: &reqwest::Client,
    rejected: Option<&str>,
) -> Result<CloudCredentials, AppError> {
    let _auth_guard = CLOUD_AUTH_LOCK.lock().await;
    let creds = cloud_keystore::load_credentials(data_dir)?.ok_or_else(|| {
        AppError::new(
            ErrorKind::Unauthorized,
            "not signed in to Theorem Cloud Sync",
        )
    })?;
    // Another request may have replaced the refused token already.
    let refused = rejected.is_some_and(|token| token == creds.access_token);
    if !refused && creds.expires_at_ms > now_ms() + 60_000 {
        return Ok(creds);
    }
    let resp = client
        .post(format!("{api_origin}/v1/auth/token/refresh"))
        .timeout(CLOUD_REQUEST_TIMEOUT)
        .json(&serde_json::json!({ "refreshToken": creds.refresh_token }))
        .send()
        .await
        .map_err(|e| AppError::network(format!("refresh token failed: {e}")))?;
    let status = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    let tok: DeviceTokenResponse = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid refresh response: {e}")))?;
    let updated = CloudCredentials {
        uid: tok.uid,
        device_id: tok.device_id,
        access_token: tok.access_token,
        refresh_token: tok.refresh_token,
        expires_at_ms: now_ms() + i64::try_from(tok.expires_in * 1000).unwrap_or(3_600_000),
    };
    cloud_keystore::save_credentials(data_dir, &updated)?;
    Ok(updated)
}

/// The signed-in account, for requests to the Cloud Sync server. An access
/// token the server refuses is refreshed once and the request sent again.
struct Session<'a> {
    data_dir: &'a Path,
    api_origin: &'a str,
    client: &'a reqwest::Client,
    uid: String,
    device_id: String,
    access_token: StdMutex<String>,
}

impl<'a> Session<'a> {
    async fn open(
        data_dir: &'a Path,
        api_origin: &'a str,
        client: &'a reqwest::Client,
    ) -> Result<Self, AppError> {
        let creds = valid_credentials(data_dir, api_origin, client, None).await?;
        Ok(Self {
            data_dir,
            api_origin,
            client,
            uid: creds.uid,
            device_id: creds.device_id,
            access_token: StdMutex::new(creds.access_token),
        })
    }

    /// Sends the request `build` makes; it is called again for a retry.
    /// `what` names the request in errors.
    async fn send(
        &self,
        what: &str,
        build: impl Fn(&reqwest::Client) -> reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, AppError> {
        let token = self
            .access_token
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        let failed = |e: reqwest::Error| AppError::network(format!("{what} failed: {e}"));
        let resp = build(self.client)
            .bearer_auth(&token)
            .send()
            .await
            .map_err(failed)?;
        if resp.status() != reqwest::StatusCode::UNAUTHORIZED {
            return Ok(resp);
        }
        drop(resp);
        let creds =
            valid_credentials(self.data_dir, self.api_origin, self.client, Some(token)).await?;
        *self
            .access_token
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = creds.access_token.clone();
        build(self.client)
            .bearer_auth(&creds.access_token)
            .send()
            .await
            .map_err(failed)
    }
}

/// What the server knows about this account.
async fn fetch_account(session: &Session<'_>) -> Result<AccountProfile, AppError> {
    let resp = session
        .send("fetch account", |c| {
            c.get(format!("{}/v1/me", session.api_origin))
                .timeout(ACCOUNT_PROFILE_TIMEOUT)
        })
        .await?;
    let status = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid account response: {e}")))
}

/// The key epoch the server has for this account; 0 when sync was never set up.
async fn fetch_server_key_epoch(session: &Session<'_>) -> Result<u32, AppError> {
    Ok(fetch_account(session).await?.key_epoch.unwrap_or(0))
}

/// Records what the account may do, unless it signed out in the meantime.
async fn record_account(data_dir: &Path, profile: &AccountProfile) -> Result<(), AppError> {
    let _auth_guard = CLOUD_AUTH_LOCK.lock().await;
    if cloud_keystore::load_credentials(data_dir)?.is_none() {
        return Ok(());
    }
    let account = CloudAccount {
        auto_sync: profile.entitlement.as_ref().and_then(|e| e.auto_sync),
        blob_quota_bytes: profile
            .entitlement
            .as_ref()
            .and_then(|e| e.blob_quota_bytes),
    };
    if cloud_keystore::load_account(data_dir) == account {
        return Ok(());
    }
    cloud_keystore::save_account(data_dir, &account)
}

fn emit_key_epoch_changed(app: Option<&tauri::AppHandle>, key_epoch: u32) {
    if let Some(app) = app {
        use tauri::Emitter;
        let _ = app.emit(
            "cloud-key-epoch-changed",
            serde_json::json!({ "keyEpoch": key_epoch }),
        );
    }
}

/// Brings the recorded key epoch in line with the server's, so an account set
/// up on another device is offered as locked and not as new.
fn apply_server_key_epoch(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    uid: &str,
    server_epoch: u32,
) -> Result<bool, AppError> {
    let local_epoch = store.with_connection(load_cloud_state)?.map_or(0, |s| s.3);
    if server_epoch == local_epoch {
        return Ok(false);
    }
    // Never lower the recorded epoch: a lower server value is stale, whether
    // or not the local key is still present.
    if server_epoch < local_epoch {
        return Ok(false);
    }
    if cloud_keystore::load_dek(data_dir)?.is_some() {
        // Epoch 0 next to a key was left by sign-ins before 1.6.5; the next
        // round checks the key against the server's envelope and records it.
        if local_epoch == 0 {
            return Ok(false);
        }
        cloud_keystore::clear_dek(data_dir);
    }
    store.with_connection(|conn| adopt_key_epoch(conn, uid, api_origin, server_epoch))?;
    Ok(true)
}

/// [`cloud_status_in`] after asking the server for the key epoch and
/// what the plan includes. Offline, or
/// while a round runs (which checks the epoch itself), it is the local status.
pub async fn refreshed_cloud_status_in(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
) -> Result<CloudStatus, AppError> {
    refreshed_cloud_status_in_with_app(data_dir, store, api_origin, None).await
}

async fn refreshed_cloud_status_in_with_app(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    app: Option<&tauri::AppHandle>,
) -> Result<CloudStatus, AppError> {
    let local = cloud_status_in(data_dir, store)?;
    if !local.signed_in {
        return Ok(local);
    }
    let client = crate::http::client().map_err(AppError::network)?;
    let fetched = async {
        let session = Session::open(data_dir, api_origin, &client).await?;
        let profile = fetch_account(&session).await?;
        Ok::<_, AppError>((session.uid, profile))
    }
    .await;
    match fetched {
        Ok((uid, profile)) => {
            record_account(data_dir, &profile).await?;
            if let Ok(_guard) = CLOUD_SYNC_LOCK.try_lock() {
                let server_epoch = profile.key_epoch.unwrap_or(0);
                if apply_server_key_epoch(data_dir, store, api_origin, &uid, server_epoch)? {
                    emit_key_epoch_changed(app, server_epoch);
                }
            }
        }
        Err(e) => log::debug!("[cloud-sync] account status is local only: {e}"),
    }
    cloud_status_in(data_dir, store)
}

pub fn cloud_status_in(data_dir: &Path, store: &DataStore) -> Result<CloudStatus, AppError> {
    let creds = cloud_keystore::load_credentials(data_dir)?;
    let dek_present = cloud_keystore::load_dek(data_dir)?.is_some();
    let state = store.with_connection(load_cloud_state)?;
    match (creds, state) {
        (
            Some(c),
            Some((uid, email, api_origin, key_epoch, last_cloud_seq, last_cloud_sync_at)),
        ) => Ok(CloudStatus {
            signed_in: true,
            uid: Some(if uid.is_empty() { c.uid } else { uid }),
            email,
            key_epoch,
            key_unlocked: dek_present,
            last_cloud_seq,
            last_cloud_sync_at,
            api_origin,
            auto_sync: cloud_keystore::load_account(data_dir).auto_sync,
        }),
        (Some(c), None) => Ok(CloudStatus {
            signed_in: true,
            uid: Some(c.uid),
            email: None,
            key_epoch: 0,
            key_unlocked: dek_present,
            last_cloud_seq: 0,
            last_cloud_sync_at: None,
            api_origin: resolve_api_origin(),
            auto_sync: cloud_keystore::load_account(data_dir).auto_sync,
        }),
        _ => Ok(CloudStatus {
            signed_in: false,
            uid: None,
            email: None,
            key_epoch: 0,
            key_unlocked: false,
            last_cloud_seq: 0,
            last_cloud_sync_at: None,
            api_origin: resolve_api_origin(),
            auto_sync: None,
        }),
    }
}

/// Signs out once no round and no token refresh is running. Either would
/// otherwise write the account, or new tokens, back after they were cleared.
async fn logout_when_idle(data_dir: &Path, store: &DataStore) -> Result<(), AppError> {
    let _sync_guard = CLOUD_SYNC_LOCK.lock().await;
    let _auth_guard = CLOUD_AUTH_LOCK.lock().await;
    logout_in(data_dir, store)
}

pub fn logout_in(data_dir: &Path, store: &DataStore) -> Result<(), AppError> {
    stop_event_stream_internal();
    cloud_keystore::clear_all_secrets(data_dir);
    store.with_connection(|conn| {
        conn.execute("DELETE FROM cloud_sync_state", [])?;
        forget_cloud_contents(conn)
    })
}

pub async fn redeem_coupon_in(
    data_dir: &Path,
    api_origin: &str,
    code: &str,
) -> Result<serde_json::Value, AppError> {
    let client = crate::http::client().map_err(AppError::network)?;
    redeem_coupon_with_client(data_dir, api_origin, code, &client).await
}

async fn redeem_coupon_with_client(
    data_dir: &Path,
    api_origin: &str,
    code: &str,
    client: &reqwest::Client,
) -> Result<serde_json::Value, AppError> {
    let session = Session::open(data_dir, api_origin, client).await?;
    let resp = session
        .send("redeem coupon", |c| {
            c.post(format!("{api_origin}/v1/me/coupons/redeem"))
                .timeout(CLOUD_REQUEST_TIMEOUT)
                .json(&serde_json::json!({ "code": code.trim() }))
        })
        .await?;
    let status = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid entitlement response: {e}")))
}

pub async fn setup_sync_key_in(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    passphrase: &str,
    reset_existing: bool,
) -> Result<KeySetupResult, AppError> {
    let client = crate::http::client().map_err(AppError::network)?;
    setup_sync_key_with_client(
        data_dir,
        store,
        api_origin,
        passphrase,
        reset_existing,
        &client,
    )
    .await
}

async fn setup_sync_key_with_client(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    passphrase: &str,
    reset_existing: bool,
    client: &reqwest::Client,
) -> Result<KeySetupResult, AppError> {
    if passphrase.trim().chars().count() < 8 {
        return Err(AppError::invalid_input(
            "passphrase must be at least 8 characters",
        ));
    }
    let session = Session::open(data_dir, api_origin, client).await?;
    let target_epoch = if reset_existing {
        // The epoch recorded here may be older than another device's reset.
        fetch_server_key_epoch(&session).await?.saturating_add(1)
    } else {
        1
    };

    let dek = cloud_crypto::generate_dek();
    let salt = cloud_crypto::generate_salt();
    let kek = cloud_crypto::derive_kek(
        passphrase,
        &salt,
        cloud_crypto::DEFAULT_KDF_MEM_KIB,
        cloud_crypto::DEFAULT_KDF_ITERS,
        cloud_crypto::DEFAULT_KDF_LANES,
    )
    .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let wrapped_dek = cloud_crypto::wrap_dek(&dek, &kek, &session.uid, target_epoch)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let key_check_tag =
        cloud_crypto::compute_key_check_tag(&subkeys.key_check_key, &session.uid, target_epoch)
            .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let recovery_words = cloud_crypto::dek_to_recovery_words(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;

    let envelope = SyncKeyEnvelope {
        key_epoch: target_epoch,
        kdf_salt_b64: URL_SAFE_NO_PAD.encode(salt),
        kdf_mem_kib: cloud_crypto::DEFAULT_KDF_MEM_KIB,
        kdf_iters: cloud_crypto::DEFAULT_KDF_ITERS,
        kdf_lanes: cloud_crypto::DEFAULT_KDF_LANES,
        wrapped_dek_b64: wrapped_dek,
        key_check_tag_hex: key_check_tag,
    };

    let path = if reset_existing {
        "/v1/sync/key/reset"
    } else {
        "/v1/sync/key/init"
    };
    let resp = session
        .send("sync key setup", |c| {
            c.post(format!("{api_origin}{path}"))
                .timeout(CLOUD_REQUEST_TIMEOUT)
                .json(&envelope)
        })
        .await?;
    let status = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !reset_existing && status == reqwest::StatusCode::CONFLICT {
        // Set up on another device since this one last looked.
        match fetch_server_key_epoch(&session).await {
            Ok(epoch) => {
                let _ = apply_server_key_epoch(data_dir, store, api_origin, &session.uid, epoch)?;
            }
            Err(e) => log::warn!("[cloud-sync] could not read the existing key epoch: {e}"),
        }
        return Err(AppError::new(
            ErrorKind::Conflict,
            "Sync is already set up for this account. Unlock it with your passphrase or 24 backup words, or reset the cloud backup.",
        ));
    }
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    let stored: SyncKeyEnvelope = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid key envelope: {e}")))?;

    cloud_keystore::save_dek(data_dir, &dek)?;
    store.with_connection(|conn| {
        if reset_existing {
            forget_cloud_contents(conn)?;
        }
        store_cloud_state(
            conn,
            &session.uid,
            None,
            api_origin,
            stored.key_epoch,
            0,
            None,
        )
    })?;
    Ok(KeySetupResult {
        key_epoch: stored.key_epoch,
        recovery_words,
    })
}

pub async fn unlock_sync_key_in(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    passphrase: Option<&str>,
    recovery_words: Option<&str>,
) -> Result<u32, AppError> {
    let client = crate::http::client().map_err(AppError::network)?;
    unlock_sync_key_with_client(
        data_dir,
        store,
        api_origin,
        passphrase,
        recovery_words,
        &client,
    )
    .await
}

async fn fetch_sync_key_envelope(session: &Session<'_>) -> Result<SyncKeyEnvelope, AppError> {
    let resp = session
        .send("fetch sync key", |c| {
            c.get(format!("{}/v1/sync/key", session.api_origin))
                .timeout(CLOUD_REQUEST_TIMEOUT)
        })
        .await?;
    let status = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid sync key envelope: {e}")))
}

/// Whether `dek` is the account's current sync key.
fn key_opens_envelope(dek: &[u8; 32], uid: &str, env: &SyncKeyEnvelope) -> Result<bool, AppError> {
    let subkeys = cloud_crypto::derive_subkeys(dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let tag = cloud_crypto::compute_key_check_tag(&subkeys.key_check_key, uid, env.key_epoch)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    Ok(tag == env.key_check_tag_hex)
}

async fn unlock_sync_key_with_client(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    passphrase: Option<&str>,
    recovery_words: Option<&str>,
    client: &reqwest::Client,
) -> Result<u32, AppError> {
    let session = Session::open(data_dir, api_origin, client).await?;
    let env = fetch_sync_key_envelope(&session).await?;

    let dek: Zeroizing<[u8; 32]> = if let Some(words) = recovery_words {
        cloud_crypto::recovery_words_to_dek(words)
            .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?
    } else if let Some(pw) = passphrase {
        let salt = URL_SAFE_NO_PAD
            .decode(&env.kdf_salt_b64)
            .map_err(|_| AppError::new(ErrorKind::Crypto, "invalid server KDF salt"))?;
        let kek =
            cloud_crypto::derive_kek(pw, &salt, env.kdf_mem_kib, env.kdf_iters, env.kdf_lanes)
                .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
        cloud_crypto::unwrap_dek(&env.wrapped_dek_b64, &kek, &session.uid, env.key_epoch)
            .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?
    } else {
        return Err(AppError::invalid_input(
            "provide either passphrase or recoveryWords",
        ));
    };

    if !key_opens_envelope(&dek, &session.uid, &env)? {
        return Err(AppError::new(
            ErrorKind::Crypto,
            "sync key verification tag mismatch (wrong key or passphrase)",
        ));
    }

    cloud_keystore::save_dek(data_dir, &dek)?;
    store.with_connection(|conn| {
        let (epoch, last_seq) = load_cloud_state(conn)?.map_or((0, 0), |s| (s.3, s.4));
        if epoch != env.key_epoch {
            return adopt_key_epoch(conn, &session.uid, api_origin, env.key_epoch);
        }
        store_cloud_state(
            conn,
            &session.uid,
            None,
            api_origin,
            env.key_epoch,
            last_seq,
            None,
        )
    })?;
    Ok(env.key_epoch)
}

fn compress_zstd(bytes: &[u8]) -> Result<Vec<u8>, AppError> {
    let mut encoder = zstd::Encoder::new(Vec::new(), 3)
        .map_err(|e| AppError::internal(format!("zstd init: {e}")))?;
    encoder
        .write_all(bytes)
        .map_err(|e| AppError::internal(format!("zstd write: {e}")))?;
    encoder
        .finish()
        .map_err(|e| AppError::internal(format!("zstd finish: {e}")))
}

fn decompress_zstd(bytes: &[u8]) -> Result<Vec<u8>, AppError> {
    let decoder = zstd::Decoder::new(bytes)
        .map_err(|e| AppError::new(ErrorKind::Crypto, format!("zstd decode init: {e}")))?;
    let mut out = Vec::new();
    decoder
        .take(MAX_PULLED_DELTA_BYTES as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|e| AppError::new(ErrorKind::Crypto, format!("zstd decode: {e}")))?;
    if out.len() > MAX_PULLED_DELTA_BYTES {
        return Err(AppError::new(
            ErrorKind::Corrupt,
            "a cloud change set is too large to read",
        ));
    }
    Ok(out)
}

/// Splits changed entries into deltas of at most `max_inline` inline bytes,
/// `MAX_PUSH_OBJECTS` objects and `MAX_PUSH_OBJECT_BYTES` in those objects.
/// Entries stored as separate objects count inline only with their key. Always
/// returns at least one (possibly empty) delta, for a push of deletions only.
fn split_into_deltas(
    changed: Vec<(String, String, String)>,
    max_inline: usize,
) -> Vec<Vec<(String, String, String)>> {
    let mut deltas = vec![Vec::new()];
    let (mut size, mut objects, mut object_bytes) = (0, 0, 0);
    for entry in changed {
        let (inline, object) = if entry.1.len() > EXTERNAL_OBJECT_THRESHOLD_BYTES {
            (0, entry.1.len())
        } else {
            (entry.1.len(), 0)
        };
        let entry_size = entry.0.len() + inline;
        let full = size + entry_size > max_inline
            || (object > 0
                && (objects == MAX_PUSH_OBJECTS || object_bytes + object > MAX_PUSH_OBJECT_BYTES));
        if size > 0 && full {
            deltas.push(Vec::new());
            (size, objects, object_bytes) = (0, 0, 0);
        }
        size += entry_size;
        objects += usize::from(object > 0);
        object_bytes += object;
        if let Some(delta) = deltas.last_mut() {
            delta.push(entry);
        }
    }
    deltas
}

/// Whether the server no longer has an object, as opposed to a failure that
/// can pass: only the latter may stop a round, or one lost cover would stop
/// sync for good.
fn is_gone(status: reqwest::StatusCode) -> bool {
    matches!(
        status,
        reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::GONE
    )
}

/// Waits for one step of a transfer, at most `limit`.
async fn within<T>(
    limit: Duration,
    what: &str,
    step: impl std::future::Future<Output = reqwest::Result<T>>,
) -> Result<T, AppError> {
    match tokio::time::timeout(limit, step).await {
        Ok(done) => done.map_err(|e| AppError::network(format!("{what} failed: {e}"))),
        Err(_) => Err(AppError::network(format!(
            "{what} stalled for {} seconds",
            limit.as_secs()
        ))),
    }
}

/// Downloads an object of at most `max_bytes` into memory.
async fn download_object(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
    what: &str,
) -> Result<(reqwest::StatusCode, Vec<u8>), AppError> {
    let mut resp = within(DOWNLOAD_IDLE_TIMEOUT, what, client.get(url).send()).await?;
    let mut body = Vec::new();
    while let Some(chunk) = within(DOWNLOAD_IDLE_TIMEOUT, what, resp.chunk()).await? {
        if body.len() + chunk.len() > max_bytes {
            return Err(AppError::network(format!(
                "{what} failed: larger than {max_bytes} bytes"
            )));
        }
        body.extend_from_slice(&chunk);
    }
    Ok((resp.status(), body))
}

/// Cuts data into the pieces an upload is sent in.
fn upload_pieces(data: Vec<u8>) -> impl Iterator<Item = std::io::Result<Vec<u8>>> + Send {
    (0..data.len())
        .step_by(UPLOAD_PIECE_BYTES)
        .map(move |start| {
            let end = data.len().min(start + UPLOAD_PIECE_BYTES);
            Ok(data[start..end].to_vec())
        })
}

/// Uploads `pieces`, `len` bytes in all, to a presigned URL (without the
/// account's Authorization header). Fails when none is taken for `idle`.
async fn upload_object(
    client: &reqwest::Client,
    url: &str,
    len: u64,
    pieces: impl Iterator<Item = std::io::Result<Vec<u8>>> + Send + 'static,
    idle: Duration,
    what: &str,
) -> Result<(), AppError> {
    let taken = Arc::new(AtomicU64::new(0));
    let counter = Arc::clone(&taken);
    let pieces = pieces.inspect(move |_| {
        counter.fetch_add(1, Ordering::Relaxed);
    });
    let send = client
        .put(url)
        .header(reqwest::header::CONTENT_LENGTH, len)
        .body(reqwest::Body::wrap_stream(futures::stream::iter(pieces)))
        .send();
    tokio::pin!(send);
    let mut seen = 0;
    let put = loop {
        if let Ok(done) = tokio::time::timeout(idle, &mut send).await {
            break done.map_err(|e| AppError::network(format!("{what} failed: {e}")))?;
        }
        let now = taken.load(Ordering::Relaxed);
        if now == seen {
            return Err(AppError::network(format!(
                "{what} stalled for {} seconds",
                idle.as_secs()
            )));
        }
        seen = now;
    };
    if !put.status().is_success() {
        return Err(AppError::network(format!(
            "{what} failed: HTTP {}",
            put.status().as_u16()
        )));
    }
    Ok(())
}

/// Reads an entry stored as an object of its own. `None` when the server no
/// longer has it or it cannot be decrypted: another try would read the same.
async fn fetch_external_object(
    session: &Session<'_>,
    r2_client: &reqwest::Client,
    batch_key: &[u8; 32],
    key_epoch: u32,
    obj_hmac: &str,
) -> Result<Option<String>, AppError> {
    let resp = session
        .send("fetch object URL", |c| {
            c.get(format!("{}/v1/sync/objects/{obj_hmac}", session.api_origin))
                .timeout(CLOUD_REQUEST_TIMEOUT)
        })
        .await?;
    let status = resp.status();
    if is_gone(status) {
        return Ok(None);
    }
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    let target: ObjectDownloadResponse = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid object download URL: {e}")))?;
    let (status, ciphertext) = download_object(
        r2_client,
        &target.download_url,
        MAX_DELTA_PAYLOAD_BYTES,
        "object download",
    )
    .await?;
    if is_gone(status) {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(AppError::network(format!(
            "object download failed: HTTP {}",
            status.as_u16()
        )));
    }
    Ok(cloud_crypto::decrypt_external_object(
        batch_key,
        &session.uid,
        key_epoch,
        obj_hmac,
        &ciphertext,
    )
    .ok()
    .and_then(|plain| String::from_utf8(plain).ok()))
}

/// Adds the entries stored as objects to `batch`, a few at a time. `wanted`
/// lists the objects each entry had in this pull, the newest last: only that
/// one is fetched, once however many entries share it, and an older one takes
/// its place when the server no longer has it. `done` steps were counted before.
#[allow(clippy::too_many_arguments)]
async fn fetch_external_objects(
    session: &Session<'_>,
    r2_client: &reqwest::Client,
    batch_key: &[u8; 32],
    key_epoch: u32,
    mut wanted: HashMap<String, Vec<String>>,
    batch: &mut HashMap<String, String>,
    mut done: usize,
    progress: ProgressSink<'_>,
) -> Result<(), AppError> {
    let mut total = done;
    while !wanted.is_empty() {
        let mut keys_of: HashMap<String, Vec<String>> = HashMap::new();
        wanted.retain(|key, objects| {
            let Some(object) = objects.pop() else {
                return false;
            };
            keys_of.entry(object).or_default().push(key.clone());
            true
        });
        total += keys_of.len();
        let mut fetched =
            futures::stream::iter(keys_of.into_iter().map(|(obj_hmac, keys)| async move {
                let value =
                    fetch_external_object(session, r2_client, batch_key, key_epoch, &obj_hmac)
                        .await?;
                Ok::<_, AppError>((keys, value))
            }))
            .buffer_unordered(OBJECT_CONCURRENCY);
        while let Some(object) = fetched.next().await {
            let (keys, value) = object?;
            done += 1;
            progress(CloudSyncProgress {
                phase: CloudSyncPhase::Pulling,
                done,
                total,
            });
            let Some(value) = value else {
                log::warn!("[cloud-sync] {keys:?} is gone from the cloud or cannot be decrypted");
                continue;
            };
            for key in keys {
                wanted.remove(&key);
                batch.insert(key, value.clone());
            }
        }
    }
    Ok(())
}

/// The markers of the entries this device holds exactly as it pulled them:
/// the cloud has these, so they are not uploaded again.
fn entries_equivalent_for_marker(key: &str, pulled: &str, local: &str) -> bool {
    if pulled == local {
        return true;
    }
    let (Ok(mut a), Ok(mut b)) = (
        serde_json::from_str::<serde_json::Value>(pulled),
        serde_json::from_str::<serde_json::Value>(local),
    ) else {
        return false;
    };
    if a == b {
        return true;
    }
    // `unreadCount` is derived locally per device and omitted by web clients, and
    // legacy/new peers may represent unread article progress as `null` or `0.0`.
    if key.starts_with(sync_engine::RSS_FEED_KEY_PREFIX) {
        if let (Some(oa), Some(ob)) = (a.as_object_mut(), b.as_object_mut()) {
            oa.remove("unreadCount");
            ob.remove("unreadCount");
            return oa == ob;
        }
    } else if key.starts_with(sync_engine::RSS_ARTICLE_KEY_PREFIX) {
        if let (Some(oa), Some(ob)) = (a.as_object_mut(), b.as_object_mut()) {
            let norm_zero = |obj: &mut serde_json::Map<String, serde_json::Value>| {
                if obj
                    .get("progress")
                    .is_some_and(|v| v.is_null() || v.as_f64() == Some(0.0))
                {
                    obj.remove("progress");
                }
            };
            norm_zero(oa);
            norm_zero(ob);
            return oa == ob;
        }
    }
    false
}

fn markers_of_pulled_entries(
    candidates: &[ProvisionCandidate],
    pulled: &HashMap<String, String>,
) -> Vec<(String, String)> {
    candidates
        .iter()
        .filter(|c| {
            pulled
                .get(&c.key)
                .is_some_and(|value| entries_equivalent_for_marker(&c.key, value, &c.value))
        })
        .map(|c| (c.key.clone(), c.marker.clone()))
        .collect()
}

/// Pulled covers, to be recorded by their value: the app stores them after the
/// round, so there is no entry of this device to compare them with yet.
fn pulled_covers(pulled: &HashMap<String, String>) -> Vec<(String, String)> {
    pulled
        .iter()
        .filter(|(key, _)| key.starts_with(sync_engine::COVER_KEY_PREFIX))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

/// The deletions made on this device of items stored in SQLite, as merge
/// entries. Another device may still upload an item it does not know is gone.
fn local_deletions(conn: &Connection) -> rusqlite::Result<Vec<(String, String)>> {
    Ok(collect_sqlite_tombstones_inner(conn)?
        .into_iter()
        .filter(|t| {
            matches!(
                t.entity_type.as_str(),
                "book" | "annotation" | "vocabulary" | "feed" | "rss_feed" | "rss_article"
            )
        })
        .map(|t| {
            (
                format!("tomb:{}:{}", t.entity_type, t.entity_id),
                t.raw_json,
            )
        })
        .collect())
}

/// Forgets what was uploaded for items this device no longer has, so that one
/// restored later (undo, a new import) is uploaded again even when its content
/// is what the cloud had before the deletion. Items pulled in this round stay:
/// the app may not have stored them yet.
fn forget_missing_items(
    conn: &Connection,
    candidates: &[ProvisionCandidate],
    pulled: &HashMap<String, String>,
    known_hashes: &mut HashMap<String, String>,
) -> rusqlite::Result<()> {
    let present: HashSet<&str> = candidates.iter().map(|c| c.key.as_str()).collect();
    let missing: Vec<String> = known_hashes
        .keys()
        .filter(|key| !present.contains(key.as_str()) && !pulled.contains_key(*key))
        .cloned()
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    with_atomic_write(conn, || {
        let mut stmt = conn.prepare("DELETE FROM cloud_provision_state WHERE entity_key = ?1")?;
        for key in &missing {
            stmt.execute(params![key])?;
        }
        Ok(())
    })?;
    for key in &missing {
        known_hashes.remove(key);
    }
    Ok(())
}

/// Whether this device's copy of an entry must wait for the next round. The
/// app merges pulled settings and reading statistics into its own after the
/// round, so until then the copy in SQLite is the one from before the merge
/// (on a new device, the defaults), and pushing it would replace what was pulled.
fn waits_for_app_merge(key: &str, pulled: &HashMap<String, String>) -> bool {
    matches!(
        key,
        sync_engine::SETTINGS_KEY | sync_engine::READING_STATS_KEY
    ) && pulled.contains_key(key)
}

pub async fn run_cloud_sync_round_in(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
) -> Result<CloudSyncReport, AppError> {
    let api_client = crate::http::client().map_err(AppError::network)?;
    let r2_client = crate::http::direct_object_client().map_err(AppError::network)?;
    run_cloud_sync_round_with_clients(data_dir, store, api_origin, &api_client, &r2_client).await
}

async fn run_cloud_sync_round_with_clients(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
) -> Result<CloudSyncReport, AppError> {
    let mut report = CloudSyncReport::default();
    cloud_sync_round(
        data_dir,
        store,
        api_origin,
        api_client,
        r2_client,
        &|_| {},
        &mut report,
        None,
    )
    .await?;
    Ok(report)
}

fn take_pending_cancel(round_id: &str) -> bool {
    let mut pending = CLOUD_SYNC_CANCEL_ROUND
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let matches = pending
        .as_deref()
        .is_some_and(|id| id.is_empty() || id == round_id);
    if matches {
        *pending = None;
    }
    matches
}

/// Waits for a cancel. With a round id, a cancel that arrived before this
/// future was polled is taken from the pending slot without losing it.
async fn wait_for_cancel(cancel: &tokio::sync::Notify, round_id: Option<&str>) {
    let Some(round_id) = round_id else {
        cancel.notified().await;
        return;
    };
    loop {
        let notified = cancel.notified();
        tokio::pin!(notified);
        // Register before checking the pending slot: a cancel between the
        // check and the wait then wakes this future.
        notified.as_mut().enable();
        if take_pending_cancel(round_id) {
            return;
        }
        notified.await;
    }
}

struct RoundCancel<'a> {
    notify: &'a tokio::sync::Notify,
    round_id: Option<&'a str>,
}

/// Runs a round until it ends or `cancel` is notified. A cancelled round stops
/// at its next network wait: each SQLite step has either happened or not.
#[cfg(test)]
async fn run_cancellable_round(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
    progress: ProgressSink<'_>,
    cancel: RoundCancel<'_>,
) -> Result<CloudSyncOutcome, AppError> {
    run_cancellable_round_with_app(
        data_dir, store, api_origin, api_client, r2_client, progress, cancel, None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn run_cancellable_round_with_app(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
    progress: ProgressSink<'_>,
    cancel: RoundCancel<'_>,
    app: Option<&tauri::AppHandle>,
) -> Result<CloudSyncOutcome, AppError> {
    let mut report = CloudSyncReport::default();
    let ended = tokio::select! {
        biased;
        () = wait_for_cancel(cancel.notify, cancel.round_id) => None,
        res = cloud_sync_round(
            data_dir, store, api_origin, api_client, r2_client, progress, &mut report, app,
        ) => Some(res),
    };
    let cancelled = ended.is_none();
    let failure = match ended {
        Some(Err(e)) if report.pulled_entries.is_empty() => return Err(e),
        Some(Err(e)) => Some(e.into()),
        Some(Ok(())) | None => None,
    };
    Ok(CloudSyncOutcome {
        report,
        cancelled,
        failure,
    })
}

/// One round: pull and merge, upload missing book files, push local changes.
/// `report` is filled in as it goes, so it is right wherever the round stops.
#[allow(clippy::too_many_arguments)]
async fn cloud_sync_round(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
    progress: ProgressSink<'_>,
    report: &mut CloudSyncReport,
    app: Option<&tauri::AppHandle>,
) -> Result<(), AppError> {
    report_phase(progress, CloudSyncPhase::Connecting);
    let _sync_guard = CLOUD_SYNC_LOCK.lock().await;
    let session = Session::open(data_dir, api_origin, api_client).await?;
    let dek = cloud_keystore::load_dek(data_dir)?.ok_or_else(|| {
        AppError::new(
            ErrorKind::Crypto,
            "Cloud Sync key is locked; unlock with your passphrase or recovery key first",
        )
    })?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;

    let state = store.with_connection_async(load_cloud_state).await?;
    let (mut last_cloud_seq, mut local_key_epoch) = match state {
        Some((uid, _, _, epoch, seq, _)) if uid == session.uid => (seq, epoch),
        _ => (0, 0),
    };

    report.last_cloud_seq = last_cloud_seq;

    'attempts: for attempt in 0..=MAX_SEQ_CONFLICT_RETRIES {
        // 1. Paginate unseen deltas since `last_cloud_seq`.
        let mut active_checkpoint_seq: u64;
        let mut pull_since = last_cloud_seq;
        let mut merged_batch: HashMap<String, String> = HashMap::new();
        let mut external_objects: HashMap<String, Vec<String>> = HashMap::new();
        let mut pulled_markers: Vec<DeletedMarkerWire> = Vec::new();
        let mut latest_server_seq;
        let mut key_epoch;

        loop {
            let pull_resp = session
                .send("cloud pull", |c| {
                    c.get(format!(
                        "{api_origin}/v1/sync/pull?since={pull_since}&limit=100"
                    ))
                    .timeout(CLOUD_REQUEST_TIMEOUT)
                })
                .await?;
            let pull_status = pull_resp.status();
            let pull_bytes = crate::http::read_response_bytes_bounded(pull_resp, 2 * 1024 * 1024)
                .await
                .map_err(AppError::network)?;
            if !pull_status.is_success() {
                return Err(map_http_error(pull_status, &pull_bytes));
            }
            let pull: PullResponse = serde_json::from_slice(&pull_bytes)
                .map_err(|e| AppError::network(format!("invalid pull response: {e}")))?;
            key_epoch = pull.key_epoch.max(1);
            latest_server_seq = pull.latest_seq;
            active_checkpoint_seq = pull.active_checkpoint_seq;

            // Without a recorded epoch (sign-ins before 1.6.5 lost it) only the
            // server's envelope tells whether the held key is still the current one.
            let key_outdated = if local_key_epoch > 0 {
                pull.key_epoch > local_key_epoch
            } else {
                pull.key_epoch > 0 && {
                    let env = fetch_sync_key_envelope(&session).await?;
                    !key_opens_envelope(&dek, &session.uid, &env)?
                }
            };
            if key_outdated {
                cloud_keystore::clear_dek(data_dir);
                let _ = store.with_connection(|conn| {
                    adopt_key_epoch(conn, &session.uid, api_origin, pull.key_epoch)
                });
                emit_key_epoch_changed(app, pull.key_epoch);
                return Err(AppError::new(
                    ErrorKind::Conflict,
                    "Sync key was reset on another device; unlock with your new passphrase or backup words",
                ));
            }
            local_key_epoch = key_epoch;

            if let Some(url) = &pull.checkpoint_download_url {
                // The server compacted history: start from the snapshot at
                // `active_checkpoint_seq` and pull deltas after it. Failures
                // here leave `last_cloud_seq` untouched so the next round retries.
                if pull.active_checkpoint_seq > last_cloud_seq {
                    progress(CloudSyncProgress {
                        phase: CloudSyncPhase::Pulling,
                        done: 0,
                        total: 1,
                    });
                    let (cp_status, cp_ct) = download_object(
                        r2_client,
                        url,
                        MAX_CHECKPOINT_BYTES,
                        "checkpoint download",
                    )
                    .await?;
                    if !cp_status.is_success() {
                        return Err(map_http_error(cp_status, &cp_ct));
                    }
                    let compressed = cloud_crypto::decrypt_checkpoint_payload(
                        &subkeys.batch_key,
                        &session.uid,
                        pull.key_epoch,
                        &cp_ct,
                    )
                    .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
                    let plain = decompress_zstd(&compressed)?;
                    let env: DeltaEnvelopePayload =
                        serde_json::from_slice(&plain).map_err(|e| {
                            AppError::new(
                                ErrorKind::Crypto,
                                format!("corrupt checkpoint JSON: {e}"),
                            )
                        })?;
                    if env.uid != session.uid || env.key_epoch != pull.key_epoch {
                        return Err(AppError::new(
                            ErrorKind::Crypto,
                            "checkpoint does not belong to this account or key epoch",
                        ));
                    }
                    let clamped_sent_at = sync_engine::clamp_timestamp_ms(
                        env.sent_at_ms,
                        pull.server_time_ms,
                        300_000,
                    );
                    for (k, v) in env.entries {
                        external_objects.remove(&k);
                        merged_batch.insert(k, v);
                    }
                    for entity_key in env.deleted_keys {
                        if let Some((entity_type, entity_id)) = entity_key.split_once(':') {
                            let tomb_key = format!("tomb:{entity_key}");
                            merged_batch.entry(tomb_key).or_insert_with(|| {
                                serde_json::json!({
                                    "entityType": entity_type,
                                    "entityId": entity_id,
                                    "deletedAt": iso_from_ms(clamped_sent_at),
                                })
                                .to_string()
                            });
                        }
                    }
                    for (entry_key, obj_hmac) in env.external_objects {
                        external_objects
                            .entry(entry_key)
                            .or_default()
                            .push(obj_hmac);
                    }
                    pull_since = pull_since.max(pull.active_checkpoint_seq);
                    log::info!(
                        "[cloud-sync] pulled checkpoint at seq {}",
                        pull.active_checkpoint_seq
                    );
                    progress(CloudSyncProgress {
                        phase: CloudSyncPhase::Pulling,
                        done: 1,
                        total: 1,
                    });
                }
            }

            let expected_deltas = report.pulled_deltas + pull.deltas.len();
            for delta in &pull.deltas {
                progress(CloudSyncProgress {
                    phase: CloudSyncPhase::Pulling,
                    done: report.pulled_deltas + 1,
                    total: expected_deltas,
                });
                let (dl_status, ct) = download_object(
                    r2_client,
                    &delta.download_url,
                    MAX_DELTA_PAYLOAD_BYTES,
                    "change set download",
                )
                .await?;
                if !dl_status.is_success() {
                    return Err(map_http_error(dl_status, &ct));
                }
                let compressed = cloud_crypto::decrypt_delta_payload(
                    &subkeys.batch_key,
                    &session.uid,
                    pull.key_epoch,
                    &delta.device_id,
                    &ct,
                )
                .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
                let plain = decompress_zstd(&compressed)?;
                let env: DeltaEnvelopePayload = serde_json::from_slice(&plain).map_err(|e| {
                    AppError::new(ErrorKind::Crypto, format!("corrupt delta JSON: {e}"))
                })?;
                let clamped_sent_at =
                    sync_engine::clamp_timestamp_ms(env.sent_at_ms, pull.server_time_ms, 300_000);

                for (k, v) in env.entries {
                    external_objects.remove(&k);
                    merged_batch.insert(k, v);
                }
                for entity_key in env.deleted_keys {
                    if let Some((entity_type, entity_id)) = entity_key.split_once(':') {
                        let tomb_key = format!("tomb:{entity_key}");
                        merged_batch.entry(tomb_key).or_insert_with(|| {
                            serde_json::json!({
                                "entityType": entity_type,
                                "entityId": entity_id,
                                "deletedAt": iso_from_ms(clamped_sent_at),
                            })
                            .to_string()
                        });
                    }
                }
                for (entry_key, obj_hmac) in env.external_objects {
                    external_objects
                        .entry(entry_key)
                        .or_default()
                        .push(obj_hmac);
                }
                report.pulled_deltas += 1;
            }

            pulled_markers.extend(pull.deleted_markers);
            let page_max = pull.deltas.last().map(|d| d.seq).unwrap_or(pull.latest_seq);
            if pull.deltas.is_empty() || page_max <= pull_since || page_max >= pull.latest_seq {
                break;
            }
            pull_since = page_max;
        }

        fetch_external_objects(
            &session,
            r2_client,
            &subkeys.batch_key,
            key_epoch,
            external_objects,
            &mut merged_batch,
            report.pulled_deltas,
            progress,
        )
        .await?;

        if !pulled_markers.is_empty() {
            store.with_connection(|conn| {
                for marker in &pulled_markers {
                    let remote_key = format!("hmac:{}", marker.entity_hmac);
                    conn.execute(
                        "INSERT INTO cloud_deleted_markers (entity_key, entity_hmac, deleted_at_ms)
                         VALUES (?1, ?2, ?3)
                         ON CONFLICT(entity_key) DO UPDATE SET
                             entity_hmac = excluded.entity_hmac,
                             deleted_at_ms = MAX(cloud_deleted_markers.deleted_at_ms, excluded.deleted_at_ms)",
                        params![remote_key, marker.entity_hmac, marker.deleted_at_ms],
                    )?;
                }
                Ok(())
            })?;
        }

        if !merged_batch.is_empty() {
            let pulled = merged_batch.clone();
            let merge_dir = data_dir.to_path_buf();
            store
                .with_merge_async(move |conn| {
                    for (key, value) in local_deletions(conn)? {
                        merged_batch.entry(key).or_insert(value);
                    }
                    sqlite_merge_sync_entries_with_dir(conn, merged_batch, Some(&merge_dir))?;
                    Ok(())
                })
                .await?;
            report.merged_entries += pulled.len();
            report.pulled_entries.extend(pulled);
        }
        last_cloud_seq = latest_server_seq;
        report.last_cloud_seq = last_cloud_seq;
        // Persist pulled seq & key_epoch immediately so a later push error doesn't lose pull progress.
        let _ = store.with_connection(|conn| {
            store_cloud_state(
                conn,
                &session.uid,
                None,
                api_origin,
                key_epoch,
                last_cloud_seq,
                None,
            )
        });

        // 2. Push local metadata diff + deletions FIRST so books, progress, and
        // highlights appear in Cloud immediately rather than waiting for all
        // book-file blob uploads to finish.
        match push_local_delta(
            data_dir,
            store,
            &session,
            r2_client,
            &subkeys,
            key_epoch,
            &mut last_cloud_seq,
            report,
            progress,
            attempt < MAX_SEQ_CONFLICT_RETRIES,
        )
        .await?
        {
            PushOutcome::SeqConflict => continue 'attempts,
            PushOutcome::Done => {}
        }

        // 3. Upload local cached book blobs not yet marked 'ready', flushing updated
        // `blobHash` metadata after every batch so uploaded books become readable
        // in Cloud progressively.
        upload_missing_book_blobs(
            data_dir,
            store,
            &session,
            r2_client,
            &subkeys,
            key_epoch,
            &mut last_cloud_seq,
            report,
            progress,
        )
        .await;
        // 4. Compact history into a checkpoint once enough deltas pile up.
        // Failure here is never fatal: the next round retries.
        match maybe_compact_checkpoint(
            data_dir,
            store,
            &session,
            r2_client,
            &subkeys,
            key_epoch,
            last_cloud_seq,
            active_checkpoint_seq,
            CHECKPOINT_COMPACT_AFTER_DELTAS,
        )
        .await
        {
            Ok(Some(seq)) => {
                log::info!("[cloud-sync] compacted history through seq {seq} into a checkpoint")
            }
            Ok(None) => {}
            Err(e) => log::warn!(
                "[cloud-sync] checkpoint compaction skipped: {}",
                e.message()
            ),
        }
        break;
    }

    let now_iso = theorem_sync_core::sync_crypto::now_iso8601();
    store.with_connection(|conn| {
        store_cloud_state(
            conn,
            &session.uid,
            None,
            api_origin,
            load_cloud_state(conn)?.map(|s| s.3).unwrap_or(1).max(1),
            last_cloud_seq,
            Some(&now_iso),
        )
    })?;
    Ok(())
}

/// Builds a full snapshot of the entries this device has already synced (the
/// markers in `cloud_provision_state` match their content, so any external
/// objects they reference exist in the cloud), encrypts it with the checkpoint
/// AAD and commits it through `/v1/sync/checkpoint/prepare` + put + `commit`.
#[allow(clippy::too_many_arguments)]
async fn maybe_compact_checkpoint(
    _data_dir: &Path,
    store: &DataStore,
    session: &Session<'_>,
    r2_client: &reqwest::Client,
    subkeys: &theorem_sync_core::cloud_crypto::CloudSubkeys,
    key_epoch: u32,
    up_to_seq: u64,
    active_checkpoint_seq: u64,
    min_deltas: u64,
) -> Result<Option<u64>, AppError> {
    let api_origin = session.api_origin;
    if up_to_seq == 0
        || up_to_seq <= active_checkpoint_seq
        || up_to_seq.saturating_sub(active_checkpoint_seq) < min_deltas
    {
        return Ok(None);
    }
    let snapshot = store
        .with_connection_async(|conn| {
            let candidates = collect_sqlite_sync_entries_inner(conn, false)?;
            let hashes = load_cloud_provision_hashes_inner(conn)?;
            Ok(candidates
                .into_iter()
                .filter(|c| {
                    hashes
                        .get(&c.key)
                        .is_some_and(|h| *h == sync_engine::content_fingerprint(&c.marker))
                })
                .collect::<Vec<_>>())
        })
        .await?;
    if snapshot.is_empty() {
        return Ok(None);
    }

    let mut inline_entries = HashMap::new();
    let mut external_objects = HashMap::new();
    let mut inline_bytes = 0usize;
    for entry in snapshot {
        if entry.value.len() > EXTERNAL_OBJECT_THRESHOLD_BYTES {
            // Same deterministic object key as delta pushes; the object was
            // uploaded when this entry was first pushed (or came from another
            // device) and still exists in the cloud.
            let obj_hmac =
                cloud_crypto::blinded_object_hmac(&subkeys.index_key, entry.value.as_bytes())
                    .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
            external_objects.insert(entry.key, obj_hmac);
        } else {
            inline_bytes = inline_bytes.saturating_add(entry.key.len() + entry.value.len());
            if inline_bytes > MAX_DELTA_INLINE_BYTES {
                log::info!("[cloud-sync] checkpoint skipped: snapshot too large inline");
                return Ok(None);
            }
            inline_entries.insert(entry.key, entry.value);
        }
    }

    let envelope = DeltaEnvelopePayload {
        format_version: 1,
        protocol: sync_protocol::SYNC_PROTOCOL,
        uid: session.uid.clone(),
        device_id: "checkpoint".to_string(),
        key_epoch,
        sent_at_ms: now_ms(),
        entries: inline_entries,
        external_objects,
        deleted_keys: Vec::new(),
    };
    let env_json = serde_json::to_vec(&envelope)
        .map_err(|e| AppError::internal(format!("serialize checkpoint envelope: {e}")))?;
    let compressed = compress_zstd(&env_json)?;
    let checkpoint_ct = cloud_crypto::encrypt_checkpoint_payload(
        &subkeys.batch_key,
        &session.uid,
        key_epoch,
        &compressed,
    )
    .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    if checkpoint_ct.len() > MAX_CHECKPOINT_BYTES {
        log::info!("[cloud-sync] checkpoint skipped: ciphertext over size limit");
        return Ok(None);
    }
    let checkpoint_size = u64::try_from(checkpoint_ct.len()).unwrap_or(u64::MAX);

    let prep_resp = session
        .send("checkpoint prepare", |c| {
            c.post(format!("{api_origin}/v1/sync/checkpoint/prepare"))
                .timeout(CLOUD_REQUEST_TIMEOUT)
                .json(&serde_json::json!({
                    "keyEpoch": key_epoch,
                    "upToSeq": up_to_seq,
                    "sizeBytes": checkpoint_size,
                }))
        })
        .await?;
    let prep_status = prep_resp.status();
    let prep_bytes = crate::http::read_response_bytes_bounded(prep_resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !prep_status.is_success() {
        return Err(map_http_error(prep_status, &prep_bytes));
    }
    let prep: CheckpointPrepareResponse = serde_json::from_slice(&prep_bytes)
        .map_err(|e| AppError::network(format!("invalid checkpoint prepare response: {e}")))?;

    upload_object(
        r2_client,
        &prep.target.upload_url,
        checkpoint_size,
        upload_pieces(checkpoint_ct),
        UPLOAD_IDLE_TIMEOUT,
        "checkpoint upload",
    )
    .await?;

    let commit_resp = session
        .send("checkpoint commit", |c| {
            c.post(format!("{api_origin}/v1/sync/checkpoint/commit"))
                .timeout(CLOUD_REQUEST_TIMEOUT)
                .json(&serde_json::json!({
                    "reservationId": prep.reservation_id,
                    "keyEpoch": key_epoch,
                    "upToSeq": up_to_seq,
                }))
        })
        .await?;
    let commit_status = commit_resp.status();
    let commit_bytes = crate::http::read_response_bytes_bounded(commit_resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !commit_status.is_success() {
        return Err(map_http_error(commit_status, &commit_bytes));
    }
    Ok(Some(up_to_seq))
}

enum PushOutcome {
    Done,
    SeqConflict,
}

fn strip_unbacked_blob_hash_for_cloud(
    candidate: &mut ProvisionCandidate,
    blocked_books: &HashSet<String>,
    ready_books: &HashSet<String>,
    free_blob_tier: bool,
) {
    let Some(book_id) = candidate.key.strip_prefix(sync_engine::BOOK_KEY_PREFIX) else {
        return;
    };
    let must_strip = if blocked_books.contains(book_id) {
        true
    } else if free_blob_tier && !ready_books.contains(book_id) {
        serde_json::from_str::<serde_json::Value>(&candidate.value)
            .ok()
            .is_some_and(|v| v.get("syncedWithoutFile").and_then(|s| s.as_bool()) != Some(true))
    } else {
        false
    };
    if !must_strip {
        return;
    }
    let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&candidate.value) else {
        return;
    };
    if let Some(obj) = val.as_object_mut() {
        if obj.remove("blobHash").is_some() {
            if let Ok(stripped) = serde_json::to_string(&val) {
                candidate.marker = stripped.clone();
                candidate.value = stripped;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn push_local_delta(
    data_dir: &Path,
    store: &DataStore,
    session: &Session<'_>,
    r2_client: &reqwest::Client,
    subkeys: &theorem_sync_core::cloud_crypto::CloudSubkeys,
    key_epoch: u32,
    last_cloud_seq: &mut u64,
    report: &mut CloudSyncReport,
    progress: ProgressSink<'_>,
    retry_on_conflict: bool,
) -> Result<PushOutcome, AppError> {
    let api_origin = session.api_origin;
    let mut blob_quota = cloud_keystore::load_account(data_dir).blob_quota_bytes;
    if blob_quota.is_none() {
        if let Ok(profile) = fetch_account(session).await {
            let _ = record_account(data_dir, &profile).await;
            blob_quota = profile
                .entitlement
                .as_ref()
                .and_then(|e| e.blob_quota_bytes);
        }
    }
    let free_blob_tier = blob_quota == Some(0);
    let pulled_entries_snapshot = report.pulled_entries.clone();
    let (candidates, known_hashes, tombstones, existing_deleted_by_hmac) = store
        .with_connection_async(move |conn| {
            let mut blocked_books: HashSet<String> = HashSet::new();
            let mut ready_books: HashSet<String> = HashSet::new();
            {
                let mut stmt =
                    conn.prepare("SELECT book_id, remote_status FROM cloud_blob_state")?;
                let rows = stmt.query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?;
                for row in rows {
                    let (book_id, status) = row?;
                    if status == "skipped_too_large" || status == "quota_blocked" {
                        blocked_books.insert(book_id);
                    } else if status == "ready" {
                        ready_books.insert(book_id);
                    }
                }
            }

            let mut c = collect_sqlite_sync_entries_inner(conn, false)?;
            for entry in &mut c {
                strip_unbacked_blob_hash_for_cloud(
                    entry,
                    &blocked_books,
                    &ready_books,
                    free_blob_tier,
                );
            }
            save_cloud_provision_hashes_inner(conn, &pulled_covers(&pulled_entries_snapshot))?;
            // After the covers: a copy already stored here has its own marker.
            let pulled = markers_of_pulled_entries(&c, &pulled_entries_snapshot);
            save_cloud_provision_hashes_inner(conn, &pulled)?;
            let mut h = load_cloud_provision_hashes_inner(conn)?;
            forget_missing_items(conn, &c, &pulled_entries_snapshot, &mut h)?;
            c.retain(|entry| !waits_for_app_merge(&entry.key, &pulled_entries_snapshot));
            let t = collect_sqlite_tombstones_inner(conn)?;
            let mut stmt =
                conn.prepare("SELECT entity_hmac, deleted_at_ms FROM cloud_deleted_markers")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?;
            let mut existing: HashMap<String, i64> = HashMap::new();
            for row in rows {
                let (hmac, ts) = row?;
                existing
                    .entry(hmac)
                    .and_modify(|cur| *cur = (*cur).max(ts))
                    .or_insert(ts);
            }
            Ok((c, h, t, existing))
        })
        .await?;
    let raw_pairs: Vec<(String, String, String)> = candidates
        .into_iter()
        .map(|c| (c.key, c.value, c.marker))
        .collect();
    let changed = sync_engine::filter_changed_entries(raw_pairs, &known_hashes);

    let mut deleted_markers = Vec::new();
    let mut deleted_keys = Vec::new();
    for tomb in &tombstones {
        let entity_key = format!("{}:{}", tomb.entity_type, tomb.entity_id);
        let deleted_at_ms = serde_json::from_str::<serde_json::Value>(&tomb.raw_json)
            .ok()
            .and_then(|v| parse_sync_date(v.get("deletedAt")))
            .unwrap_or_else(now_ms);
        let hmac = cloud_crypto::blinded_entity_hmac(&subkeys.index_key, &entity_key)
            .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
        if existing_deleted_by_hmac.get(&hmac).copied().unwrap_or(0) >= deleted_at_ms {
            continue;
        }
        deleted_keys.push(entity_key);
        deleted_markers.push(DeletedMarkerWire {
            entity_hmac: hmac,
            deleted_at_ms,
        });
    }

    if changed.is_empty() && deleted_markers.is_empty() {
        return Ok(PushOutcome::Done);
    }
    report_phase(progress, CloudSyncPhase::Pushing);

    // Chunk deleted_markers to stay within server limit (5000 per push).
    let marker_chunks: Vec<(&[String], &[DeletedMarkerWire])> = deleted_keys
        .chunks(5_000)
        .zip(deleted_markers.chunks(5_000))
        .collect();
    let base_deltas = split_into_deltas(changed, MAX_DELTA_INLINE_BYTES);
    let total_batches = base_deltas.len().max(marker_chunks.len());
    let mut delta_iter = base_deltas.into_iter();
    for index in 0..total_batches {
        let delta = delta_iter.next().unwrap_or_default();
        let (batch_deleted_keys, batch_deleted_markers): (Vec<String>, Vec<DeletedMarkerWire>) =
            marker_chunks
                .get(index)
                .map(|(k, m)| (k.to_vec(), m.to_vec()))
                .unwrap_or_default();
        let deleted_keys = batch_deleted_keys;
        let deleted_markers = batch_deleted_markers;
        let mut inline_entries = HashMap::new();
        let mut external_objects = HashMap::new();
        let mut ext_ciphertexts: Vec<(String, Vec<u8>)> = Vec::new();
        let mut obj_specs = Vec::new();
        let mut marker_updates = Vec::new();

        for (key, value, marker) in delta {
            if !marker.is_empty() {
                marker_updates.push((key.clone(), marker));
            }
            if value.len() > EXTERNAL_OBJECT_THRESHOLD_BYTES {
                let obj_hmac =
                    cloud_crypto::blinded_object_hmac(&subkeys.index_key, value.as_bytes())
                        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
                let obj_ct = cloud_crypto::encrypt_external_object(
                    &subkeys.batch_key,
                    &session.uid,
                    key_epoch,
                    &obj_hmac,
                    value.as_bytes(),
                )
                .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
                obj_specs.push(ObjectUploadSpec {
                    obj_hmac: obj_hmac.clone(),
                    size_bytes: u64::try_from(obj_ct.len()).unwrap_or(0),
                });
                external_objects.insert(key, obj_hmac.clone());
                ext_ciphertexts.push((obj_hmac, obj_ct));
            } else {
                inline_entries.insert(key, value);
            }
        }

        let envelope = DeltaEnvelopePayload {
            format_version: 1,
            protocol: sync_protocol::SYNC_PROTOCOL,
            uid: session.uid.clone(),
            device_id: session.device_id.clone(),
            key_epoch,
            sent_at_ms: now_ms(),
            entries: inline_entries,
            external_objects,
            deleted_keys: deleted_keys.clone(),
        };
        let env_json = serde_json::to_vec(&envelope)
            .map_err(|e| AppError::internal(format!("serialize delta envelope: {e}")))?;
        let compressed = compress_zstd(&env_json)?;
        let delta_ct = cloud_crypto::encrypt_delta_payload(
            &subkeys.batch_key,
            &session.uid,
            key_epoch,
            &session.device_id,
            &compressed,
        )
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;

        let prep_resp = session
            .send("push prepare", |c| {
                c.post(format!("{api_origin}/v1/sync/push/prepare"))
                    .timeout(CLOUD_REQUEST_TIMEOUT)
                    .json(&serde_json::json!({
                        "keyEpoch": key_epoch,
                        "deltaSizeBytes": delta_ct.len(),
                        "objects": obj_specs,
                    }))
            })
            .await?;
        let prep_status = prep_resp.status();
        // A presigned URL is about 1 KB, and there can be `MAX_PUSH_OBJECTS`.
        let prep_bytes = crate::http::read_response_bytes_bounded(prep_resp, 4 * 1024 * 1024)
            .await
            .map_err(AppError::network)?;
        if !prep_status.is_success() {
            return Err(map_http_error(prep_status, &prep_bytes));
        }
        let prep: PushPrepareResponse = serde_json::from_slice(&prep_bytes)
            .map_err(|e| AppError::network(format!("invalid push prepare response: {e}")))?;

        // Direct R2 PUT without Authorization header (bounded concurrency + progress).
        let upload_jobs: Vec<(String, Vec<u8>)> = prep
            .object_targets
            .iter()
            .filter_map(|target| {
                let at = ext_ciphertexts
                    .iter()
                    .position(|(hmac, _)| target.key.contains(hmac))?;
                let (_, ct) = ext_ciphertexts.swap_remove(at);
                Some((target.upload_url.clone(), ct))
            })
            .collect();
        let total_objects = upload_jobs.len();
        if total_objects > 0 {
            let mut completed_objects = 0usize;
            let mut stream =
                futures::stream::iter(upload_jobs.into_iter().map(|(url, ct)| async move {
                    upload_object(
                        r2_client,
                        &url,
                        ct.len() as u64,
                        upload_pieces(ct),
                        UPLOAD_IDLE_TIMEOUT,
                        "object upload",
                    )
                    .await
                }))
                .buffer_unordered(OBJECT_CONCURRENCY);
            while let Some(res) = stream.next().await {
                res?;
                completed_objects += 1;
                progress(CloudSyncProgress {
                    phase: CloudSyncPhase::Pushing,
                    done: completed_objects,
                    total: total_objects,
                });
            }
        }
        upload_object(
            r2_client,
            &prep.delta_target.upload_url,
            delta_ct.len() as u64,
            upload_pieces(delta_ct),
            UPLOAD_IDLE_TIMEOUT,
            "change set upload",
        )
        .await?;

        let base_seq = *last_cloud_seq;
        let commit_resp = session
            .send("push commit", |c| {
                c.post(format!("{api_origin}/v1/sync/push/commit"))
                    .timeout(CLOUD_REQUEST_TIMEOUT)
                    .json(&serde_json::json!({
                        "reservationId": prep.reservation_id,
                        "keyEpoch": key_epoch,
                        "baseSeq": base_seq,
                        "deletedMarkers": deleted_markers,
                    }))
            })
            .await?;
        let commit_status = commit_resp.status();
        let commit_bytes = crate::http::read_response_bytes_bounded(commit_resp, 64 * 1024)
            .await
            .map_err(AppError::network)?;
        if !commit_status.is_success() {
            let err = map_http_error(commit_status, &commit_bytes);
            if commit_status.as_u16() == 409
                && err.kind() == ErrorKind::Conflict
                && retry_on_conflict
            {
                let code = serde_json::from_slice::<ProblemBody>(&commit_bytes)
                    .ok()
                    .and_then(|p| p.code)
                    .unwrap_or_default();
                if code != "key_epoch_mismatch" {
                    log::info!("[cloud-sync] seq_conflict on push commit, re-pulling...");
                    return Ok(PushOutcome::SeqConflict);
                }
            }
            return Err(err);
        }
        let commit: PushCommitResponse = serde_json::from_slice(&commit_bytes)
            .map_err(|e| AppError::network(format!("invalid push commit response: {e}")))?;
        *last_cloud_seq = commit.seq;
        report.pushed_seq = Some(commit.seq);
        report.last_cloud_seq = commit.seq;

        store.with_connection(|conn| {
                save_cloud_provision_hashes_inner(conn, &marker_updates)?;
                // Now, not at the end of the round: the server announces this
                // push to the event stream while books still upload.
                conn.execute(
                    "UPDATE cloud_sync_state SET last_cloud_seq = ?1 WHERE id = 1",
                    params![i64::try_from(commit.seq).unwrap_or(0)],
                )?;
                for (entity_key, marker) in deleted_keys.iter().zip(&deleted_markers) {
                    conn.execute(
                        "INSERT INTO cloud_deleted_markers (entity_key, entity_hmac, deleted_at_ms)
                         VALUES (?1, ?2, ?3)
                         ON CONFLICT(entity_key) DO UPDATE SET
                             entity_hmac = excluded.entity_hmac,
                             deleted_at_ms = MAX(cloud_deleted_markers.deleted_at_ms, excluded.deleted_at_ms)",
                        params![entity_key, marker.entity_hmac, marker.deleted_at_ms],
                    )?;
                }
                Ok(())
            })?;
    }
    Ok(PushOutcome::Done)
}

#[allow(clippy::too_many_arguments)]
async fn upload_missing_book_blobs(
    data_dir: &Path,
    store: &DataStore,
    session: &Session<'_>,
    r2_client: &reqwest::Client,
    subkeys: &theorem_sync_core::cloud_crypto::CloudSubkeys,
    key_epoch: u32,
    last_cloud_seq: &mut u64,
    report: &mut CloudSyncReport,
    progress: ProgressSink<'_>,
) {
    delete_pending_book_blobs(store, session).await;

    let mut blob_quota = cloud_keystore::load_account(data_dir).blob_quota_bytes;

    type CandidateBlobRow = (String, String, Option<String>, Option<String>, i64, u32);
    let pending: Vec<CandidateBlobRow> = match store
        .with_connection_async(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT bm.book_id, bm.metadata_json, cbs.blob_hash, cbs.remote_status, COALESCE(cbs.metadata_committed_seq, 0), COALESCE(cbs.key_epoch, 0)
                 FROM book_metadata bm
                 LEFT JOIN cloud_blob_state cbs ON cbs.book_id = bm.book_id
                 WHERE cbs.book_id IS NULL
                    OR cbs.remote_status = 'pending'
                    OR cbs.remote_status = 'quota_blocked'
                    OR (cbs.remote_status = 'ready' AND ((cbs.key_epoch != 0 AND cbs.key_epoch != ?1) OR cbs.metadata_committed_seq = 0))",
            )?;
            let rows = stmt.query_map(params![key_epoch], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, u32>(5)?,
                ))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .await
    {
        Ok(v) => v,
        Err(e) => {
            log::warn!("[cloud-sync] failed to scan books for blob upload: {e}");
            return;
        }
    };

    let mut unpromoted_ready: Vec<(String, Option<String>)> = Vec::new();
    let mut uploads: Vec<(String, Option<String>, PathBuf, u64)> = Vec::new();
    let mut oversized: Vec<(String, u64)> = Vec::new();
    for (book_id, meta_json, cbs_hash, cbs_status, cbs_committed_seq, cbs_epoch) in pending {
        let meta: serde_json::Value = match serde_json::from_str(&meta_json) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let meta_blob_hash = meta.get("blobHash").and_then(|v| v.as_str());
        let is_ready_same_epoch = cbs_status.as_deref() == Some("ready")
            && (cbs_epoch == 0 || cbs_epoch == key_epoch)
            && match (meta_blob_hash, cbs_hash.as_deref()) {
                (None, Some(_)) => true,
                (Some(m), Some(c)) => m == c,
                _ => false,
            };
        if is_ready_same_epoch && cbs_committed_seq == 0 {
            unpromoted_ready.push((book_id, content_hash(&meta)));
            continue;
        }
        if meta.get("syncedWithoutFile").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        if blob_quota == Some(0) && cbs_status.as_deref() == Some("quota_blocked") {
            continue;
        }
        let cached = materialized_book_path_in_dir(data_dir, &book_id);
        let candidate_path = if cached.is_file() {
            Some(cached)
        } else {
            meta.get("filePath")
                .or_else(|| meta.get("storagePath"))
                .and_then(|v| v.as_str())
                .map(std::path::PathBuf::from)
                .filter(|p| p.is_file())
        };
        let Some(file_path) = candidate_path else {
            continue;
        };
        let size_bytes = std::fs::metadata(&file_path).map(|m| m.len()).unwrap_or(0);
        if size_bytes > MAX_BLOB_FILE_BYTES {
            log::info!(
                "[cloud-sync] skipping blob upload for {book_id} (size {size_bytes} exceeds 60 MiB gateway limit)"
            );
            oversized.push((book_id, size_bytes));
            continue;
        }
        uploads.push((book_id, content_hash(&meta), file_path, size_bytes));
    }

    if !oversized.is_empty() {
        let _ = store
            .with_connection_async(move |conn| {
                with_atomic_write(conn, || {
                    for (book_id, size_bytes) in &oversized {
                        mark_blob_status(
                            conn,
                            book_id,
                            "skipped_too_large",
                            *size_bytes,
                            key_epoch,
                        )?;
                    }
                    Ok(())
                })
            })
            .await;
    }

    let mut pending_commit_ids: Vec<String> = Vec::new();
    for (book_id, ch) in unpromoted_ready {
        let book_id_clone = book_id.clone();
        if let Ok(updated) = store
            .with_connection_async(move |conn| {
                record_uploaded_blob_hash(conn, &book_id_clone, ch.as_deref())
            })
            .await
        {
            if let Some(hash) = updated {
                report.uploaded_blob_hashes.insert(book_id.clone(), hash);
            }
            pending_commit_ids.push(book_id);
        }
    }

    if !uploads.is_empty() && blob_quota.is_none() {
        if let Ok(profile) = fetch_account(session).await {
            let _ = record_account(data_dir, &profile).await;
            blob_quota = profile
                .entitlement
                .as_ref()
                .and_then(|e| e.blob_quota_bytes);
        }
    }
    if blob_quota == Some(0) {
        log::debug!(
            "[cloud-sync] free tier (0 B blob quota): marking {} book blobs quota_blocked",
            uploads.len()
        );
        let blocked: Vec<(String, u64)> = uploads
            .iter()
            .map(|(id, _, _, sz)| (id.clone(), *sz))
            .collect();
        if !blocked.is_empty() {
            let _ = store
                .with_connection_async(move |conn| {
                    with_atomic_write(conn, || {
                        for (book_id, size_bytes) in &blocked {
                            mark_blob_status(
                                conn,
                                book_id,
                                "quota_blocked",
                                *size_bytes,
                                key_epoch,
                            )?;
                        }
                        Ok(())
                    })
                })
                .await;
        }
        uploads.clear();
    }

    let total = uploads.len();
    let mut network_failures = 0;
    let mut uploaded_since_flush = 0usize;
    const BLOB_METADATA_FLUSH_INTERVAL: usize = 10;
    for index in 0..uploads.len() {
        let (ref book_id, ref content_hash, ref file_path, size_bytes) = uploads[index];
        progress(CloudSyncProgress {
            phase: CloudSyncPhase::UploadingBooks,
            done: index + 1,
            total,
        });
        match upload_book_blob_with_clients(
            data_dir,
            store,
            session.api_origin,
            book_id,
            file_path,
            session.client,
            r2_client,
        )
        .await
        {
            Ok(()) => {
                network_failures = 0;
                uploaded_since_flush += 1;
                let book_id_clone = book_id.clone();
                let ch_clone = content_hash.clone();
                match store
                    .with_connection_async(move |conn| {
                        record_uploaded_blob_hash(conn, &book_id_clone, ch_clone.as_deref())
                    })
                    .await
                {
                    Ok(Some(hash)) => {
                        report.uploaded_blob_hashes.insert(book_id.clone(), hash);
                    }
                    Ok(None) => {}
                    Err(e) => {
                        log::warn!("[cloud-sync] could not record the upload of {book_id}: {e}");
                    }
                }
                pending_commit_ids.push(book_id.clone());
                if uploaded_since_flush >= BLOB_METADATA_FLUSH_INTERVAL {
                    uploaded_since_flush = 0;
                    if let Ok(PushOutcome::Done) = push_local_delta(
                        data_dir,
                        store,
                        session,
                        r2_client,
                        subkeys,
                        key_epoch,
                        last_cloud_seq,
                        report,
                        progress,
                        false,
                    )
                    .await
                    {
                        let ids = pending_commit_ids.clone();
                        let seq = *last_cloud_seq;
                        let _ = store
                            .with_connection_async(move |conn| {
                                promote_committed_blob_metadata(conn, &ids, seq)
                            })
                            .await;
                        pending_commit_ids.clear();
                    }
                }
            }
            Err(e) if e.kind() == ErrorKind::QuotaExceeded => {
                log::info!("[cloud-sync] blob storage quota reached; marking remaining uploads quota_blocked");
                let mut blocked: Vec<(String, u64)> = vec![(book_id.clone(), size_bytes)];
                for (rem_id, _, _, rem_sz) in &uploads[index + 1..] {
                    blocked.push((rem_id.clone(), *rem_sz));
                }
                let _ = store
                    .with_connection_async(move |conn| {
                        with_atomic_write(conn, || {
                            for (id, sz) in &blocked {
                                mark_blob_status(conn, id, "quota_blocked", *sz, key_epoch)?;
                            }
                            Ok(())
                        })
                    })
                    .await;
                break;
            }
            Err(e) => {
                log::warn!("[cloud-sync] blob upload failed for {book_id}: {e}");
                network_failures = if e.kind() == ErrorKind::Network {
                    network_failures + 1
                } else {
                    0
                };
                let refused = matches!(
                    e.kind(),
                    ErrorKind::Unauthorized | ErrorKind::Forbidden | ErrorKind::RateLimited
                );
                if refused || network_failures >= MAX_CONSECUTIVE_BLOB_NETWORK_FAILURES {
                    log::warn!("[cloud-sync] leaving the remaining book uploads to the next round");
                    break;
                }
            }
        }
    }
    if uploaded_since_flush > 0 || !pending_commit_ids.is_empty() {
        if let Ok(PushOutcome::Done) = push_local_delta(
            data_dir,
            store,
            session,
            r2_client,
            subkeys,
            key_epoch,
            last_cloud_seq,
            report,
            progress,
            false,
        )
        .await
        {
            let ids = pending_commit_ids;
            let seq = *last_cloud_seq;
            let _ = store
                .with_connection_async(move |conn| promote_committed_blob_metadata(conn, &ids, seq))
                .await;
        }
    }
}

async fn delete_pending_book_blobs(store: &DataStore, session: &Session<'_>) {
    let pending: Vec<(String, String, String)> = match store.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT book_id, blob_hash, blob_hmac
             FROM cloud_blob_state
             WHERE remote_status = 'delete_pending'",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
    }) {
        Ok(rows) => rows,
        Err(e) => {
            log::warn!("[cloud-sync] failed to scan deleted book blobs: {e}");
            return;
        }
    };
    for (book_id, blob_hash, blob_hmac) in pending {
        let still_shared = store
            .with_connection(|conn| {
                let other_blob: bool = conn
                    .query_row(
                        "SELECT EXISTS(
                            SELECT 1 FROM cloud_blob_state
                            WHERE book_id != ?1 AND remote_status != 'delete_pending' AND blob_hmac = ?2
                        )",
                        params![book_id, blob_hmac],
                        |row| row.get(0),
                    )
                    .unwrap_or(false);
                if other_blob {
                    return Ok(true);
                }
                let other_meta: bool = conn
                    .query_row(
                        "SELECT EXISTS(
                            SELECT 1 FROM book_metadata
                            WHERE book_id != ?1 AND json_extract(metadata_json, '$.blobHash') = ?2
                        )",
                        params![book_id, blob_hash],
                        |row| row.get(0),
                    )
                    .unwrap_or(false);
                Ok(other_meta)
            })
            .unwrap_or(true);
        if still_shared {
            let _ = store.with_connection(|conn| {
                conn.execute(
                    "DELETE FROM cloud_blob_state WHERE book_id = ?1 AND remote_status = 'delete_pending'",
                    params![book_id],
                )
            });
            continue;
        }
        let url = format!("{}/v1/sync/blobs/{blob_hmac}", session.api_origin);
        match session
            .send("blob delete", |c| {
                c.delete(&url).timeout(CLOUD_REQUEST_TIMEOUT)
            })
            .await
        {
            Ok(resp)
                if resp.status().is_success()
                    || resp.status() == reqwest::StatusCode::NOT_FOUND =>
            {
                let _ = store.with_connection(|conn| {
                    conn.execute(
                        "DELETE FROM cloud_blob_state WHERE book_id = ?1 AND remote_status = 'delete_pending'",
                        params![book_id],
                    )
                });
            }
            Ok(resp) => {
                log::warn!(
                    "[cloud-sync] failed to delete cloud blob {blob_hmac} (HTTP {})",
                    resp.status().as_u16()
                );
            }
            Err(e) => {
                log::warn!("[cloud-sync] failed to delete cloud blob {blob_hmac}: {e}");
            }
        }
    }
}

fn promote_committed_blob_metadata(
    conn: &Connection,
    book_ids: &[String],
    committed_seq: u64,
) -> rusqlite::Result<()> {
    if book_ids.is_empty() {
        return Ok(());
    }
    let seq = i64::try_from(committed_seq.max(1)).unwrap_or(i64::MAX);
    let known = load_cloud_provision_hashes_inner(conn)?;
    for book_id in book_ids {
        let entry_key = format!("book:{book_id}");
        if !known.contains_key(&entry_key) {
            continue;
        }
        conn.execute(
            "UPDATE cloud_blob_state
             SET metadata_committed_seq = ?1, updated_at = unixepoch()
             WHERE book_id = ?2
               AND remote_status = 'ready'
               AND metadata_committed_seq = 0
               AND EXISTS (
                   SELECT 1 FROM book_metadata bm
                   WHERE bm.book_id = cloud_blob_state.book_id
                     AND json_extract(bm.metadata_json, '$.blobHash') = cloud_blob_state.blob_hash
               )",
            params![seq, book_id],
        )?;
    }
    Ok(())
}

fn content_hash(meta: &serde_json::Value) -> Option<String> {
    meta.get("contentHash")
        .and_then(|v| v.as_str())
        .map(str::to_string)
}

/// Puts the hash of an uploaded book file into the book's metadata as it is
/// now: it may have been edited, or the book deleted, during the upload.
/// Returns the hash when that changed the metadata. When the book now holds
/// another file than `uploaded_content`, that one is left to the next round.
fn record_uploaded_blob_hash(
    conn: &Connection,
    book_id: &str,
    uploaded_content: Option<&str>,
) -> rusqlite::Result<Option<String>> {
    with_atomic_write(conn, || {
        let hash: Option<String> = conn
            .query_row(
                "SELECT blob_hash FROM cloud_blob_state WHERE book_id = ?1",
                params![book_id],
                |row| row.get(0),
            )
            .optional()?;
        let meta = sqlite_get_book_metadata_inner(conn, book_id)?
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .filter(serde_json::Value::is_object);
        let (Some(hash), Some(mut meta)) = (hash, meta) else {
            return Ok(None);
        };
        if let (Some(uploaded), Some(now)) = (uploaded_content, content_hash(&meta)) {
            if uploaded != now {
                conn.execute(
                    "DELETE FROM cloud_blob_state WHERE book_id = ?1",
                    params![book_id],
                )?;
                return Ok(None);
            }
        }
        if meta.get("blobHash").and_then(|v| v.as_str()) == Some(hash.as_str()) {
            return Ok(None);
        }
        meta["blobHash"] = serde_json::Value::String(hash.clone());
        sqlite_save_book_metadata_inner(conn, book_id, &meta.to_string())?;
        Ok(Some(hash))
    })
}

/// Records a non-ready blob outcome (`skipped_too_large`, `quota_blocked`) so UI
/// queries and outbound Cloud metadata deltas know why no blob exists in R2.
fn mark_blob_status(
    conn: &Connection,
    book_id: &str,
    status: &str,
    size: u64,
    key_epoch: u32,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO cloud_blob_state (
             book_id, blob_hash, blob_hmac, remote_status, size_bytes, updated_at, metadata_committed_seq, key_epoch
         )
         VALUES (?1, '', '', ?2, ?3, unixepoch(), 0, ?4)
         ON CONFLICT(book_id) DO UPDATE SET
             remote_status = excluded.remote_status,
             size_bytes = CASE
                 WHEN excluded.size_bytes > 0 THEN excluded.size_bytes
                 ELSE cloud_blob_state.size_bytes
             END,
             updated_at = unixepoch(),
             metadata_committed_seq = 0,
             key_epoch = excluded.key_epoch",
        params![
            book_id,
            status,
            i64::try_from(size).unwrap_or(0),
            key_epoch
        ],
    )?;
    Ok(())
}

/// Records that the cloud holds a book's file, so it is not uploaded again.
fn mark_blob_ready(
    conn: &Connection,
    book_id: &str,
    blob_hash: &str,
    blob_hmac: &str,
    size: u64,
    key_epoch: u32,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO cloud_blob_state (
             book_id, blob_hash, blob_hmac, remote_status, size_bytes, updated_at, metadata_committed_seq, key_epoch
         )
         VALUES (?1, ?2, ?3, 'ready', ?4, unixepoch(), 0, ?5)
         ON CONFLICT(book_id) DO UPDATE SET
             blob_hash = excluded.blob_hash,
             blob_hmac = excluded.blob_hmac,
             remote_status = 'ready',
             size_bytes = excluded.size_bytes,
             updated_at = unixepoch(),
             metadata_committed_seq = CASE
                 WHEN cloud_blob_state.blob_hash = excluded.blob_hash
                  AND cloud_blob_state.key_epoch = excluded.key_epoch
                 THEN cloud_blob_state.metadata_committed_seq
                 ELSE 0
             END,
             key_epoch = excluded.key_epoch",
        params![
            book_id,
            blob_hash,
            blob_hmac,
            i64::try_from(size).unwrap_or(0),
            key_epoch
        ],
    )?;
    Ok(())
}

/// A book file read and encrypted one chunk at a time, each chunk after its
/// length. The last chunk is only given out when the whole file still has the
/// hash it is stored under.
struct EncryptedBookFile {
    file: std::fs::File,
    blob_key: Zeroizing<[u8; 32]>,
    uid: String,
    key_epoch: u32,
    blob_hmac: String,
    sha: [u8; 32],
    hasher: Sha256,
    unread: u64,
    next_chunk: u64,
    ended: bool,
}

impl EncryptedBookFile {
    fn encrypted_len(file_len: u64) -> u64 {
        let chunks = file_len
            .div_ceil(cloud_crypto::DEFAULT_BLOB_CHUNK_BYTES as u64)
            .max(1);
        file_len + chunks * BLOB_CHUNK_OVERHEAD_BYTES
    }

    fn encrypt_next(&mut self) -> std::io::Result<Vec<u8>> {
        let len = self
            .unread
            .min(cloud_crypto::DEFAULT_BLOB_CHUNK_BYTES as u64);
        let mut chunk = vec![0; len as usize];
        self.file.read_exact(&mut chunk)?;
        self.unread -= len;
        self.hasher.update(&chunk);
        self.ended = self.unread == 0;
        if self.ended && self.hasher.finalize_reset()[..] != self.sha[..] {
            return Err(std::io::Error::other("the book file changed"));
        }
        let ct = cloud_crypto::encrypt_blob_chunk(
            &self.blob_key,
            &self.uid,
            self.key_epoch,
            &self.blob_hmac,
            self.next_chunk,
            self.ended,
            &chunk,
        )
        .map_err(std::io::Error::other)?;
        self.next_chunk += 1;
        let ct_len = u32::try_from(ct.len()).map_err(std::io::Error::other)?;
        let mut framed = Vec::with_capacity(4 + ct.len());
        framed.extend_from_slice(&ct_len.to_le_bytes());
        framed.extend_from_slice(&ct);
        Ok(framed)
    }
}

impl Iterator for EncryptedBookFile {
    type Item = std::io::Result<Vec<u8>>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.ended {
            return None;
        }
        let chunk = self.encrypt_next();
        self.ended |= chunk.is_err();
        Some(chunk)
    }
}

/// Encrypts a personal book file in `2 MiB` AEAD chunks while it uploads
/// directly to R2, so only one chunk is in memory. Returning `QuotaExceeded`
/// (also for a file over the gateway's limit) never affects metadata sync.
pub async fn upload_book_blob_in(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    book_id: &str,
    file_path: &Path,
) -> Result<(), AppError> {
    let api_client = crate::http::client().map_err(AppError::network)?;
    let r2_client = crate::http::direct_object_client().map_err(AppError::network)?;
    upload_book_blob_with_clients(
        data_dir,
        store,
        api_origin,
        book_id,
        file_path,
        &api_client,
        &r2_client,
    )
    .await
}

async fn upload_book_blob_with_clients(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    book_id: &str,
    file_path: &Path,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
) -> Result<(), AppError> {
    let session = Session::open(data_dir, api_origin, api_client).await?;
    let dek = cloud_keystore::load_dek(data_dir)?
        .ok_or_else(|| AppError::new(ErrorKind::Crypto, "Cloud Sync key is locked"))?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let key_epoch = store
        .with_connection(load_cloud_state)?
        .map(|s| s.3)
        .unwrap_or(1)
        .max(1);

    let mut file =
        std::fs::File::open(file_path).map_err(|e| AppError::io(format!("open book file: {e}")))?;
    let read_error = |e: std::io::Error| AppError::io(format!("read book file: {e}"));
    let file_len = file.metadata().map_err(read_error)?.len();
    if file_len > MAX_BLOB_FILE_BYTES {
        return Err(AppError::new(
            ErrorKind::QuotaExceeded,
            "this book is larger than Cloud Sync can store (60 MiB)",
        ));
    }
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 256 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(read_error)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    drop(buffer);
    let sha: [u8; 32] = hasher.finalize().into();
    let blob_hmac = cloud_crypto::blinded_blob_hmac(&subkeys.index_key, &sha)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let encrypted_len = EncryptedBookFile::encrypted_len(file_len);

    let prep_resp = session
        .send("blob prepare", |c| {
            c.post(format!("{api_origin}/v1/sync/blobs/prepare"))
                .timeout(CLOUD_REQUEST_TIMEOUT)
                .json(&serde_json::json!({
                    "keyEpoch": key_epoch,
                    "blobHmac": blob_hmac,
                    "sizeBytes": encrypted_len,
                }))
        })
        .await?;
    let prep_status = prep_resp.status();
    let prep_bytes = crate::http::read_response_bytes_bounded(prep_resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !prep_status.is_success() {
        return Err(map_http_error(prep_status, &prep_bytes));
    }
    let prep: BlobPrepareResponse = serde_json::from_slice(&prep_bytes)
        .map_err(|e| AppError::network(format!("invalid blob prepare response: {e}")))?;

    if !prep.already_exists {
        let target = prep
            .upload_target
            .ok_or_else(|| AppError::network("missing blob upload target"))?;
        let reservation_id = prep
            .reservation_id
            .ok_or_else(|| AppError::network("missing blob reservation id"))?;
        std::io::Seek::rewind(&mut file).map_err(read_error)?;
        let encrypted = EncryptedBookFile {
            file,
            blob_key: Zeroizing::new(subkeys.blob_key),
            uid: session.uid.clone(),
            key_epoch,
            blob_hmac: blob_hmac.clone(),
            sha,
            hasher: Sha256::new(),
            unread: file_len,
            next_chunk: 0,
            ended: false,
        };
        let pieces = encrypted.flat_map(
            |chunk| -> Box<dyn Iterator<Item = std::io::Result<Vec<u8>>> + Send> {
                match chunk {
                    Ok(chunk) => Box::new(upload_pieces(chunk)),
                    Err(e) => Box::new(std::iter::once(Err(e))),
                }
            },
        );
        upload_object(
            r2_client,
            &target.upload_url,
            encrypted_len,
            pieces,
            UPLOAD_IDLE_TIMEOUT,
            "blob upload",
        )
        .await?;

        let commit = session
            .send("blob commit", |c| {
                c.post(format!("{api_origin}/v1/sync/blobs/commit"))
                    .timeout(CLOUD_REQUEST_TIMEOUT)
                    .json(&serde_json::json!({
                        "reservationId": reservation_id,
                        "keyEpoch": key_epoch,
                        "blobHmac": blob_hmac,
                    }))
            })
            .await?;
        if !commit.status().is_success() {
            let st = commit.status();
            let b = crate::http::read_response_bytes_bounded(commit, 64 * 1024)
                .await
                .unwrap_or_default();
            return Err(map_http_error(st, &b));
        }
    }

    let blob_hash_hex = hex::encode(sha);
    store.with_connection(|conn| {
        mark_blob_ready(
            conn,
            book_id,
            &blob_hash_hex,
            &blob_hmac,
            file_len,
            key_epoch,
        )
    })
}

pub async fn download_book_blob_in(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    blob_hmac: &str,
    dest_path: &Path,
) -> Result<(), AppError> {
    let api_client = crate::http::client().map_err(AppError::network)?;
    let r2_client = crate::http::direct_object_client().map_err(AppError::network)?;
    download_book_blob_with_clients(
        data_dir,
        store,
        api_origin,
        blob_hmac,
        dest_path,
        &api_client,
        &r2_client,
    )
    .await
}

/// Decrypts a book blob into `out` as it arrives, one chunk in memory at a
/// time. Whether a chunk is the last is part of its encryption, so each is
/// opened once it is known if anything follows it.
async fn receive_book_blob(
    resp: &mut reqwest::Response,
    out: &mut impl Write,
    open_chunk: impl Fn(u64, bool, &[u8]) -> Result<Vec<u8>, AppError>,
) -> Result<(), AppError> {
    let mut buffer: Vec<u8> = Vec::new();
    let mut received = 0_u64;
    let mut chunk_index = 0_u64;
    loop {
        let bytes = within(DOWNLOAD_IDLE_TIMEOUT, "blob download", resp.chunk()).await?;
        let ended = bytes.is_none();
        if let Some(bytes) = bytes {
            received += bytes.len() as u64;
            if received > MAX_ENCRYPTED_BLOB_BYTES {
                return Err(AppError::network("the book in the cloud is too large"));
            }
            buffer.extend_from_slice(&bytes);
        }
        while let Some(header) = buffer.first_chunk::<4>() {
            let end = 4_u64 + u64::from(u32::from_le_bytes(*header));
            let have = buffer.len() as u64;
            let is_final = ended && have == end;
            if have <= end && !is_final {
                break;
            }
            let end = end as usize;
            let plain = open_chunk(chunk_index, is_final, &buffer[4..end])?;
            out.write_all(&plain)
                .map_err(|e| AppError::io(format!("write book: {e}")))?;
            buffer.drain(..end);
            chunk_index += 1;
        }
        if ended {
            break;
        }
    }
    if chunk_index == 0 || !buffer.is_empty() {
        return Err(AppError::new(
            ErrorKind::Crypto,
            "the book in the cloud is incomplete",
        ));
    }
    Ok(())
}

/// Replaces `dest_path` only once the whole blob was received and decrypted.
async fn download_book_blob_with_clients(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    blob_hmac: &str,
    dest_path: &Path,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
) -> Result<(), AppError> {
    let session = Session::open(data_dir, api_origin, api_client).await?;
    let dek = cloud_keystore::load_dek(data_dir)?
        .ok_or_else(|| AppError::new(ErrorKind::Crypto, "Cloud Sync key is locked"))?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let key_epoch = store
        .with_connection(load_cloud_state)?
        .map(|s| s.3)
        .unwrap_or(1)
        .max(1);

    let resp = session
        .send("blob download URL", |c| {
            c.get(format!("{api_origin}/v1/sync/blobs/{blob_hmac}"))
                .timeout(CLOUD_REQUEST_TIMEOUT)
        })
        .await?;
    let st = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !st.is_success() {
        return Err(map_http_error(st, &bytes));
    }
    let dl: BlobDownloadResponse = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid blob download response: {e}")))?;

    let mut r2_resp = within(
        DOWNLOAD_IDLE_TIMEOUT,
        "blob download",
        r2_client.get(&dl.download_url).send(),
    )
    .await?;
    if !r2_resp.status().is_success() {
        return Err(AppError::network(format!(
            "R2 blob GET returned HTTP {}",
            r2_resp.status().as_u16()
        )));
    }

    let write_error = |e: std::io::Error| AppError::io(format!("write book: {e}"));
    let dir = dest_path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir).map_err(write_error)?;
    // Imports clear `.part` files that a crash left in the book cache.
    let mut part = tempfile::Builder::new()
        .prefix("cloud-")
        .suffix(".part")
        .tempfile_in(dir)
        .map_err(write_error)?;
    receive_book_blob(&mut r2_resp, &mut part, |index, is_final, chunk| {
        cloud_crypto::decrypt_blob_chunk(
            &subkeys.blob_key,
            &session.uid,
            key_epoch,
            blob_hmac,
            index,
            is_final,
            chunk,
        )
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))
    })
    .await?;
    part.persist(dest_path).map_err(|e| write_error(e.error))?;
    Ok(())
}

fn app_store(app: &tauri::AppHandle) -> Result<(std::path::PathBuf, DataStore), AppError> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::io(format!("app_data_dir: {e}")))?;
    let store = DataStore::open(&dir).map_err(AppError::internal)?;
    Ok((dir, store))
}

/// With `refresh`, the key epoch is checked with the server first.
#[tauri::command]
pub async fn cloud_auth_status(
    app: tauri::AppHandle,
    refresh: Option<bool>,
) -> Result<CloudStatus, StructuredAppError> {
    let (dir, store) = app_store(&app)?;
    if refresh.unwrap_or(false) {
        return Ok(refreshed_cloud_status_in_with_app(
            &dir,
            &store,
            &resolve_api_origin(),
            Some(&app),
        )
        .await?);
    }
    Ok(cloud_status_in(&dir, &store)?)
}

#[tauri::command]
pub async fn cloud_auth_start_device_login(
    device_name: String,
    platform: String,
) -> Result<DeviceLoginStart, StructuredAppError> {
    Ok(start_device_login(&resolve_api_origin(), &device_name, &platform).await?)
}

#[tauri::command]
pub async fn cloud_auth_poll_device_login(
    app: tauri::AppHandle,
    device_code: String,
) -> Result<bool, StructuredAppError> {
    let (dir, store) = app_store(&app)?;
    let res = poll_device_login(&dir, &store, &resolve_api_origin(), &device_code).await?;
    Ok(res.is_some())
}

#[tauri::command]
pub async fn cloud_auth_logout(app: tauri::AppHandle) -> Result<(), StructuredAppError> {
    let (dir, store) = app_store(&app)?;
    cloud_sync_cancel(None).await;
    if let Ok(Some(creds)) = cloud_keystore::load_credentials(&dir) {
        if let Ok(client) = crate::http::client() {
            let api_origin = resolve_api_origin();
            let _ = client
                .post(format!("{api_origin}/v1/auth/logout"))
                .bearer_auth(&creds.access_token)
                .timeout(Duration::from_secs(5))
                .send()
                .await;
        }
    }
    let signed_out = logout_when_idle(&dir, &store).await;
    // With no round to stop, the cancel must not wait for the next one.
    take_pending_cancel("");
    Ok(signed_out?)
}

#[tauri::command]
pub async fn cloud_redeem_coupon(
    app: tauri::AppHandle,
    code: String,
) -> Result<serde_json::Value, StructuredAppError> {
    let (dir, _) = app_store(&app)?;
    Ok(redeem_coupon_in(&dir, &resolve_api_origin(), &code).await?)
}

#[tauri::command]
pub async fn cloud_key_setup(
    app: tauri::AppHandle,
    passphrase: String,
    reset_existing: Option<bool>,
) -> Result<KeySetupResult, StructuredAppError> {
    let (dir, store) = app_store(&app)?;
    let result = setup_sync_key_in(
        &dir,
        &store,
        &resolve_api_origin(),
        &passphrase,
        reset_existing.unwrap_or(false),
    )
    .await?;
    Ok(result)
}

#[tauri::command]
pub async fn cloud_key_unlock(
    app: tauri::AppHandle,
    passphrase: Option<String>,
    recovery_words: Option<String>,
) -> Result<u32, StructuredAppError> {
    let (dir, store) = app_store(&app)?;
    let key_epoch = unlock_sync_key_in(
        &dir,
        &store,
        &resolve_api_origin(),
        passphrase.as_deref(),
        recovery_words.as_deref(),
    )
    .await?;
    Ok(key_epoch)
}

#[tauri::command]
pub async fn cloud_sync_now(
    app: tauri::AppHandle,
    round_id: Option<String>,
) -> Result<CloudSyncOutcome, StructuredAppError> {
    use tauri::Emitter;

    let (dir, store) = app_store(&app)?;
    let api_client = crate::http::client().map_err(AppError::network)?;
    let r2_client = crate::http::direct_object_client().map_err(AppError::network)?;
    let progress = |update: CloudSyncProgress| {
        let _ = app.emit("cloud-sync-progress", update);
    };
    let outcome = run_cancellable_round_with_app(
        &dir,
        &store,
        &resolve_api_origin(),
        &api_client,
        &r2_client,
        &progress,
        RoundCancel {
            notify: &CLOUD_SYNC_CANCEL,
            round_id: round_id.as_deref(),
        },
        Some(&app),
    )
    .await?;
    Ok(outcome)
}

/// Stops the running `cloud_sync_now`, which then returns `cancelled: true`.
/// A round id targets that round, including one that has not reached its wait yet.
#[tauri::command]
pub async fn cloud_sync_cancel(round_id: Option<String>) {
    *CLOUD_SYNC_CANCEL_ROUND
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(round_id.unwrap_or_default());
    CLOUD_SYNC_CANCEL.notify_waiters();
}

#[tauri::command]
pub async fn cloud_upload_book_blob(
    app: tauri::AppHandle,
    book_id: String,
    file_path: String,
) -> Result<(), StructuredAppError> {
    let (dir, store) = app_store(&app)?;
    upload_book_blob_in(
        &dir,
        &store,
        &resolve_api_origin(),
        &book_id,
        Path::new(&file_path),
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn cloud_download_book_blob(
    app: tauri::AppHandle,
    blob_hmac: String,
    dest_path: String,
) -> Result<(), StructuredAppError> {
    let (dir, store) = app_store(&app)?;
    download_book_blob_in(
        &dir,
        &store,
        &resolve_api_origin(),
        &blob_hmac,
        Path::new(&dest_path),
    )
    .await?;
    Ok(())
}

/// Splits an event stream into lines, holding at most one unfinished line.
#[derive(Default)]
struct EventLines {
    unfinished: Vec<u8>,
}

impl EventLines {
    /// The lines `bytes` completes; `None` when a line has no end in sight.
    fn push(&mut self, bytes: &[u8]) -> Option<Vec<String>> {
        let mut lines = Vec::new();
        for part in bytes.split_inclusive(|b| *b == b'\n') {
            if self.unfinished.len() + part.len() > MAX_EVENT_LINE_BYTES {
                return None;
            }
            self.unfinished.extend_from_slice(part);
            if part.ends_with(b"\n") {
                lines.push(String::from_utf8_lossy(&self.unfinished).trim().to_string());
                self.unfinished.clear();
            }
        }
        Some(lines)
    }
}

/// The position an event line announces, as a number or as `{"seq":…}`.
fn event_seq(line: &str) -> Option<u64> {
    let data = line.strip_prefix("data:")?.trim();
    data.parse().ok().or_else(|| {
        serde_json::from_str::<serde_json::Value>(data)
            .ok()?
            .get("seq")?
            .as_u64()
    })
}

/// Whether an announced position is news. A key reset starts the account again
/// from 0, which is news to a device that had pulled something.
fn is_news(seq: u64, known: u64) -> bool {
    seq > known || (seq == 0 && known > 0)
}

enum EventStreamEnd {
    /// Trying again cannot help: signed out, not allowed, or no such endpoint.
    Refused,
    /// The connection failed or ended; `heard` when it had worked before.
    Lost { heard: bool },
}

/// Follows the event stream until it ends and reports each new position.
async fn follow_event_stream(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    client: &reqwest::Client,
    idle: Duration,
    on_news: &(dyn Fn(u64) + Send + Sync),
) -> EventStreamEnd {
    let refused = |e: &AppError| matches!(e.kind(), ErrorKind::Unauthorized | ErrorKind::Forbidden);
    let known_seq = || {
        store
            .with_connection(load_cloud_state)
            .ok()
            .flatten()
            .map_or(0, |s| s.4)
    };
    let session = match Session::open(data_dir, api_origin, client).await {
        Ok(session) => session,
        Err(e) if refused(&e) => return EventStreamEnd::Refused,
        Err(_) => return EventStreamEnd::Lost { heard: false },
    };
    let since = known_seq();
    // `send` refreshes a refused session once; refused again, it is over.
    let answer = tokio::time::timeout(
        idle,
        session.send("event stream", |c| {
            c.get(format!("{api_origin}/v1/sync/events?sinceSeq={since}"))
                .header("accept", "text/event-stream")
        }),
    )
    .await;
    let mut resp = match answer {
        Ok(Ok(resp)) => resp,
        Ok(Err(e)) if refused(&e) => return EventStreamEnd::Refused,
        Ok(Err(_)) | Err(_) => return EventStreamEnd::Lost { heard: false },
    };
    if matches!(resp.status().as_u16(), 401 | 403 | 404 | 405 | 501) {
        return EventStreamEnd::Refused;
    }
    if !resp.status().is_success() {
        return EventStreamEnd::Lost { heard: false };
    }
    let mut heard = false;
    let mut lines = EventLines::default();
    while let Ok(Some(bytes)) = within(idle, "event stream", resp.chunk()).await {
        heard = true;
        let Some(lines) = lines.push(&bytes) else {
            log::warn!("[cloud-sync] the event stream sent a line without end");
            break;
        };
        for seq in lines.iter().filter_map(|line| event_seq(line)) {
            if !is_news(seq, known_seq()) {
                continue;
            }
            // A running round may be what moved the position: let it record that.
            drop(CLOUD_SYNC_LOCK.lock().await);
            if is_news(seq, known_seq()) {
                on_news(seq);
            }
        }
    }
    EventStreamEnd::Lost { heard }
}

#[tauri::command]
pub async fn cloud_stop_event_stream() -> Result<(), StructuredAppError> {
    stop_event_stream_internal();
    Ok(())
}

#[tauri::command]
pub async fn cloud_start_event_stream(app: tauri::AppHandle) -> Result<(), StructuredAppError> {
    use tauri::Emitter;

    stop_event_stream_internal();
    let (dir, store) = app_store(&app)?;
    let api_origin = resolve_api_origin();
    let (tx, mut rx) = tokio::sync::watch::channel(false);
    *CLOUD_EVENT_STREAM_CANCEL
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(tx);

    tokio::spawn(async move {
        let on_news = |seq: u64| {
            let _ = app.emit("cloud-sync-seq-advanced", serde_json::json!({ "seq": seq }));
        };
        let mut backoff_ms: u64 = 1_000;
        loop {
            // Asked for each time: a network change replaces the client.
            let Ok(client) = crate::http::client() else {
                return;
            };
            let end = tokio::select! {
                _ = rx.changed() => return,
                end = follow_event_stream(
                    &dir, &store, &api_origin, &client, EVENT_STREAM_IDLE_TIMEOUT, &on_news,
                ) => end,
            };
            match end {
                EventStreamEnd::Refused => return,
                EventStreamEnd::Lost { heard: true } => backoff_ms = 1_000,
                EventStreamEnd::Lost { heard: false } => {}
            }
            let jitter = now_ms().unsigned_abs() % 500;
            tokio::select! {
                _ = rx.changed() => return,
                _ = tokio::time::sleep(Duration::from_millis(backoff_ms + jitter)) => {}
            }
            backoff_ms = (backoff_ms * 2).min(60_000);
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn cloud_book_blob_status(
    app: tauri::AppHandle,
    book_id: String,
) -> Result<Option<String>, StructuredAppError> {
    let (_, store) = app_store(&app)?;
    let status = store
        .with_connection_async(move |conn| {
            conn.query_row(
                "SELECT remote_status FROM cloud_blob_state WHERE book_id = ?1",
                params![book_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
        })
        .await?;
    Ok(status)
}

#[tauri::command]
pub async fn cloud_download_book(
    app: tauri::AppHandle,
    book_id: String,
) -> Result<String, StructuredAppError> {
    let (dir, store) = app_store(&app)?;
    let api_client = crate::http::client().map_err(AppError::network)?;
    let r2_client = crate::http::direct_object_client().map_err(AppError::network)?;
    let dest = download_book_with_clients(
        &dir,
        &store,
        &resolve_api_origin(),
        &book_id,
        &api_client,
        &r2_client,
    )
    .await?;
    Ok(dest.to_string_lossy().to_string())
}

/// Downloads a book's file from the cloud into `book-cache/{id}.book` and
/// registers it in SQLite, also as a file the cloud has. The book's
/// `blobHash` tells which blob it is. Returns the local path.
async fn download_book_with_clients(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    book_id: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
) -> Result<PathBuf, AppError> {
    let dek = cloud_keystore::load_dek(data_dir)?
        .ok_or_else(|| AppError::new(ErrorKind::Crypto, "Cloud Sync key is locked"))?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;

    let (blob, key_epoch): (Option<(String, String)>, u32) = store.with_connection(|conn| {
        let epoch = load_cloud_state(conn)?.map(|s| s.3).unwrap_or(1).max(1);
        let from_metadata = sqlite_get_book_metadata_inner(conn, book_id)?
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
            .and_then(|meta| {
                let hash = meta.get("blobHash")?.as_str()?.trim();
                let sha: [u8; 32] = hex::decode(hash).ok()?.try_into().ok()?;
                let hmac = cloud_crypto::blinded_blob_hmac(&subkeys.index_key, &sha).ok()?;
                Some((hex::encode(sha), hmac))
            });
        if from_metadata.is_some() {
            return Ok((from_metadata, epoch));
        }
        let from_state = conn
            .query_row(
                "SELECT blob_hash, blob_hmac FROM cloud_blob_state WHERE book_id = ?1 AND remote_status = 'ready'",
                params![book_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        Ok((from_state, epoch))
    })?;
    let (blob_hash, blob_hmac): (String, String) = blob.ok_or_else(|| {
        AppError::new(
            ErrorKind::NotFound,
            format!("no cloud blob hash recorded for book {book_id}"),
        )
    })?;

    let dest = materialized_book_path_in_dir(data_dir, book_id);
    download_book_blob_with_clients(
        data_dir, store, api_origin, &blob_hmac, &dest, api_client, r2_client,
    )
    .await?;
    let size = std::fs::metadata(&dest).map_or(0, |m| m.len());
    store.with_connection(|conn| {
        sqlite_register_materialized_book_inner(conn, book_id)?;
        mark_blob_ready(conn, book_id, &blob_hash, &blob_hmac, size, key_epoch)
    })?;
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::sqlite_set_kv_inner;
    use std::sync::Mutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    type RequestHook = Box<dyn FnOnce(&mut MockServerState) + Send>;

    #[derive(Default)]
    struct MockServerState {
        key_envelope: Option<SyncKeyEnvelope>,
        deltas: Vec<(u64, String, Vec<u8>)>,
        objects: HashMap<String, Vec<u8>>,
        blobs: HashMap<String, Vec<u8>>,
        deleted_markers: Vec<DeletedMarkerWire>,
        r2_store: HashMap<String, Vec<u8>>,
        blob_quota_bytes: u64,
        /// Requests the server accepts and never answers.
        hang_path: Option<&'static str>,
        /// Requests the server answers with HTTP 500.
        fail_path: Option<&'static str>,
        failed_requests: usize,
        /// Every request, as "METHOD path".
        requests: Vec<String>,
        /// Requests that take a moment, and the most of them open at once.
        slow_path: Option<&'static str>,
        slow_open: usize,
        slow_peak: usize,
        /// Access tokens answered with HTTP 401.
        rejected_tokens: Vec<String>,
        /// Runs once, when a request for the path arrives.
        on_request: Option<(&'static str, RequestHook)>,
        /// The status the device login poll answers with instead of tokens.
        login_status: Option<u16>,
        entitlement: Option<serde_json::Value>,
        /// Latest delta seq ever committed, even after compaction pruned older ones.
        last_seq: u64,
        /// Seq through which deltas were compacted into a checkpoint.
        active_checkpoint_seq: u64,
    }

    impl MockServerState {
        fn key_epoch(&self) -> Option<u32> {
            self.key_envelope.as_ref().map(|env| env.key_epoch)
        }
    }

    fn matches_path(pattern: Option<&'static str>, path: &str) -> bool {
        pattern.is_some_and(|p| path.starts_with(p))
    }

    async fn read_http_request(
        stream: &mut tokio::net::TcpStream,
    ) -> Option<(String, String, String, String, Vec<u8>)> {
        let mut buf = Vec::new();
        let mut tmp = [0_u8; 4096];
        let header_end;
        loop {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                header_end = pos + 4;
                break;
            }
        }
        let header_str = String::from_utf8_lossy(&buf[..header_end]);
        let mut lines = header_str.split("\r\n");
        let first = lines.next()?;
        let mut parts = first.split_whitespace();
        let method = parts.next()?.to_string();
        let path = parts.next()?.to_string();
        let mut content_length = 0usize;
        // Test tokens name their device: "tok_dev_b", "tok_b" and the
        // refreshed "tok_dev_b~2" are "dev_b".
        let mut device_id = "dev_a".to_string();
        let mut token = String::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-length") {
                    content_length = v.trim().parse().unwrap_or(0);
                } else if k.trim().eq_ignore_ascii_case("authorization") {
                    token = v.trim().trim_start_matches("Bearer ").to_string();
                    if let Some(name) = token.strip_prefix("tok_") {
                        let name = name.split('~').next().unwrap_or_default();
                        device_id = format!("dev_{}", name.trim_start_matches("dev_"));
                    }
                }
            }
        }
        while buf.len() - header_end < content_length {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        let body = buf[header_end..header_end + content_length].to_vec();
        Some((method, path, device_id, token, body))
    }

    async fn write_http_response(
        stream: &mut tokio::net::TcpStream,
        status: u16,
        content_type: &str,
        body: &[u8],
    ) {
        let reason = match status {
            200 => "OK",
            204 => "No Content",
            404 => "Not Found",
            413 => "Payload Too Large",
            _ => "Error",
        };
        let head = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(head.as_bytes()).await;
        let _ = stream.write_all(body).await;
    }

    async fn spawn_mock_cloud_server(
        state: Arc<Mutex<MockServerState>>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let origin_clone = origin.clone();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let state = Arc::clone(&state);
                let origin = origin_clone.clone();
                tokio::spawn(async move {
                    let Some((method, path, device_id, token, body)) =
                        read_http_request(&mut stream).await
                    else {
                        return;
                    };
                    let rejected = {
                        let mut guard = state.lock().unwrap();
                        guard.requests.push(format!("{method} {path}"));
                        if guard
                            .on_request
                            .as_ref()
                            .is_some_and(|(p, _)| path.starts_with(p))
                        {
                            let (_, run) = guard.on_request.take().unwrap();
                            run(&mut guard);
                        }
                        guard.rejected_tokens.contains(&token)
                    };
                    if rejected {
                        let body = br#"{"code":"unauthorized","title":"Expired"}"#;
                        write_http_response(&mut stream, 401, "application/problem+json", body)
                            .await;
                        return;
                    }
                    if matches_path(state.lock().unwrap().slow_path, &path) {
                        {
                            let mut guard = state.lock().unwrap();
                            guard.slow_open += 1;
                            guard.slow_peak = guard.slow_peak.max(guard.slow_open);
                        }
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        state.lock().unwrap().slow_open -= 1;
                    }
                    let hang = matches_path(state.lock().unwrap().hang_path, &path);
                    if hang {
                        std::future::pending::<()>().await;
                    }
                    let fail = matches_path(state.lock().unwrap().fail_path, &path);
                    if fail {
                        state.lock().unwrap().failed_requests += 1;
                        write_http_response(&mut stream, 500, "text/plain", b"").await;
                        return;
                    }
                    let (status, ct, resp_body) = match (method.as_str(), path.as_str()) {
                        ("GET", "/v1/me") => {
                            let resp = serde_json::json!({
                                "uid": "u_e2ee",
                                "email": null,
                                "keyEpoch": state.lock().unwrap().key_epoch(),
                                "entitlement": state.lock().unwrap().entitlement,
                            });
                            (200, "application/json", serde_json::to_vec(&resp).unwrap())
                        }
                        ("POST", "/v1/auth/token/refresh") => {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let device = v["refreshToken"]
                                .as_str()
                                .unwrap()
                                .trim_start_matches("ref_")
                                .to_string();
                            let resp = serde_json::json!({
                                "accessToken": format!("tok_{device}~2"),
                                "refreshToken": format!("ref_{device}"),
                                "uid": "u_e2ee",
                                "deviceId": device,
                                "expiresIn": 3600,
                            });
                            (200, "application/json", serde_json::to_vec(&resp).unwrap())
                        }
                        ("POST", "/v1/auth/device/token")
                            if state.lock().unwrap().login_status.is_some() =>
                        {
                            let status = state.lock().unwrap().login_status.unwrap();
                            (
                                status,
                                "application/problem+json",
                                br#"{"code":"slow_down","title":"Slow down"}"#.to_vec(),
                            )
                        }
                        ("POST", "/v1/auth/device/token") => {
                            let resp = serde_json::json!({
                                "accessToken": "tok_new",
                                "refreshToken": "ref_new",
                                "uid": "u_e2ee",
                                "deviceId": "dev_new",
                                "expiresIn": 3600,
                            });
                            (200, "application/json", serde_json::to_vec(&resp).unwrap())
                        }
                        ("POST", "/v1/sync/key/reset") => {
                            let env: SyncKeyEnvelope = serde_json::from_slice(&body).unwrap();
                            let mut guard = state.lock().unwrap();
                            if env.key_epoch == guard.key_epoch().unwrap_or(0) + 1 {
                                guard.key_envelope = Some(env.clone());
                                guard.deltas.clear();
                                guard.objects.clear();
                                guard.deleted_markers.clear();
                                guard.last_seq = 0;
                                guard.active_checkpoint_seq = 0;
                                (200, "application/json", serde_json::to_vec(&env).unwrap())
                            } else {
                                (
                                    409,
                                    "application/problem+json",
                                    br#"{"code":"key_epoch_mismatch","title":"stale epoch"}"#
                                        .to_vec(),
                                )
                            }
                        }
                        ("POST", "/v1/sync/key/init") => {
                            let env: SyncKeyEnvelope = serde_json::from_slice(&body).unwrap();
                            let mut guard = state.lock().unwrap();
                            if guard.key_envelope.is_some() {
                                (
                                    409,
                                    "application/problem+json",
                                    br#"{"code":"key_epoch_mismatch","title":"sync key already initialized; use key/reset to rotate epoch"}"#
                                        .to_vec(),
                                )
                            } else {
                                guard.key_envelope = Some(env.clone());
                                (200, "application/json", serde_json::to_vec(&env).unwrap())
                            }
                        }
                        ("GET", "/v1/sync/key") => {
                            let guard = state.lock().unwrap();
                            if let Some(env) = &guard.key_envelope {
                                (200, "application/json", serde_json::to_vec(env).unwrap())
                            } else {
                                (
                                    404,
                                    "application/problem+json",
                                    br#"{"code":"not_found","title":"none"}"#.to_vec(),
                                )
                            }
                        }
                        ("POST", "/v1/sync/push/prepare")
                            if serde_json::from_slice::<serde_json::Value>(&body).unwrap()
                                ["objects"]
                                .as_array()
                                .is_some_and(|objects| {
                                    let bytes: u64 =
                                        objects.iter().filter_map(|o| o["sizeBytes"].as_u64()).sum();
                                    objects.len() > 1_000 || bytes > 64 * 1024 * 1024
                                }) =>
                        {
                            (
                                400,
                                "application/problem+json",
                                br#"{"code":"invalid","title":"too many objects in a single push"}"#
                                    .to_vec(),
                            )
                        }
                        ("POST", "/v1/sync/push/prepare") => {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let delta_key =
                                format!("delta_{}", state.lock().unwrap().last_seq + 1);
                            let mut obj_targets = Vec::new();
                            if let Some(objs) = v.get("objects").and_then(|o| o.as_array()) {
                                for obj in objs {
                                    let hmac = obj["objHmac"].as_str().unwrap();
                                    let sz = obj["sizeBytes"].as_u64().unwrap();
                                    let key = format!("obj_{hmac}");
                                    obj_targets.push(serde_json::json!({
                                        "key": key,
                                        "uploadUrl": format!("{origin}/r2/{key}"),
                                        "contentLength": sz,
                                        "expiresAtMs": 9_999_999_999_999_i64,
                                    }));
                                }
                            }
                            let resp = serde_json::json!({
                                "reservationId": delta_key,
                                "deltaTarget": {
                                    "key": format!("delta/{delta_key}"),
                                    "uploadUrl": format!("{origin}/r2/{delta_key}"),
                                    "contentLength": v["deltaSizeBytes"],
                                    "expiresAtMs": 9_999_999_999_999_i64,
                                },
                                "objectTargets": obj_targets,
                            });
                            (200, "application/json", serde_json::to_vec(&resp).unwrap())
                        }
                        ("PUT", p) if p.starts_with("/r2/") => {
                            let key = p.trim_start_matches("/r2/").to_string();
                            let mut guard = state.lock().unwrap();
                            if let Some(hmac) = key.strip_prefix("obj_") {
                                guard.objects.insert(hmac.to_string(), body.clone());
                            } else if let Some(hmac) = key.strip_prefix("blob_") {
                                guard.blobs.insert(hmac.to_string(), body.clone());
                            }
                            guard.r2_store.insert(key, body);
                            (200, "text/plain", Vec::new())
                        }
                        ("GET", p) if p.starts_with("/r2/") => {
                            let key = p.trim_start_matches("/r2/");
                            let guard = state.lock().unwrap();
                            if let Some(data) = guard.r2_store.get(key) {
                                (200, "application/octet-stream", data.clone())
                            } else {
                                (404, "text/plain", Vec::new())
                            }
                        }
                        ("POST", "/v1/sync/push/commit") => {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let res_id = v["reservationId"].as_str().unwrap().to_string();
                            let markers: Vec<DeletedMarkerWire> =
                                serde_json::from_value(v["deletedMarkers"].clone())
                                    .unwrap_or_default();
                            let mut guard = state.lock().unwrap();
                            let ct = guard.r2_store.get(&res_id).cloned().unwrap_or_default();
                            guard.last_seq += 1;
                            let next_seq = guard.last_seq;
                            guard.deltas.push((next_seq, device_id, ct));
                            guard.deleted_markers.extend(markers);
                            let resp = serde_json::json!({
                                "seq": next_seq,
                                "keyEpoch": guard.key_epoch().unwrap_or(1),
                                "serverTimeMs": 1_700_000_000_000_i64,
                            });
                            (200, "application/json", serde_json::to_vec(&resp).unwrap())
                        }
                        ("POST", "/v1/sync/checkpoint/prepare") => {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let up_to = v["upToSeq"].as_u64().unwrap();
                            let size = v["sizeBytes"].as_u64().unwrap();
                            let guard = state.lock().unwrap();
                            let res_id = format!("cp_{up_to}_{}", guard.requests.len());
                            let resp = serde_json::json!({
                                "reservationId": res_id,
                                "target": {
                                    "key": format!("checkpoints/{up_to:012}_{res_id}.enc"),
                                    "uploadUrl": format!("{origin}/r2/{res_id}"),
                                    "contentLength": size,
                                    "expiresAtMs": 9_999_999_999_999_i64,
                                },
                            });
                            (200, "application/json", serde_json::to_vec(&resp).unwrap())
                        }
                        ("POST", "/v1/sync/checkpoint/commit") => {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let res_id = v["reservationId"].as_str().unwrap().to_string();
                            let up_to = v["upToSeq"].as_u64().unwrap();
                            let mut guard = state.lock().unwrap();
                            let ct = guard.r2_store.get(&res_id).cloned().unwrap_or_default();
                            let key = format!("checkpoints/{up_to:012}.enc");
                            guard.r2_store.insert(key, ct);
                            guard.active_checkpoint_seq = guard.active_checkpoint_seq.max(up_to);
                            guard.deltas.retain(|(seq, _, _)| *seq > up_to);
                            (204, "text/plain", Vec::new())
                        }
                        ("GET", p) if p.starts_with("/v1/sync/pull") => {
                            let since: u64 = p
                                .split("since=")
                                .nth(1)
                                .and_then(|s| s.split('&').next())
                                .and_then(|s| s.parse().ok())
                                .unwrap_or(0);
                            let guard = state.lock().unwrap();
                            let latest_seq = guard.last_seq;
                            let active_checkpoint_seq = guard.active_checkpoint_seq;
                            let effective_since = since.max(active_checkpoint_seq);
                            let checkpoint_download_url = if since < active_checkpoint_seq {
                                Some(format!(
                                    "{origin}/r2/checkpoints/{active_checkpoint_seq:012}.enc"
                                ))
                            } else {
                                None
                            };
                            let deltas: Vec<_> = guard
                                .deltas
                                .iter()
                                .filter(|(seq, _, _)| *seq > effective_since)
                                .map(|(seq, dev, bytes)| {
                                    serde_json::json!({
                                        "seq": seq,
                                        "deviceId": dev,
                                        "sizeBytes": bytes.len(),
                                        "downloadUrl": format!("{origin}/r2/delta_{seq}"),
                                    })
                                })
                                .collect();
                            let resp = serde_json::json!({
                                "keyEpoch": guard.key_epoch().unwrap_or(1),
                                "latestSeq": latest_seq,
                                "activeCheckpointSeq": active_checkpoint_seq,
                                "checkpointDownloadUrl": checkpoint_download_url,
                                "deltas": deltas,
                                "deletedMarkers": guard.deleted_markers,
                                "serverTimeMs": 1_700_000_000_000_i64,
                            });
                            (200, "application/json", serde_json::to_vec(&resp).unwrap())
                        }
                        ("GET", p) if p.starts_with("/v1/sync/objects/") => {
                            let hmac = p.trim_start_matches("/v1/sync/objects/");
                            let guard = state.lock().unwrap();
                            if let Some(bytes) = guard.objects.get(hmac) {
                                let resp = serde_json::json!({
                                    "objHmac": hmac,
                                    "sizeBytes": bytes.len(),
                                    "downloadUrl": format!("{origin}/r2/obj_{hmac}"),
                                    "expiresAtMs": 9_999_999_999_999_i64,
                                });
                                (200, "application/json", serde_json::to_vec(&resp).unwrap())
                            } else {
                                (
                                    404,
                                    "application/problem+json",
                                    br#"{"code":"not_found","title":"missing"}"#.to_vec(),
                                )
                            }
                        }
                        ("POST", "/v1/sync/blobs/prepare") => {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let hmac = v["blobHmac"].as_str().unwrap();
                            let sz = v["sizeBytes"].as_u64().unwrap();
                            let quota = state.lock().unwrap().blob_quota_bytes;
                            if sz > quota {
                                (
                                    413,
                                    "application/problem+json",
                                    br#"{"code":"quota_exceeded","title":"Blob quota full"}"#
                                        .to_vec(),
                                )
                            } else {
                                let resp = serde_json::json!({
                                    "alreadyExists": false,
                                    "reservationId": format!("blobres_{hmac}"),
                                    "uploadTarget": {
                                        "key": format!("blob_{hmac}"),
                                        "uploadUrl": format!("{origin}/r2/blob_{hmac}"),
                                        "contentLength": sz,
                                        "expiresAtMs": 9_999_999_999_999_i64,
                                    }
                                });
                                (200, "application/json", serde_json::to_vec(&resp).unwrap())
                            }
                        }
                        ("POST", "/v1/sync/blobs/commit") => (204, "text/plain", Vec::new()),
                        ("GET", p) if p.starts_with("/v1/sync/blobs/") => {
                            let hmac = p.trim_start_matches("/v1/sync/blobs/");
                            let guard = state.lock().unwrap();
                            if let Some(bytes) = guard.blobs.get(hmac) {
                                let resp = serde_json::json!({
                                    "blobHmac": hmac,
                                    "sizeBytes": bytes.len(),
                                    "downloadUrl": format!("{origin}/r2/blob_{hmac}"),
                                    "expiresAtMs": 9_999_999_999_999_i64,
                                });
                                (200, "application/json", serde_json::to_vec(&resp).unwrap())
                            } else {
                                (
                                    404,
                                    "application/problem+json",
                                    br#"{"code":"not_found","title":"missing"}"#.to_vec(),
                                )
                            }
                        }
                        ("DELETE", p) if p.starts_with("/v1/sync/blobs/") => {
                            let hmac = p.trim_start_matches("/v1/sync/blobs/");
                            let mut guard = state.lock().unwrap();
                            if guard.blobs.remove(hmac).is_some() {
                                (204, "text/plain", Vec::new())
                            } else {
                                (
                                    404,
                                    "application/problem+json",
                                    br#"{"code":"not_found","title":"missing"}"#.to_vec(),
                                )
                            }
                        }
                        _ => (
                            404,
                            "application/problem+json",
                            br#"{"code":"not_found","title":"unknown route"}"#.to_vec(),
                        ),
                    };
                    write_http_response(&mut stream, status, ct, &resp_body).await;
                });
            }
        });
        (origin, handle)
    }

    /// A signed-in device of the account `u_e2ee` with an empty library.
    struct TestDevice {
        dir: tempfile::TempDir,
        store: DataStore,
    }

    impl TestDevice {
        fn signed_in(device_id: &str) -> Self {
            let dir = tempfile::tempdir().unwrap();
            crate::database::run_startup_migrations_in(dir.path()).unwrap();
            let store = DataStore::open(dir.path()).unwrap();
            let creds = CloudCredentials {
                uid: "u_e2ee".to_string(),
                device_id: device_id.to_string(),
                access_token: format!("tok_{device_id}"),
                refresh_token: format!("ref_{device_id}"),
                expires_at_ms: now_ms() + 3_600_000,
            };
            cloud_keystore::save_credentials(dir.path(), &creds).unwrap();
            Self { dir, store }
        }

        fn path(&self) -> &Path {
            self.dir.path()
        }

        fn record_state(&self, key_epoch: u32, seq: u64) {
            self.store
                .with_connection(|conn| {
                    store_cloud_state(conn, "u_e2ee", None, "http://x", key_epoch, seq, None)
                })
                .unwrap();
        }

        /// The recorded key epoch and delta position.
        fn state(&self) -> (u32, u64) {
            self.store
                .with_connection(load_cloud_state)
                .unwrap()
                .map_or((0, 0), |s| (s.3, s.4))
        }

        fn add_book(&self, id: &str, with_file: bool) {
            if with_file {
                let path = materialized_book_path_in_dir(self.path(), id);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, format!("PK {id}")).unwrap();
            }
            let meta = format!(
                r#"{{"id":"{id}","title":"Title {id}","author":"A","format":"epub","addedAt":1000,"tags":[]}}"#
            );
            self.store
                .with_connection(|conn| sqlite_save_book_metadata_inner(conn, id, &meta))
                .unwrap();
        }

        fn has_book(&self, id: &str) -> bool {
            self.store
                .with_connection(|conn| sqlite_get_book_metadata_inner(conn, id))
                .unwrap()
                .is_some()
        }

        async fn setup_key(
            &self,
            origin: &str,
            passphrase: &str,
            reset: bool,
        ) -> Result<KeySetupResult, AppError> {
            setup_sync_key_with_client(
                self.path(),
                &self.store,
                origin,
                passphrase,
                reset,
                &test_client(),
            )
            .await
        }

        async fn unlock(&self, origin: &str, passphrase: &str) -> Result<u32, AppError> {
            unlock_sync_key_with_client(
                self.path(),
                &self.store,
                origin,
                Some(passphrase),
                None,
                &test_client(),
            )
            .await
        }

        async fn sync(&self, origin: &str) -> Result<CloudSyncReport, AppError> {
            let client = test_client();
            run_cloud_sync_round_with_clients(self.path(), &self.store, origin, &client, &client)
                .await
        }

        fn status(&self) -> CloudStatus {
            cloud_status_in(self.path(), &self.store).unwrap()
        }

        fn apply_epoch(&self, server_epoch: u32) {
            apply_server_key_epoch(self.path(), &self.store, "http://x", "u_e2ee", server_epoch)
                .unwrap();
        }
    }

    fn test_client() -> reqwest::Client {
        reqwest::Client::builder()
            .tls_backend_preconfigured(crate::http::tls_config().unwrap())
            .build()
            .unwrap()
    }

    async fn mock_server(
        state: MockServerState,
    ) -> (
        Arc<Mutex<MockServerState>>,
        String,
        tokio::task::JoinHandle<()>,
    ) {
        let state = Arc::new(Mutex::new(state));
        let (origin, task) = spawn_mock_cloud_server(Arc::clone(&state)).await;
        (state, origin, task)
    }

    #[tokio::test]
    async fn status_takes_the_key_epoch_from_the_server() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let first = TestDevice::signed_in("dev_a");
        first
            .setup_key(&origin, "first passphrase", false)
            .await
            .unwrap();

        let second = TestDevice::signed_in("dev_b");
        assert_eq!(second.status().key_epoch, 0);
        let client = test_client();
        let session = Session::open(second.path(), &origin, &client)
            .await
            .unwrap();
        let epoch = fetch_server_key_epoch(&session).await.unwrap();
        second.apply_epoch(epoch);
        let status = second.status();
        assert_eq!((status.key_epoch, status.key_unlocked), (1, false));
        server.abort();
    }

    #[tokio::test]
    async fn an_account_without_a_sync_key_has_epoch_zero() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let device = TestDevice::signed_in("dev_a");
        let client = test_client();
        let session = Session::open(device.path(), &origin, &client)
            .await
            .unwrap();
        let epoch = fetch_server_key_epoch(&session).await;
        assert_eq!(epoch.unwrap(), 0);
        server.abort();
    }

    #[test]
    fn a_held_key_is_dropped_only_when_the_server_moved_past_it() {
        for (local, server, kept, recorded) in [
            (2, 2, true, 2),
            (2, 1, true, 2),
            (2, 0, true, 2),
            (0, 3, true, 0),
            (2, 3, false, 3),
        ] {
            let device = TestDevice::signed_in("dev_a");
            device.record_state(local, 7);
            cloud_keystore::save_dek(device.path(), &[7; 32]).unwrap();
            device.apply_epoch(server);
            let status = device.status();
            assert_eq!(
                (status.key_unlocked, status.key_epoch),
                (kept, recorded),
                "local {local}, server {server}"
            );
        }
    }

    #[test]
    fn a_locked_device_does_not_lower_its_recorded_epoch() {
        let device = TestDevice::signed_in("dev_a");
        device.record_state(2, 7);
        device.apply_epoch(1);
        let status = device.status();
        assert_eq!((status.key_epoch, status.key_unlocked), (2, false));
        assert_eq!(device.state(), (2, 7));
    }

    #[tokio::test]
    async fn signing_in_again_keeps_the_key_epoch_and_position() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let device = TestDevice::signed_in("dev_a");
        device.record_state(3, 42);
        poll_device_login_with_client(
            device.path(),
            &device.store,
            &origin,
            "code",
            &test_client(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(device.state(), (3, 42));
        server.abort();
    }

    #[tokio::test]
    async fn setting_up_an_account_that_has_a_key_offers_to_unlock_it() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let first = TestDevice::signed_in("dev_a");
        first
            .setup_key(&origin, "first passphrase", false)
            .await
            .unwrap();

        let second = TestDevice::signed_in("dev_b");
        let error = second
            .setup_key(&origin, "other passphrase", false)
            .await
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Conflict);
        assert!(!error.message().contains("HTTP"), "{error}");
        let status = second.status();
        assert_eq!((status.key_epoch, status.key_unlocked), (1, false));
        assert_eq!(second.unlock(&origin, "first passphrase").await.unwrap(), 1);
        server.abort();
    }

    #[tokio::test]
    async fn after_a_reset_every_device_holds_every_book_again() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let a = TestDevice::signed_in("dev_a");
        let b = TestDevice::signed_in("dev_b");
        a.add_book("from_a", false);
        b.add_book("from_b", false);
        a.setup_key(&origin, "old passphrase", false).await.unwrap();
        a.sync(&origin).await.unwrap();
        b.unlock(&origin, "old passphrase").await.unwrap();
        b.sync(&origin).await.unwrap();

        // A never pulled B's book. It resets with an epoch it recorded long ago.
        a.record_state(0, 0);
        let reset = a.setup_key(&origin, "new passphrase", true).await.unwrap();
        assert_eq!(reset.key_epoch, 2);
        a.sync(&origin).await.unwrap();

        let refused = b.sync(&origin).await.unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::Conflict);
        assert_eq!((b.status().key_epoch, b.status().key_unlocked), (2, false));
        b.unlock(&origin, "new passphrase").await.unwrap();
        b.sync(&origin).await.unwrap();
        a.sync(&origin).await.unwrap();
        for id in ["from_a", "from_b"] {
            assert!(a.has_book(id) && b.has_book(id), "{id}");
        }
        server.abort();
    }

    #[tokio::test]
    async fn a_key_without_a_recorded_epoch_is_used_only_while_it_is_current() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let a = TestDevice::signed_in("dev_a");
        let b = TestDevice::signed_in("dev_b");
        a.setup_key(&origin, "old passphrase", false).await.unwrap();
        b.unlock(&origin, "old passphrase").await.unwrap();

        // What signing in again left behind before 1.6.5.
        b.record_state(0, 0);
        b.sync(&origin).await.unwrap();
        assert_eq!((b.status().key_epoch, b.status().key_unlocked), (1, true));

        b.record_state(0, 0);
        a.setup_key(&origin, "new passphrase", true).await.unwrap();
        let refused = b.sync(&origin).await.unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::Conflict);
        assert_eq!((b.status().key_epoch, b.status().key_unlocked), (2, false));
        server.abort();
    }

    async fn synced_pair(origin: &str) -> TestDevice {
        let a = TestDevice::signed_in("dev_a");
        a.add_book("from_a", false);
        a.setup_key(origin, "the passphrase", false).await.unwrap();
        a.sync(origin).await.unwrap();
        let b = TestDevice::signed_in("dev_b");
        b.unlock(origin, "the passphrase").await.unwrap();
        b.add_book("from_b", false);
        b
    }

    #[tokio::test]
    async fn cancelling_a_stalled_round_returns_what_it_pulled() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let b = synced_pair(&origin).await;
        state.lock().unwrap().hang_path = Some("/v1/sync/push/prepare");

        let cancel = tokio::sync::Notify::new();
        let client = test_client();
        let phases = Mutex::new(Vec::new());
        // The push is the stalled request: cancel as soon as it starts.
        let progress = |update: CloudSyncProgress| {
            phases.lock().unwrap().push(update.phase);
            if update.phase == CloudSyncPhase::Pushing {
                cancel.notify_waiters();
            }
        };
        let outcome = tokio::time::timeout(
            Duration::from_secs(10),
            run_cancellable_round(
                b.path(),
                &b.store,
                &origin,
                &client,
                &client,
                &progress,
                RoundCancel {
                    notify: &cancel,
                    round_id: None,
                },
            ),
        )
        .await
        .expect("a cancelled round ends at once")
        .unwrap();
        assert!(outcome.cancelled);
        assert!(outcome.failure.is_none());
        assert!(outcome.report.pulled_entries.contains_key("book:from_a"));
        assert_eq!(
            *phases.lock().unwrap(),
            [
                CloudSyncPhase::Connecting,
                CloudSyncPhase::Pulling,
                CloudSyncPhase::Pushing
            ]
        );

        // The cancel is not remembered, and nothing it left behind blocks the next round.
        state.lock().unwrap().hang_path = None;
        let next = b.sync(&origin).await.unwrap();
        assert!(next.pushed_seq.is_some());
        server.abort();
    }

    #[tokio::test]
    async fn a_cancel_before_the_round_starts_targets_only_that_round() {
        let (_state, origin, server) = mock_server(MockServerState::default()).await;
        let b = synced_pair(&origin).await;
        let client = test_client();
        let idle_cancel = tokio::sync::Notify::new();

        // The UI can cancel a round before the native command reaches its
        // wait; the round must still stop at once, without touching a later one.
        cloud_sync_cancel(Some("round-started-late".to_string())).await;
        let outcome = tokio::time::timeout(
            Duration::from_secs(5),
            run_cancellable_round(
                b.path(),
                &b.store,
                &origin,
                &client,
                &client,
                &|_| {},
                RoundCancel {
                    notify: &idle_cancel,
                    round_id: Some("round-started-late"),
                },
            ),
        )
        .await
        .expect("an early cancel ends the round at once")
        .unwrap();
        assert!(outcome.cancelled);
        assert!(outcome.failure.is_none());
        assert!(outcome.report.pulled_entries.is_empty());

        // A cancel aimed at another round does not cancel this one.
        cloud_sync_cancel(Some("another-round".to_string())).await;
        let next = run_cancellable_round(
            b.path(),
            &b.store,
            &origin,
            &client,
            &client,
            &|_| {},
            RoundCancel {
                notify: &idle_cancel,
                round_id: Some("this-round"),
            },
        )
        .await
        .unwrap();
        assert!(!next.cancelled);
        assert!(next.report.pushed_seq.is_some());
        server.abort();
    }

    #[tokio::test]
    async fn a_failed_push_still_returns_what_was_pulled() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let b = synced_pair(&origin).await;
        state.lock().unwrap().fail_path = Some("/v1/sync/push/prepare");
        let client = test_client();
        let cancel = tokio::sync::Notify::new();
        let round = || {
            run_cancellable_round(
                b.path(),
                &b.store,
                &origin,
                &client,
                &client,
                &|_| {},
                RoundCancel {
                    notify: &cancel,
                    round_id: None,
                },
            )
        };
        let outcome = round().await.unwrap();
        assert!(outcome.report.pulled_entries.contains_key("book:from_a"));
        let json = serde_json::to_value(&outcome).unwrap();
        assert_eq!(json["failure"]["kind"], "network");
        assert_eq!(json["mergedEntries"], outcome.report.merged_entries);

        // Nothing left to pull: the same failure is a plain error.
        assert_eq!(round().await.unwrap_err().kind(), ErrorKind::Network);
        server.abort();
    }

    #[tokio::test]
    async fn an_unreachable_store_does_not_hold_the_round_up_for_every_book() {
        let (state, origin, server) = mock_server(MockServerState {
            blob_quota_bytes: 1024 * 1024,
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        device
            .setup_key(&origin, "the passphrase", false)
            .await
            .unwrap();
        for i in 0..6 {
            device.add_book(&format!("b{i}"), true);
        }
        state.lock().unwrap().fail_path = Some("/r2/blob_");
        let report = device.sync(&origin).await.unwrap();
        assert!(report.pushed_seq.is_some(), "metadata still syncs");
        assert_eq!(
            state.lock().unwrap().failed_requests,
            MAX_CONSECUTIVE_BLOB_NETWORK_FAILURES
        );

        // The rest are uploaded once the store answers again.
        state.lock().unwrap().fail_path = None;
        device.sync(&origin).await.unwrap();
        assert_eq!(state.lock().unwrap().blobs.len(), 6);
        server.abort();
    }

    #[test]
    fn compress_and_decompress_zstd_round_trip() {
        let input = b"{\"hello\":\"world\"}".repeat(64);
        let compressed = compress_zstd(&input).unwrap();
        assert!(compressed.len() < input.len());
        let plain = decompress_zstd(&compressed).unwrap();
        assert_eq!(plain, input);
    }

    #[test]
    fn map_http_error_preserves_machine_error_kinds() {
        let quota = map_http_error(
            reqwest::StatusCode::PAYLOAD_TOO_LARGE,
            br#"{"code":"quota_exceeded","title":"Blob quota full"}"#,
        );
        assert_eq!(quota.kind(), ErrorKind::QuotaExceeded);

        let conflict = map_http_error(
            reqwest::StatusCode::CONFLICT,
            br#"{"code":"seq_conflict","title":"Pull required"}"#,
        );
        assert_eq!(conflict.kind(), ErrorKind::Conflict);

        let unauth = map_http_error(
            reqwest::StatusCode::UNAUTHORIZED,
            br#"{"code":"unauthorized","title":"Revoked"}"#,
        );
        assert_eq!(unauth.kind(), ErrorKind::Unauthorized);
    }

    #[tokio::test]
    async fn two_device_e2ee_cloud_sync_external_objects_blobs_and_quota_isolation() {
        let mock_state = Arc::new(Mutex::new(MockServerState {
            blob_quota_bytes: 128 * 1024,
            ..Default::default()
        }));
        let (origin, server_task) = spawn_mock_cloud_server(Arc::clone(&mock_state)).await;
        let client = reqwest::Client::builder()
            .tls_backend_preconfigured(crate::http::tls_config().unwrap())
            .build()
            .unwrap();

        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        crate::database::run_startup_migrations_in(dir_a.path()).unwrap();
        crate::database::run_startup_migrations_in(dir_b.path()).unwrap();
        let store_a = DataStore::open(dir_a.path()).unwrap();
        let store_b = DataStore::open(dir_b.path()).unwrap();

        let future_exp = now_ms() + 3_600_000;
        let creds_a = CloudCredentials {
            uid: "u_e2ee".to_string(),
            device_id: "dev_a".to_string(),
            access_token: "tok_a".to_string(),
            refresh_token: "ref_a".to_string(),
            expires_at_ms: future_exp,
        };
        let creds_b = CloudCredentials {
            uid: "u_e2ee".to_string(),
            device_id: "dev_b".to_string(),
            access_token: "tok_b".to_string(),
            refresh_token: "ref_b".to_string(),
            expires_at_ms: future_exp,
        };
        cloud_keystore::save_credentials(dir_a.path(), &creds_a).unwrap();
        cloud_keystore::save_credentials(dir_b.path(), &creds_b).unwrap();

        // Populate Device A SQLite with a book, a large (> 16 KiB) cover object, and a deletion tombstone.
        let large_cover = format!("data:image/jpeg;base64,{}", "A".repeat(20_000));
        store_a
            .with_connection(|conn| {
                crate::database::sqlite_save_book_metadata_inner(
                    conn,
                    "b_1",
                    r#"{"id":"b_1","title":"Topology","author":"Munkres","format":"epub","filePath":"/tmp/topo.epub","coverPath":"cover:b_1","addedAt":1000,"tags":[]}"#,
                )?;
                crate::database::sqlite_set_kv_inner(
                    conn,
                    "zustand:theorem-library",
                    r#"{"state":{"deletionTombstones":[{"entityType":"book","entityId":"b_old","deletedAt":500}]},"version":0}"#,
                )?;
                crate::database::sqlite_save_cover_image_inner(conn, "b_1", &large_cover)?;
                Ok(())
            })
            .unwrap();

        let key_setup = setup_sync_key_with_client(
            dir_a.path(),
            &store_a,
            &origin,
            "correct-horse-battery-staple",
            false,
            &client,
        )
        .await
        .unwrap();
        assert_eq!(key_setup.key_epoch, 1);

        let push_report =
            run_cloud_sync_round_with_clients(dir_a.path(), &store_a, &origin, &client, &client)
                .await
                .unwrap();
        assert_eq!(push_report.pushed_seq, Some(1));
        assert!(!mock_state.lock().unwrap().objects.is_empty());

        // Blob upload + QuotaExceeded isolation: oversized blob fails with QuotaExceeded, smaller succeeds.
        let big_book = dir_a.path().join("huge.epub");
        std::fs::write(&big_book, vec![0x5Au8; 256 * 1024]).unwrap();
        let quota_err = upload_book_blob_with_clients(
            dir_a.path(),
            &store_a,
            &origin,
            "b_huge",
            &big_book,
            &client,
            &client,
        )
        .await
        .unwrap_err();
        assert_eq!(quota_err.kind(), ErrorKind::QuotaExceeded);

        let small_book = dir_a.path().join("topo.epub");
        let small_bytes = b"PK\x03\x04theorem-epub-payload".repeat(120);
        std::fs::write(&small_book, &small_bytes).unwrap();
        upload_book_blob_with_clients(
            dir_a.path(),
            &store_a,
            &origin,
            "b_1",
            &small_book,
            &client,
            &client,
        )
        .await
        .unwrap();

        // Wrong passphrase on Device B fails with ErrorKind::Crypto.
        let bad_unlock = unlock_sync_key_with_client(
            dir_b.path(),
            &store_b,
            &origin,
            Some("wrong-passphrase"),
            None,
            &client,
        )
        .await
        .unwrap_err();
        assert_eq!(bad_unlock.kind(), ErrorKind::Crypto);

        // Unlock Device B using the 24-word recovery phrase, pull metadata + >16 KiB cover + blob.
        let epoch_b = unlock_sync_key_with_client(
            dir_b.path(),
            &store_b,
            &origin,
            None,
            Some(&key_setup.recovery_words),
            &client,
        )
        .await
        .unwrap();
        assert_eq!(epoch_b, 1);

        let pull_report =
            run_cloud_sync_round_with_clients(dir_b.path(), &store_b, &origin, &client, &client)
                .await
                .unwrap();
        assert_eq!(pull_report.pulled_deltas, 1);
        assert!(pull_report.merged_entries > 0);

        store_b
            .with_connection(|conn| {
                let books = crate::database::sqlite_load_all_books_inner(conn)?;
                assert!(books.iter().any(|b| b.contains("Topology")));
                let pulled_cover = crate::database::sqlite_get_cover_image_inner(conn, "b_1")?
                    .expect("externalized cover entry synced into covers");
                assert_eq!(pulled_cover, large_cover);
                let marker_count: i64 =
                    conn.query_row("SELECT COUNT(*) FROM cloud_deleted_markers", [], |r| {
                        r.get(0)
                    })?;
                assert_eq!(marker_count, 1);
                Ok(())
            })
            .unwrap();

        let blob_hmac = store_a
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT blob_hmac FROM cloud_blob_state WHERE book_id = 'b_1'",
                    [],
                    |r| r.get::<_, String>(0),
                )
            })
            .unwrap();
        let downloaded = dir_b.path().join("downloaded.epub");
        download_book_blob_with_clients(
            dir_b.path(),
            &store_b,
            &origin,
            &blob_hmac,
            &downloaded,
            &client,
            &client,
        )
        .await
        .unwrap();
        assert_eq!(std::fs::read(&downloaded).unwrap(), small_bytes);

        server_task.abort();
    }

    /// A device holding `count` books whose metadata is `description_len` long.
    fn device_with_books(count: usize, description_len: usize) -> TestDevice {
        let device = TestDevice::signed_in("dev_a");
        device
            .store
            .with_connection(|conn| {
                let tx = conn.unchecked_transaction()?;
                for i in 0..count {
                    let meta = serde_json::json!({
                        "id": format!("book-{i}"),
                        "title": format!("Title {i}"),
                        "author": "A",
                        "format": "epub",
                        "addedAt": 1000,
                        "tags": [],
                        "description": "d".repeat(description_len),
                    });
                    sqlite_save_book_metadata_inner(&tx, &format!("book-{i}"), &meta.to_string())?;
                }
                tx.commit()
            })
            .unwrap();
        device
    }

    #[tokio::test]
    async fn a_device_does_not_upload_what_it_just_pulled() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let first = device_with_books(3, 10);
        first
            .store
            .with_connection(|conn| {
                conn.execute(
                    "INSERT INTO book_annotations(id, book_id, annotation_json) VALUES('n1', 'book-1', ?1)",
                    params![r#"{"id":"n1","bookId":"book-1","type":"highlight","updatedAt":"2026-01-01T00:00:00.000Z","color":"yellow"}"#],
                )
            })
            .unwrap();
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        assert_eq!(first.sync(&origin).await.unwrap().pushed_seq, Some(1));

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        let report = second.sync(&origin).await.unwrap();
        assert!(second.has_book("book-2"));
        assert_eq!(report.pushed_seq, None);
        assert_eq!(state.lock().unwrap().deltas.len(), 1);

        // Its own edits still go up, and only those.
        second.add_book("local", false);
        assert_eq!(second.sync(&origin).await.unwrap().pushed_seq, Some(2));
        let received = first.sync(&origin).await.unwrap().pulled_entries;
        assert_eq!(received.keys().collect::<Vec<_>>(), ["book:local"]);
        server.abort();
    }

    #[tokio::test]
    async fn a_large_entry_that_fails_to_download_arrives_in_a_later_round() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let first = device_with_books(1, EXTERNAL_OBJECT_THRESHOLD_BYTES + 1);
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.sync(&origin).await.unwrap();

        for failing in ["/v1/sync/objects/", "/r2/obj_"] {
            let second = TestDevice::signed_in("dev_b");
            second.unlock(&origin, "passphrase one").await.unwrap();
            state.lock().unwrap().fail_path = Some(failing);
            assert!(second.sync(&origin).await.is_err(), "{failing}");
            assert_eq!(second.state().1, 0, "{failing}: position must not advance");

            state.lock().unwrap().fail_path = None;
            second.sync(&origin).await.unwrap();
            assert!(second.has_book("book-0"), "{failing}");
        }
        server.abort();
    }

    #[tokio::test]
    async fn a_large_entry_the_server_no_longer_has_does_not_block_sync() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let first = device_with_books(1, EXTERNAL_OBJECT_THRESHOLD_BYTES + 1);
        first.add_book("small", false);
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.sync(&origin).await.unwrap();
        state.lock().unwrap().objects.clear();

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        second.sync(&origin).await.unwrap();
        assert!(second.has_book("small"));
        assert_eq!(second.state().1, 1);
        server.abort();
    }

    #[tokio::test]
    async fn a_library_larger_than_one_delta_arrives_whole() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        const COUNT: usize = 2_300;
        let first = device_with_books(COUNT, 15 * 1024);
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.sync(&origin).await.unwrap();

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        second.sync(&origin).await.unwrap();
        for id in ["book-0", "book-1200", "book-2299"] {
            assert!(second.has_book(id), "{id}");
        }
        // Everything is recorded as sent: nothing is left for another round.
        assert_eq!(first.sync(&origin).await.unwrap().pushed_seq, None);
        server.abort();
    }

    #[test]
    fn changes_are_split_by_inline_size_without_losing_any() {
        let entry = |key: &str, len: usize| (key.to_string(), "v".repeat(len), String::new());
        let keys = |deltas: Vec<Vec<(String, String, String)>>| -> Vec<Vec<String>> {
            deltas
                .into_iter()
                .map(|d| d.into_iter().map(|e| e.0).collect())
                .collect()
        };
        assert_eq!(split_into_deltas(Vec::new(), 10), [Vec::new()]);
        let split = split_into_deltas(vec![entry("a", 5), entry("b", 4), entry("c", 1)], 10);
        assert_eq!(keys(split), [vec!["a"], vec!["b", "c"]]);
        // So do the number of objects and their size.
        let object = |i: usize, len: usize| entry(&format!("o{i}"), len);
        let small = EXTERNAL_OBJECT_THRESHOLD_BYTES + 1;
        let many = (0..=MAX_PUSH_OBJECTS).map(|i| object(i, small)).collect();
        let split = keys(split_into_deltas(many, usize::MAX));
        assert_eq!(
            split.iter().map(Vec::len).collect::<Vec<_>>(),
            [MAX_PUSH_OBJECTS, 1]
        );
        let mib = 1024 * 1024;
        let large = (0..65).map(|i| object(i, mib)).collect();
        let split = keys(split_into_deltas(large, usize::MAX));
        assert_eq!(split.iter().map(Vec::len).collect::<Vec<_>>(), [64, 1]);

        // One entry over the limit still goes, alone; an object counts little.
        let object = EXTERNAL_OBJECT_THRESHOLD_BYTES + 1;
        let split = split_into_deltas(vec![entry("a", 50), entry("b", object), entry("c", 5)], 10);
        assert_eq!(keys(split), [vec!["a"], vec!["b", "c"]]);
    }

    #[tokio::test]
    async fn a_book_deleted_here_is_not_brought_back_by_another_device() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let first = TestDevice::signed_in("dev_a");
        first.add_book("gone", false);
        first.add_book("kept", false);
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.sync(&origin).await.unwrap();

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        second
            .store
            .with_connection(|conn| {
                sqlite_set_kv_inner(
                    conn,
                    "zustand:theorem-library",
                    r#"{"state":{"deletionTombstones":[{"entityType":"book","entityId":"gone","deletedAt":"2026-12-01T00:00:00.000Z"}]},"version":0}"#,
                )
            })
            .unwrap();
        second.sync(&origin).await.unwrap();
        assert!(second.has_book("kept"));
        assert!(!second.has_book("gone"));
        server.abort();
    }

    #[tokio::test]
    async fn deletions_arrive_with_iso_dates() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let first = TestDevice::signed_in("dev_a");
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first
            .store
            .with_connection(|conn| {
                sqlite_set_kv_inner(
                    conn,
                    "zustand:theorem-library",
                    r#"{"state":{"deletionTombstones":[{"entityType":"book","entityId":"gone","deletedAt":500}]},"version":0}"#,
                )
            })
            .unwrap();
        first.sync(&origin).await.unwrap();
        assert_eq!(iso_from_ms(1_700_000_000_123), "2023-11-14T22:13:20.123Z");

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        let pulled = second.sync(&origin).await.unwrap().pulled_entries;
        assert!(pulled.contains_key("tomb:book:gone"), "{pulled:?}");
        server.abort();
    }

    #[tokio::test]
    async fn signing_out_waits_for_the_running_round() {
        let device = TestDevice::signed_in("dev_a");
        device.record_state(1, 5);
        let round = CLOUD_SYNC_LOCK.lock().await;
        let logout = logout_when_idle(device.path(), &device.store);
        tokio::pin!(logout);
        let early = tokio::time::timeout(Duration::from_millis(50), &mut logout).await;
        assert!(early.is_err());
        // The round's last write.
        device.record_state(1, 6);
        drop(round);
        logout.await.unwrap();
        assert_eq!(device.state(), (0, 0));
        assert!(!device.status().signed_in);
    }

    fn save_book(device: &TestDevice, id: &str, meta: &serde_json::Value) {
        device
            .store
            .with_connection(|conn| sqlite_save_book_metadata_inner(conn, id, &meta.to_string()))
            .unwrap();
    }

    fn book_meta(device: &TestDevice, id: &str) -> serde_json::Value {
        let raw = device
            .store
            .with_connection(|conn| sqlite_get_book_metadata_inner(conn, id))
            .unwrap()
            .unwrap();
        serde_json::from_str(&raw).unwrap()
    }

    fn set_kv(device: &TestDevice, key: &str, value: &serde_json::Value) {
        device
            .store
            .with_connection(|conn| sqlite_set_kv_inner(conn, key, &value.to_string()))
            .unwrap();
    }

    fn set_tombstones(device: &TestDevice, tombstones: serde_json::Value) {
        let state = serde_json::json!({ "state": { "deletionTombstones": tombstones } });
        set_kv(device, "zustand:theorem-library", &state);
    }

    #[tokio::test]
    async fn large_entries_download_side_by_side_each_once_with_progress() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        const BOOKS: usize = 12;
        let first = device_with_books(BOOKS, EXTERNAL_OBJECT_THRESHOLD_BYTES + 1);
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.sync(&origin).await.unwrap();
        // Edited and changed back: three deltas name an object for this book.
        let original = book_meta(&first, "book-0");
        let mut edited = original.clone();
        edited["title"] = "Edited".into();
        for meta in [&edited, &original] {
            save_book(&first, "book-0", meta);
            first.sync(&origin).await.unwrap();
        }

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        {
            let mut guard = state.lock().unwrap();
            guard.requests.clear();
            guard.slow_path = Some("/v1/sync/objects/");
        }
        let seen = Mutex::new(Vec::new());
        let client = test_client();
        let progress = |update: CloudSyncProgress| {
            if update.phase == CloudSyncPhase::Pulling {
                seen.lock().unwrap().push((update.done, update.total));
            }
        };
        run_cancellable_round(
            second.path(),
            &second.store,
            &origin,
            &client,
            &client,
            &progress,
            RoundCancel {
                notify: &tokio::sync::Notify::new(),
                round_id: None,
            },
        )
        .await
        .unwrap();

        assert_eq!(book_meta(&second, "book-0")["title"], "Title 0");
        let guard = state.lock().unwrap();
        let fetched = guard
            .requests
            .iter()
            .filter(|r| r.starts_with("GET /v1/sync/objects/"))
            .count();
        assert_eq!(fetched, BOOKS);
        assert!((2..=6).contains(&guard.slow_peak), "{}", guard.slow_peak);
        let seen = seen.lock().unwrap();
        assert!(seen.len() >= BOOKS, "{seen:?}");
        assert!(seen.windows(2).all(|w| w[0].0 <= w[1].0), "{seen:?}");
        let last = seen.last().unwrap();
        assert_eq!(last.0, last.1);
        server.abort();
    }

    #[tokio::test]
    async fn more_large_entries_than_one_push_may_hold_all_arrive() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let first = device_with_books(1_001, EXTERNAL_OBJECT_THRESHOLD_BYTES + 1);
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        assert_eq!(first.sync(&origin).await.unwrap().pushed_seq, Some(2));
        assert_eq!(state.lock().unwrap().objects.len(), 1_001);
        server.abort();
    }

    #[tokio::test]
    async fn an_edit_made_while_a_book_uploads_is_kept() {
        let (state, origin, server) = mock_server(MockServerState {
            blob_quota_bytes: 1024 * 1024,
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        device
            .setup_key(&origin, "the passphrase", false)
            .await
            .unwrap();
        device.add_book("b1", true);
        let store = device.store.clone();
        state.lock().unwrap().on_request = Some((
            "/v1/sync/blobs/commit",
            Box::new(move |_| {
                store
                    .with_connection(|conn| {
                        sqlite_save_book_metadata_inner(
                            conn,
                            "b1",
                            r#"{"id":"b1","title":"Renamed","author":"A","format":"epub","addedAt":1000,"tags":[],"progress":0.5}"#,
                        )
                    })
                    .unwrap();
            }),
        ));
        device.sync(&origin).await.unwrap();
        let meta = book_meta(&device, "b1");
        assert_eq!(meta["title"], "Renamed");
        assert_eq!(meta["progress"], 0.5);
        assert_eq!(meta["blobHash"], hex::encode(Sha256::digest(b"PK b1")));
        server.abort();
    }

    #[tokio::test]
    async fn the_position_is_recorded_before_books_upload() {
        let (state, origin, server) = mock_server(MockServerState {
            blob_quota_bytes: 1024 * 1024,
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        device
            .setup_key(&origin, "the passphrase", false)
            .await
            .unwrap();
        device.add_book("b1", true);
        let store = device.store.clone();
        let recorded = Arc::new(Mutex::new(None));
        let seen = Arc::clone(&recorded);
        state.lock().unwrap().on_request = Some((
            "/v1/sync/blobs/prepare",
            Box::new(move |_| {
                *seen.lock().unwrap() = store.with_connection(load_cloud_state).unwrap();
            }),
        ));
        device.sync(&origin).await.unwrap();
        let recorded = recorded.lock().unwrap().take().unwrap();
        assert_eq!(recorded.4, 1);
        server.abort();
    }

    #[tokio::test]
    async fn words_and_articles_deleted_here_are_not_brought_back() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let first = TestDevice::signed_in("dev_a");
        first
            .store
            .with_connection(|conn| {
                conn.execute_batch(
                    "INSERT INTO vocabulary (id, term, normalized_term, language, meanings_json, provider_history_json, created_at)
                     VALUES ('v1', 'word', 'word', 'en', '[]', '[]', 1), ('v2', 'kept', 'kept', 'en', '[]', '[]', 1);
                     INSERT INTO rss_feeds (id, title, url, added_at, updated_at) VALUES ('f1', 'Feed', 'https://f.example/', 1, 1);
                     INSERT INTO rss_articles (id, feed_id, title, url, fetched_at, updated_at) VALUES ('a1', 'f1', 'Article', 'https://f.example/1', 1, 1);",
                )
            })
            .unwrap();
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.sync(&origin).await.unwrap();

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        let at = "2026-12-01T00:00:00.000Z";
        set_tombstones(
            &second,
            serde_json::json!([
                { "entityType": "vocabulary", "entityId": "v1", "deletedAt": at },
                { "entityType": "rss_article", "entityId": "a1", "deletedAt": at },
            ]),
        );
        second.sync(&origin).await.unwrap();
        let ids = |table: &str| -> Vec<String> {
            second
                .store
                .with_connection(|conn| {
                    conn.prepare(&format!("SELECT id FROM {table} ORDER BY id"))?
                        .query_map([], |row| row.get(0))?
                        .collect()
                })
                .unwrap()
        };
        assert_eq!(ids("vocabulary"), ["v2"]);
        assert!(ids("rss_articles").is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn an_item_restored_after_its_deletion_synced_is_uploaded_again() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let first = TestDevice::signed_in("dev_a");
        first.add_book("b1", false);
        first.add_book("b2", false);
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.sync(&origin).await.unwrap();
        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        second.sync(&origin).await.unwrap();

        first
            .store
            .with_connection(|conn| conn.execute("DELETE FROM book_metadata", []))
            .unwrap();
        set_tombstones(
            &first,
            serde_json::json!([
                { "entityType": "book", "entityId": "b1", "deletedAt": "2026-12-01T00:00:00.000Z" },
                { "entityType": "book", "entityId": "b2", "deletedAt": "2026-12-01T00:00:00.000Z" },
            ]),
        );
        first.sync(&origin).await.unwrap();
        second.sync(&origin).await.unwrap();
        assert!(!second.has_book("b1") && !second.has_book("b2"));

        // Restored with the very content that was uploaded before, on the
        // device that deleted it and on the one that received the deletion.
        for (device, id) in [(&first, "b1"), (&second, "b2")] {
            set_tombstones(device, serde_json::json!([]));
            device.add_book(id, false);
            assert!(device.sync(&origin).await.unwrap().pushed_seq.is_some());
        }
        server.abort();
    }

    fn set_settings(device: &TestDevice, theme: &str, pages: u32) {
        set_kv(
            device,
            "zustand:theorem-settings",
            &serde_json::json!({ "state": {
                "settings": { "theme": theme },
                "settingsLastModifiedAt": "2026-12-01T00:00:00.000Z",
                "stats": { "pages": pages },
            } }),
        );
    }

    #[tokio::test]
    async fn settings_just_pulled_are_not_replaced_by_this_devices_defaults() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let first = TestDevice::signed_in("dev_a");
        set_settings(&first, "dark", 100);
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.sync(&origin).await.unwrap();

        let second = TestDevice::signed_in("dev_b");
        set_settings(&second, "light", 0);
        second.unlock(&origin, "passphrase one").await.unwrap();
        let report = second.sync(&origin).await.unwrap();
        assert!(report.pulled_entries["settings"].contains("dark"));
        assert_eq!(report.pushed_seq, None);
        assert_eq!(state.lock().unwrap().deltas.len(), 1);

        // Once the app merged them, the result goes up in the next round.
        set_settings(&second, "dark", 120);
        second.sync(&origin).await.unwrap();
        let pulled = first.sync(&origin).await.unwrap().pulled_entries;
        assert!(pulled["reading_stats"].contains("120"));
        server.abort();
    }

    #[tokio::test]
    async fn an_expired_session_is_refreshed_once_and_the_round_goes_on() {
        let (state, origin, server) = mock_server(MockServerState {
            blob_quota_bytes: 1024 * 1024,
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        device
            .setup_key(&origin, "the passphrase", false)
            .await
            .unwrap();
        device.add_book("b1", true);
        // Revoked in the middle of the round, long before its recorded expiry.
        state.lock().unwrap().on_request = Some((
            "/v1/sync/push/commit",
            Box::new(|server| server.rejected_tokens.push("tok_dev_a".to_string())),
        ));
        device.sync(&origin).await.unwrap();
        assert_eq!(state.lock().unwrap().blobs.len(), 1);
        let refreshes = |state: &Arc<Mutex<MockServerState>>| {
            let guard = state.lock().unwrap();
            guard
                .requests
                .iter()
                .filter(|r| r.contains("/token/refresh"))
                .count()
        };
        assert_eq!(refreshes(&state), 1);

        // The new session is refused too: the round fails, without a loop.
        state
            .lock()
            .unwrap()
            .rejected_tokens
            .push("tok_dev_a~2".to_string());
        let error = device.sync(&origin).await.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Unauthorized);
        assert_eq!(refreshes(&state), 2);
        server.abort();
    }

    #[tokio::test]
    async fn a_login_poll_told_to_slow_down_keeps_waiting() {
        let (_, origin, server) = mock_server(MockServerState {
            login_status: Some(429),
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        let polled = poll_device_login_with_client(
            device.path(),
            &device.store,
            &origin,
            "code",
            &test_client(),
        )
        .await;
        assert!(polled.unwrap().is_none());
        server.abort();
    }

    #[tokio::test]
    async fn an_older_copy_stands_in_for_a_large_entry_that_is_gone() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let first = device_with_books(1, EXTERNAL_OBJECT_THRESHOLD_BYTES + 1);
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.sync(&origin).await.unwrap();
        let older: Vec<String> = state.lock().unwrap().objects.keys().cloned().collect();
        let mut edited = book_meta(&first, "book-0");
        edited["title"] = "Edited".into();
        save_book(&first, "book-0", &edited);
        first.sync(&origin).await.unwrap();
        state
            .lock()
            .unwrap()
            .objects
            .retain(|hmac, _| older.contains(hmac));

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        second.sync(&origin).await.unwrap();
        assert_eq!(book_meta(&second, "book-0")["title"], "Title 0");
        assert_eq!(second.state().1, 2);
        server.abort();
    }

    #[tokio::test]
    async fn a_book_replaced_or_deleted_while_it_uploads_does_not_get_its_hash() {
        let device = TestDevice::signed_in("dev_a");
        let record = |id: &str, uploaded: Option<&str>| {
            device
                .store
                .with_connection(|conn| {
                    mark_blob_ready(conn, id, "f00d", "hmac", 1, 1)?;
                    record_uploaded_blob_hash(conn, id, uploaded)
                })
                .unwrap()
        };
        let ready = |id: &str| -> i64 {
            device
                .store
                .with_connection(|conn| {
                    conn.query_row(
                        "SELECT COUNT(*) FROM cloud_blob_state WHERE book_id = ?1",
                        params![id],
                        |row| row.get(0),
                    )
                })
                .unwrap()
        };
        save_book(
            &device,
            "b1",
            &serde_json::json!({ "id": "b1", "contentHash": "new" }),
        );
        assert_eq!(record("b1", Some("old")), None);
        assert_eq!(ready("b1"), 0, "the new file is still to upload");
        assert_eq!(record("b1", Some("new")).as_deref(), Some("f00d"));
        assert_eq!(record("b1", Some("new")), None, "nothing left to change");
        assert_eq!(record("gone", None), None);
        assert!(!device.has_book("gone"));
    }

    /// A book over several encrypted chunks, uploaded by one device.
    async fn uploaded_book(
        origin: &str,
        state: &Arc<Mutex<MockServerState>>,
    ) -> (TestDevice, Vec<u8>) {
        let device = TestDevice::signed_in("dev_a");
        device
            .setup_key(origin, "the passphrase", false)
            .await
            .unwrap();
        let content: Vec<u8> = (0..cloud_crypto::DEFAULT_BLOB_CHUNK_BYTES * 2 + 5)
            .map(|i| (i % 251) as u8)
            .collect();
        device.add_book("b1", true);
        std::fs::write(materialized_book_path_in_dir(device.path(), "b1"), &content).unwrap();
        let report = device.sync(origin).await.unwrap();
        assert_eq!(
            report.uploaded_blob_hashes["b1"],
            hex::encode(Sha256::digest(&content))
        );
        assert_eq!(
            state.lock().unwrap().blobs.values().next().unwrap().len() as u64,
            EncryptedBookFile::encrypted_len(content.len() as u64)
        );
        (device, content)
    }

    #[tokio::test]
    async fn a_downloaded_book_is_whole_and_is_not_uploaded_again() {
        let (state, origin, server) = mock_server(MockServerState {
            blob_quota_bytes: 16 * 1024 * 1024,
            ..Default::default()
        })
        .await;
        let (_, content) = uploaded_book(&origin, &state).await;
        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "the passphrase").await.unwrap();
        second.sync(&origin).await.unwrap();
        let client = test_client();
        let path = download_book_with_clients(
            second.path(),
            &second.store,
            &origin,
            "b1",
            &client,
            &client,
        )
        .await
        .unwrap();
        assert!(std::fs::read(&path).unwrap() == content);

        state.lock().unwrap().requests.clear();
        second.sync(&origin).await.unwrap();
        let guard = state.lock().unwrap();
        assert!(
            !guard.requests.iter().any(|r| r.contains("/blobs/")),
            "{:?}",
            guard.requests
        );
        server.abort();
    }

    #[tokio::test]
    async fn a_damaged_book_blob_leaves_no_file_behind() {
        let (state, origin, server) = mock_server(MockServerState {
            blob_quota_bytes: 16 * 1024 * 1024,
            ..Default::default()
        })
        .await;
        let (device, _) = uploaded_book(&origin, &state).await;
        let (key, whole) = {
            let guard = state.lock().unwrap();
            let (key, blob) = guard
                .r2_store
                .iter()
                .find(|(key, _)| key.starts_with("blob_"))
                .unwrap();
            (key.clone(), blob.clone())
        };
        let hmac = key.trim_start_matches("blob_").to_string();
        let one_chunk = cloud_crypto::DEFAULT_BLOB_CHUNK_BYTES + BLOB_CHUNK_OVERHEAD_BYTES as usize;
        let client = test_client();
        let dest = device.path().join("downloads").join("b1.book");
        // Nothing, half a length, half a chunk, and whole chunks without the last.
        for len in [0, 2, one_chunk - 1, one_chunk, one_chunk * 2] {
            state
                .lock()
                .unwrap()
                .r2_store
                .insert(key.clone(), whole[..len].to_vec());
            let error = download_book_blob_with_clients(
                device.path(),
                &device.store,
                &origin,
                &hmac,
                &dest,
                &client,
                &client,
            )
            .await
            .unwrap_err();
            assert_eq!(error.kind(), ErrorKind::Crypto, "{len}");
            let left = std::fs::read_dir(dest.parent().unwrap()).unwrap().count();
            assert_eq!(left, 0, "{len}");
        }
        server.abort();
    }

    #[tokio::test]
    async fn a_book_over_the_gateway_limit_is_refused_before_it_is_read() {
        let (state, origin, server) = mock_server(MockServerState {
            blob_quota_bytes: u64::MAX,
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        device
            .setup_key(&origin, "the passphrase", false)
            .await
            .unwrap();
        let path = device.path().join("huge.pdf");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(MAX_BLOB_FILE_BYTES + 1)
            .unwrap();
        let client = test_client();
        let error = upload_book_blob_with_clients(
            device.path(),
            &device.store,
            &origin,
            "huge",
            &path,
            &client,
            &client,
        )
        .await
        .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::QuotaExceeded);
        assert!(state.lock().unwrap().blobs.is_empty());
        server.abort();
    }

    #[test]
    fn a_book_file_that_changes_during_the_upload_never_completes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("book");
        let encrypt = |content: &[u8]| -> Vec<std::io::Result<Vec<u8>>> {
            std::fs::write(&path, content).unwrap();
            EncryptedBookFile {
                file: std::fs::File::open(&path).unwrap(),
                blob_key: Zeroizing::new([1; 32]),
                uid: "u".to_string(),
                key_epoch: 1,
                blob_hmac: "h".to_string(),
                sha: Sha256::digest(b"the book").into(),
                hasher: Sha256::new(),
                unread: 8,
                next_chunk: 0,
                ended: false,
            }
            .collect()
        };
        assert!(encrypt(b"the book").iter().all(Result::is_ok));
        for changed in [&b"the BOOK"[..], b"the"] {
            let chunks = encrypt(changed);
            assert_eq!(chunks.len(), 1);
            assert!(chunks[0].is_err());
        }
    }

    #[tokio::test]
    async fn a_transfer_ends_when_it_stalls_and_not_before() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        // Reads the first request slowly to its end; never answers the second.
        let server = tokio::spawn(async move {
            let (mut slow, _) = listener.accept().await.unwrap();
            let mut buf = vec![0; 256 * 1024];
            let first = slow.read(&mut buf).await.unwrap();
            let head = buf[..first].windows(4).position(|w| w == b"\r\n\r\n");
            let mut body = first - (head.expect("the head comes first") + 4);
            while body < 4 * 1024 * 1024 {
                tokio::time::sleep(Duration::from_millis(20)).await;
                body += slow.read(&mut buf).await.unwrap();
            }
            write_http_response(&mut slow, 200, "text/plain", b"").await;
            let _silent = listener.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let client = test_client();
        let put = |bytes: usize| {
            let (client, url) = (client.clone(), url.clone());
            async move {
                let idle = Duration::from_millis(200);
                upload_object(
                    &client,
                    &url,
                    bytes as u64,
                    upload_pieces(vec![0; bytes]),
                    idle,
                    "test upload",
                )
                .await
            }
        };
        let started = std::time::Instant::now();
        put(4 * 1024 * 1024).await.unwrap();
        assert!(started.elapsed() > Duration::from_millis(200));
        let error = put(10).await.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Network);
        server.abort();
    }

    #[tokio::test]
    async fn the_status_says_whether_the_plan_syncs_by_itself() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let device = TestDevice::signed_in("dev_a");
        assert_eq!(device.status().auto_sync, None);
        for (entitlement, expected) in [
            (
                serde_json::json!({ "plan": "free", "autoSync": false }),
                Some(false),
            ),
            (
                serde_json::json!({ "plan": "beta", "autoSync": true }),
                Some(true),
            ),
            (serde_json::json!({ "plan": "beta" }), None),
        ] {
            state.lock().unwrap().entitlement = Some(entitlement);
            let client = test_client();
            let session = Session::open(device.path(), &origin, &client)
                .await
                .unwrap();
            let profile = fetch_account(&session).await.unwrap();
            record_account(device.path(), &profile).await.unwrap();
            // Kept for a later start without a connection.
            assert_eq!(device.status().auto_sync, expected);
        }
        let json = serde_json::to_value(device.status()).unwrap();
        assert!(json.get("autoSync").is_some_and(serde_json::Value::is_null));

        cloud_keystore::save_account(
            device.path(),
            &CloudAccount {
                auto_sync: Some(true),
                blob_quota_bytes: None,
            },
        )
        .unwrap();
        logout_in(device.path(), &device.store).unwrap();
        assert_eq!(cloud_keystore::load_account(device.path()).auto_sync, None);
        server.abort();
    }

    #[test]
    fn event_lines_survive_any_split_and_have_a_limit() {
        let stream =
            "event: seq\r\ndata: {\"seq\":7,\"note\":\"é\"}\n\n: keepalive\ndata: 9\ndata: x\n";
        for size in 1..stream.len() {
            let mut lines = EventLines::default();
            let seqs: Vec<u64> = stream
                .as_bytes()
                .chunks(size)
                .flat_map(|chunk| lines.push(chunk).unwrap())
                .filter_map(|line| event_seq(&line))
                .collect();
            assert_eq!(seqs, [7, 9], "{size}");
        }
        let mut lines = EventLines::default();
        assert!(lines.push(&vec![b'a'; MAX_EVENT_LINE_BYTES]).is_some());
        assert!(lines.push(b"a").is_none());
    }

    #[test]
    fn a_position_of_zero_announces_a_key_reset() {
        assert!(is_news(5, 4));
        assert!(!is_news(4, 4) && !is_news(3, 4));
        assert!(is_news(0, 4));
        assert!(!is_news(0, 0));
    }

    #[tokio::test]
    async fn the_event_stream_reports_news_and_ends_when_it_goes_silent() {
        let device = TestDevice::signed_in("dev_a");
        device.record_state(1, 4);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let (_, path, ..) = read_http_request(&mut stream).await.unwrap();
            assert_eq!(path, "/v1/sync/events?sinceSeq=4");
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: 4\ndata: {\"seq\":6}\ndata: {\"seq\":0}\n")
                .await
                .unwrap();
            // Open but silent, as after a change of network.
            std::future::pending::<()>().await;
        });
        let seen = Mutex::new(Vec::new());
        let client = test_client();
        let end = tokio::time::timeout(
            Duration::from_secs(20),
            follow_event_stream(
                device.path(),
                &device.store,
                &origin,
                &client,
                Duration::from_millis(500),
                &|seq| seen.lock().unwrap().push(seq),
            ),
        )
        .await
        .expect("a silent stream ends");
        assert!(matches!(end, EventStreamEnd::Lost { heard: true }));
        assert_eq!(*seen.lock().unwrap(), [6, 0]);
        server.abort();
    }

    #[tokio::test]
    async fn a_refused_event_stream_refreshes_the_session_once_and_stops() {
        let (state, origin, server) = mock_server(MockServerState {
            rejected_tokens: vec!["tok_dev_a".to_string(), "tok_dev_a~2".to_string()],
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        let client = test_client();
        let end = follow_event_stream(
            device.path(),
            &device.store,
            &origin,
            &client,
            Duration::from_secs(10),
            &|_| {},
        )
        .await;
        assert!(matches!(end, EventStreamEnd::Refused));
        let requests = state.lock().unwrap().requests.clone();
        assert_eq!(
            requests,
            [
                "GET /v1/sync/events?sinceSeq=0",
                "POST /v1/auth/token/refresh",
                "GET /v1/sync/events?sinceSeq=0",
            ]
        );
        server.abort();
    }

    /// #264: a second device behind a compacted checkpoint pulls the snapshot
    /// plus any deltas after it, instead of being told to reset and resync.
    #[tokio::test]
    async fn a_checkpoint_snapshot_and_later_deltas_are_pulled_and_merged() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let first = TestDevice::signed_in("dev_a");
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.add_book("book-1", false);
        first.sync(&origin).await.unwrap();
        first.add_book("book-2", false);
        first.sync(&origin).await.unwrap();
        assert_eq!(first.state().1, 2);

        let client = test_client();
        let session = Session::open(first.path(), &origin, &client).await.unwrap();
        let dek = cloud_keystore::load_dek(first.path()).unwrap().unwrap();
        let subkeys = cloud_crypto::derive_subkeys(&dek).unwrap();
        // Below the threshold nothing is compacted.
        assert_eq!(
            maybe_compact_checkpoint(
                first.path(),
                &first.store,
                &session,
                &client,
                &subkeys,
                1,
                2,
                0,
                5,
            )
            .await
            .unwrap(),
            None
        );
        assert_eq!(
            maybe_compact_checkpoint(
                first.path(),
                &first.store,
                &session,
                &client,
                &subkeys,
                1,
                2,
                0,
                2,
            )
            .await
            .unwrap(),
            Some(2)
        );
        {
            let guard = state.lock().unwrap();
            assert_eq!(guard.active_checkpoint_seq, 2);
            assert!(guard.deltas.is_empty(), "compacted deltas are pruned");
        }

        // Another device pushes one more book after the checkpoint.
        let third = TestDevice::signed_in("dev_c");
        third.unlock(&origin, "passphrase one").await.unwrap();
        third.add_book("book-3", false);
        third.sync(&origin).await.unwrap();

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        let report = second.sync(&origin).await.unwrap();
        for id in ["book-1", "book-2", "book-3"] {
            assert!(second.has_book(id), "{id}");
        }
        assert_eq!(second.state(), (1, 3));
        assert_eq!(report.last_cloud_seq, 3);
        let requests = state.lock().unwrap().requests.clone();
        assert!(
            requests
                .iter()
                .any(|r| r.starts_with("GET /r2/checkpoints/")),
            "checkpoint was downloaded: {requests:?}"
        );
        server.abort();
    }

    /// A tampered checkpoint fails authentication and leaves the pull position
    /// where it was.
    #[tokio::test]
    async fn a_tampered_checkpoint_does_not_move_the_position() {
        let (state, origin, server) = mock_server(MockServerState::default()).await;
        let first = TestDevice::signed_in("dev_a");
        first
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        first.add_book("book-1", false);
        first.sync(&origin).await.unwrap();

        let client = test_client();
        let session = Session::open(first.path(), &origin, &client).await.unwrap();
        let dek = cloud_keystore::load_dek(first.path()).unwrap().unwrap();
        let subkeys = cloud_crypto::derive_subkeys(&dek).unwrap();
        assert_eq!(
            maybe_compact_checkpoint(
                first.path(),
                &first.store,
                &session,
                &client,
                &subkeys,
                1,
                1,
                0,
                1,
            )
            .await
            .unwrap(),
            Some(1)
        );
        // Tamper with the stored checkpoint ciphertext's authentication tag.
        {
            let mut guard = state.lock().unwrap();
            let wrong = guard
                .r2_store
                .get_mut("checkpoints/000000000001.enc")
                .expect("compacted checkpoint stored");
            let last = wrong.len() - 1;
            wrong[last] ^= 0x01;
        }

        let second = TestDevice::signed_in("dev_b");
        second.unlock(&origin, "passphrase one").await.unwrap();
        let err = second.sync(&origin).await.unwrap_err();
        assert_eq!(err.kind(), ErrorKind::Crypto);
        assert_eq!(second.state(), (1, 0));
        assert!(!second.has_book("book-1"));
        server.abort();
    }

    #[tokio::test]
    async fn free_tier_preflight_skips_blob_prepare_and_download_requires_blob_hash() {
        let (state, origin, server) = mock_server(MockServerState {
            entitlement: Some(serde_json::json!({
                "autoSync": false,
                "blobQuotaBytes": 0
            })),
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        device
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        let file = materialized_book_path_in_dir(device.path(), "book-free");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"book payload").unwrap();
        save_book(
            &device,
            "book-free",
            &serde_json::json!({
                "id": "book-free",
                "title": "Free Book",
                "contentHash": "abababababababababababababababababababababababababababababababab",
                "syncedWithoutFile": false
            }),
        );

        let report = device.sync(&origin).await.unwrap();
        assert!(report.uploaded_blob_hashes.is_empty());
        assert!(
            !state
                .lock()
                .unwrap()
                .requests
                .iter()
                .any(|r| r.contains("/v1/sync/blobs/")),
            "free account with 0 blobQuotaBytes must skip blob prepare calls"
        );

        // download_book_with_clients must never fall back to hashing contentHash as blobHash.
        let client = test_client();
        let err = download_book_with_clients(
            device.path(),
            &device.store,
            &origin,
            "book-free",
            &client,
            &client,
        )
        .await
        .unwrap_err();
        assert_eq!(err.kind(), ErrorKind::NotFound);
        server.abort();
    }

    #[tokio::test]
    async fn blob_upload_tracks_committed_seq_and_deleting_book_deletes_unshared_blob() {
        let (state, origin, server) = mock_server(MockServerState {
            blob_quota_bytes: 16 * 1024 * 1024,
            entitlement: Some(serde_json::json!({
                "autoSync": true,
                "blobQuotaBytes": 16 * 1024 * 1024
            })),
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        device
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();
        for id in ["b1", "b2"] {
            let file = materialized_book_path_in_dir(device.path(), id);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, format!("payload-{id}").as_bytes()).unwrap();
            save_book(
                &device,
                id,
                &serde_json::json!({
                    "id": id,
                    "title": id,
                    "syncedWithoutFile": false
                }),
            );
        }

        device.sync(&origin).await.unwrap();
        assert_eq!(state.lock().unwrap().blobs.len(), 2);
        let committed_seq: i64 = device
            .store
            .with_connection(|conn| {
                conn.query_row(
                    "SELECT metadata_committed_seq FROM cloud_blob_state WHERE book_id = 'b1'",
                    [],
                    |r| r.get(0),
                )
            })
            .unwrap();
        assert!(committed_seq > 0);

        // Deleting b1 removes its server blob once synced, while keeping b2's blob intact.
        device
            .store
            .with_connection(|conn| crate::database::sqlite_delete_book_inner(conn, "b1"))
            .unwrap();
        device.sync(&origin).await.unwrap();
        assert_eq!(state.lock().unwrap().blobs.len(), 1);
        let remaining_cbs: i64 = device
            .store
            .with_connection(|conn| {
                conn.query_row("SELECT COUNT(*) FROM cloud_blob_state", [], |r| r.get(0))
            })
            .unwrap();
        assert_eq!(remaining_cbs, 1);
        server.abort();
    }

    #[tokio::test]
    async fn free_tier_marks_quota_blocked_strips_cloud_blob_hash_and_upgrade_retries() {
        let (state, origin, server) = mock_server(MockServerState {
            blob_quota_bytes: 0,
            entitlement: Some(serde_json::json!({
                "autoSync": false,
                "blobQuotaBytes": 0
            })),
            ..Default::default()
        })
        .await;
        let device = TestDevice::signed_in("dev_a");
        device
            .setup_key(&origin, "passphrase one", false)
            .await
            .unwrap();

        let file = materialized_book_path_in_dir(device.path(), "b-local");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"local epub payload").unwrap();
        save_book(
            &device,
            "b-local",
            &serde_json::json!({
                "id": "b-local",
                "title": "Local P2P Book",
                "blobHash": "11".repeat(32),
                "syncedWithoutFile": false
            }),
        );

        device.sync(&origin).await.unwrap();
        // Local SQLite preserves blobHash for P2P, while cloud_blob_state records quota_blocked.
        let (local_meta, cbs_status): (serde_json::Value, String) = device
            .store
            .with_connection(|conn| {
                let raw = sqlite_get_book_metadata_inner(conn, "b-local")?.unwrap();
                let status: String = conn.query_row(
                    "SELECT remote_status FROM cloud_blob_state WHERE book_id = 'b-local'",
                    [],
                    |r| r.get(0),
                )?;
                Ok((serde_json::from_str(&raw).unwrap(), status))
            })
            .unwrap();
        assert_eq!(local_meta["blobHash"], "11".repeat(32));
        assert_eq!(cbs_status, "quota_blocked");

        // Second device on Cloud pulls metadata WITHOUT receiving the unuploaded blobHash.
        let peer = TestDevice::signed_in("dev_b");
        peer.unlock(&origin, "passphrase one").await.unwrap();
        peer.sync(&origin).await.unwrap();
        let peer_meta: serde_json::Value =
            peer.store
                .with_connection(|conn| {
                    Ok(serde_json::from_str(
                        &sqlite_get_book_metadata_inner(conn, "b-local")?.unwrap(),
                    )
                    .unwrap())
                })
                .unwrap();
        assert!(peer_meta.get("blobHash").is_none());

        // After upgrading quota on the server, device A retries the previously quota_blocked row.
        {
            let mut st = state.lock().unwrap();
            st.blob_quota_bytes = 16 * 1024 * 1024;
            st.entitlement = Some(serde_json::json!({
                "autoSync": true,
                "blobQuotaBytes": 16 * 1024 * 1024
            }));
        }
        cloud_keystore::save_account(
            device.path(),
            &CloudAccount {
                auto_sync: Some(true),
                blob_quota_bytes: Some(16 * 1024 * 1024),
            },
        )
        .unwrap();

        let uploaded = device.sync(&origin).await.unwrap();
        assert!(uploaded.uploaded_blob_hashes.contains_key("b-local"));
        assert_eq!(state.lock().unwrap().blobs.len(), 1);
        server.abort();
    }

    #[test]
    fn adopt_key_epoch_strips_blob_hash_only_for_synced_without_file() {
        let dir = tempfile::tempdir().unwrap();
        crate::database::run_startup_migrations_in(dir.path()).unwrap();
        let store = DataStore::open(dir.path()).unwrap();
        store
            .with_connection(|conn| {
                sqlite_save_book_metadata_inner(
                    conn,
                    "b-remote",
                    r#"{"id":"b-remote","title":"Remote","blobHash":"aa","syncedWithoutFile":true}"#,
                )?;
                sqlite_save_book_metadata_inner(
                    conn,
                    "b-local",
                    r#"{"id":"b-local","title":"Local","blobHash":"bb","syncedWithoutFile":false}"#,
                )?;
                adopt_key_epoch(conn, "u1", DEFAULT_CLOUD_API_ORIGIN, 2)
            })
            .unwrap();
        let (remote_meta, local_meta): (serde_json::Value, serde_json::Value) = store
            .with_connection(|conn| {
                Ok((
                    serde_json::from_str(
                        &sqlite_get_book_metadata_inner(conn, "b-remote")?.unwrap(),
                    )
                    .unwrap(),
                    serde_json::from_str(
                        &sqlite_get_book_metadata_inner(conn, "b-local")?.unwrap(),
                    )
                    .unwrap(),
                ))
            })
            .unwrap();
        assert!(remote_meta.get("blobHash").is_none());
        assert_eq!(local_meta["blobHash"], "bb");
    }

    #[test]
    fn markers_treat_pulled_rss_derived_defaults_as_equivalent() {
        let pulled_feed =
            r#"{"id":"f1","title":"Dispatch","url":"https://ex.com/feed.xml","unreadCount":4}"#;
        let local_feed =
            r#"{"id":"f1","title":"Dispatch","url":"https://ex.com/feed.xml","unreadCount":0}"#;
        assert!(entries_equivalent_for_marker(
            "rss_feed:f1",
            pulled_feed,
            local_feed
        ));

        let pulled_art =
            r#"{"id":"a1","feedId":"f1","title":"T","url":"https://ex.com/1","progress":null}"#;
        let local_art =
            r#"{"id":"a1","feedId":"f1","title":"T","url":"https://ex.com/1","progress":0.0}"#;
        assert!(entries_equivalent_for_marker(
            "rss_article:a1",
            pulled_art,
            local_art
        ));

        let read_art =
            r#"{"id":"a1","feedId":"f1","title":"T","url":"https://ex.com/1","progress":0.5}"#;
        assert!(!entries_equivalent_for_marker(
            "rss_article:a1",
            pulled_art,
            read_art
        ));
    }
}
