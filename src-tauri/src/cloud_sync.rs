//! End-to-end encrypted Cloud Sync client for Theorem.
//!
//! Uses `theorem_sync_core::cloud_crypto` for `KEK`-wraps-`DEK` key custody,
//! blinded object/deletion HMACs, compressed delta batches, and streaming
//! chunked book blob transfers directly against presigned R2 URLs.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex as StdMutex;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Manager;
use theorem_sync_core::{cloud_crypto, sync_engine, sync_protocol};
use zeroize::Zeroizing;

use crate::cloud_keystore::{self, CloudCredentials};
use crate::database::{
    clear_cloud_provision_hashes_inner, collect_sqlite_sync_entries_inner,
    collect_sqlite_tombstones_inner, load_cloud_provision_hashes_inner,
    materialized_book_path_in_dir, parse_sync_date, save_cloud_provision_hashes_inner,
    sqlite_get_book_metadata_inner, sqlite_merge_sync_entries_with_dir,
    sqlite_register_materialized_book_inner, sqlite_save_book_metadata_inner, DataStore,
    ProvisionCandidate,
};
use crate::error::{AppError, ErrorKind, StructuredAppError};

pub const DEFAULT_CLOUD_API_ORIGIN: &str = "https://sync.fundaments.work";
pub const DEFAULT_CLOUD_PORTAL_ORIGIN: &str = "https://cloud.fundaments.work";
const EXTERNAL_OBJECT_THRESHOLD_BYTES: usize = 16 * 1024;
const CLOUD_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const OBJECT_TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);
/// Settings waits for this answer before it offers to set up or unlock sync.
const ACCOUNT_PROFILE_TIMEOUT: Duration = Duration::from_secs(8);
/// Book uploads that may fail in a row on the network before the round gives
/// up on the rest: each can take `OBJECT_TRANSFER_TIMEOUT` to fail.
const MAX_CONSECUTIVE_BLOB_NETWORK_FAILURES: usize = 2;
const MAX_DELTA_PAYLOAD_BYTES: usize = 32 * 1024 * 1024;
/// Metadata put inline in one pushed delta; a larger change set is pushed as
/// several. Escaping can double it, which stays under `MAX_DELTA_PAYLOAD_BYTES`.
const MAX_DELTA_INLINE_BYTES: usize = 12 * 1024 * 1024;
/// Largest delta read back. Versions before 1.6.5 pushed any size in one delta.
const MAX_PULLED_DELTA_BYTES: usize = 256 * 1024 * 1024;
const MAX_SEQ_CONFLICT_RETRIES: usize = 2;

static CLOUD_SYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Wakes the running round; `CLOUD_SYNC_CANCEL_ROUND` makes a cancel that
/// arrives before the round reaches its wait target only that round.
static CLOUD_SYNC_CANCEL: tokio::sync::Notify = tokio::sync::Notify::const_new();
static CLOUD_SYNC_CANCEL_ROUND: StdMutex<Option<String>> = StdMutex::new(None);
static CLOUD_AUTH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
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
    start_device_login_with_client(api_origin, device_name, platform, client).await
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

pub async fn poll_device_login(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    device_code: &str,
) -> Result<Option<CloudCredentials>, AppError> {
    let client = crate::http::client().map_err(AppError::network)?;
    poll_device_login_with_client(data_dir, store, api_origin, device_code, client).await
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

    if status.as_u16() == 428 {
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

async fn ensure_valid_creds_with_client(
    data_dir: &Path,
    api_origin: &str,
    client: &reqwest::Client,
) -> Result<CloudCredentials, AppError> {
    let _auth_guard = CLOUD_AUTH_LOCK.lock().await;
    let creds = cloud_keystore::load_credentials(data_dir)?.ok_or_else(|| {
        AppError::new(
            ErrorKind::Unauthorized,
            "not signed in to Theorem Cloud Sync",
        )
    })?;
    if creds.expires_at_ms > now_ms() + 60_000 {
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

/// The key epoch the server has for this account; 0 when sync was never set up.
async fn fetch_server_key_epoch(
    api_origin: &str,
    creds: &CloudCredentials,
    client: &reqwest::Client,
) -> Result<u32, AppError> {
    let resp = client
        .get(format!("{api_origin}/v1/me"))
        .bearer_auth(&creds.access_token)
        .timeout(ACCOUNT_PROFILE_TIMEOUT)
        .send()
        .await
        .map_err(|e| AppError::network(format!("fetch account failed: {e}")))?;
    let status = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    let profile: AccountProfile = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid account response: {e}")))?;
    Ok(profile.key_epoch.unwrap_or(0))
}

/// Brings the recorded key epoch in line with the server's, so an account set
/// up on another device is offered as locked and not as new.
fn apply_server_key_epoch(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    uid: &str,
    server_epoch: u32,
) -> Result<(), AppError> {
    let local_epoch = store.with_connection(load_cloud_state)?.map_or(0, |s| s.3);
    if server_epoch == local_epoch {
        return Ok(());
    }
    // Never lower the recorded epoch: a lower server value is stale, whether
    // or not the local key is still present.
    if server_epoch < local_epoch {
        return Ok(());
    }
    if cloud_keystore::load_dek(data_dir)?.is_some() {
        // Epoch 0 next to a key was left by sign-ins before 1.6.5; the next
        // round checks the key against the server's envelope and records it.
        if local_epoch == 0 {
            return Ok(());
        }
        cloud_keystore::clear_dek(data_dir);
    }
    store.with_connection(|conn| adopt_key_epoch(conn, uid, api_origin, server_epoch))
}

/// [`cloud_status_in`] after asking the server for the key epoch. Offline, or
/// while a round runs (which checks the epoch itself), it is the local status.
pub async fn refreshed_cloud_status_in(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
) -> Result<CloudStatus, AppError> {
    let local = cloud_status_in(data_dir, store)?;
    if !local.signed_in {
        return Ok(local);
    }
    let client = crate::http::client().map_err(AppError::network)?;
    let fetched = async {
        let creds = ensure_valid_creds_with_client(data_dir, api_origin, client).await?;
        let epoch = fetch_server_key_epoch(api_origin, &creds, client).await?;
        Ok::<_, AppError>((creds.uid, epoch))
    }
    .await;
    match fetched {
        Ok((uid, server_epoch)) => {
            if let Ok(_guard) = CLOUD_SYNC_LOCK.try_lock() {
                apply_server_key_epoch(data_dir, store, api_origin, &uid, server_epoch)?;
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
    redeem_coupon_with_client(data_dir, api_origin, code, client).await
}

async fn redeem_coupon_with_client(
    data_dir: &Path,
    api_origin: &str,
    code: &str,
    client: &reqwest::Client,
) -> Result<serde_json::Value, AppError> {
    let creds = ensure_valid_creds_with_client(data_dir, api_origin, client).await?;
    let resp = client
        .post(format!("{api_origin}/v1/me/coupons/redeem"))
        .bearer_auth(&creds.access_token)
        .timeout(CLOUD_REQUEST_TIMEOUT)
        .json(&serde_json::json!({ "code": code.trim() }))
        .send()
        .await
        .map_err(|e| AppError::network(format!("redeem coupon failed: {e}")))?;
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
        client,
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
    let creds = ensure_valid_creds_with_client(data_dir, api_origin, client).await?;
    let target_epoch = if reset_existing {
        // The epoch recorded here may be older than another device's reset.
        fetch_server_key_epoch(api_origin, &creds, client)
            .await?
            .saturating_add(1)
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
    let wrapped_dek = cloud_crypto::wrap_dek(&dek, &kek, &creds.uid, target_epoch)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let key_check_tag =
        cloud_crypto::compute_key_check_tag(&subkeys.key_check_key, &creds.uid, target_epoch)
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
    let resp = client
        .post(format!("{api_origin}{path}"))
        .bearer_auth(&creds.access_token)
        .timeout(CLOUD_REQUEST_TIMEOUT)
        .json(&envelope)
        .send()
        .await
        .map_err(|e| AppError::network(format!("sync key setup failed: {e}")))?;
    let status = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !reset_existing && status == reqwest::StatusCode::CONFLICT {
        // Set up on another device since this one last looked.
        match fetch_server_key_epoch(api_origin, &creds, client).await {
            Ok(epoch) => apply_server_key_epoch(data_dir, store, api_origin, &creds.uid, epoch)?,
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
            &creds.uid,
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
        client,
    )
    .await
}

async fn fetch_sync_key_envelope(
    api_origin: &str,
    creds: &CloudCredentials,
    client: &reqwest::Client,
) -> Result<SyncKeyEnvelope, AppError> {
    let resp = client
        .get(format!("{api_origin}/v1/sync/key"))
        .bearer_auth(&creds.access_token)
        .timeout(CLOUD_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|e| AppError::network(format!("fetch sync key failed: {e}")))?;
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
    let creds = ensure_valid_creds_with_client(data_dir, api_origin, client).await?;
    let env = fetch_sync_key_envelope(api_origin, &creds, client).await?;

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
        cloud_crypto::unwrap_dek(&env.wrapped_dek_b64, &kek, &creds.uid, env.key_epoch)
            .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?
    } else {
        return Err(AppError::invalid_input(
            "provide either passphrase or recoveryWords",
        ));
    };

    if !key_opens_envelope(&dek, &creds.uid, &env)? {
        return Err(AppError::new(
            ErrorKind::Crypto,
            "sync key verification tag mismatch (wrong key or passphrase)",
        ));
    }

    cloud_keystore::save_dek(data_dir, &dek)?;
    store.with_connection(|conn| {
        let (epoch, last_seq) = load_cloud_state(conn)?.map_or((0, 0), |s| (s.3, s.4));
        if epoch != env.key_epoch {
            return adopt_key_epoch(conn, &creds.uid, api_origin, env.key_epoch);
        }
        store_cloud_state(
            conn,
            &creds.uid,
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

/// Splits changed entries into deltas of at most `max_inline` inline bytes.
/// Entries stored as separate objects only count with their key. Always
/// returns at least one (possibly empty) delta, for a push of deletions only.
fn split_into_deltas(
    changed: Vec<(String, String, String)>,
    max_inline: usize,
) -> Vec<Vec<(String, String, String)>> {
    let mut deltas = vec![Vec::new()];
    let mut size = 0;
    for entry in changed {
        let inline = if entry.1.len() > EXTERNAL_OBJECT_THRESHOLD_BYTES {
            0
        } else {
            entry.1.len()
        };
        let entry_size = entry.0.len() + inline;
        if size > 0 && size + entry_size > max_inline {
            deltas.push(Vec::new());
            size = 0;
        }
        size += entry_size;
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

/// The markers of the entries this device holds exactly as it pulled them:
/// the cloud has these, so they are not uploaded again.
fn markers_of_pulled_entries(
    candidates: &[ProvisionCandidate],
    pulled: &HashMap<String, String>,
) -> Vec<(String, String)> {
    let same = |a: &str, b: &str| {
        a == b
            || matches!(
                (
                    serde_json::from_str::<serde_json::Value>(a),
                    serde_json::from_str::<serde_json::Value>(b),
                ),
                (Ok(a), Ok(b)) if a == b
            )
    };
    candidates
        .iter()
        .filter(|c| {
            pulled
                .get(&c.key)
                .is_some_and(|value| same(value, &c.value))
        })
        .map(|c| (c.key.clone(), c.marker.clone()))
        .collect()
}

/// The deletions of books and annotations made on this device, as merge
/// entries. Another device may still upload an item it does not know is gone.
fn local_deletions(conn: &Connection) -> rusqlite::Result<Vec<(String, String)>> {
    Ok(collect_sqlite_tombstones_inner(conn)?
        .into_iter()
        .filter(|t| matches!(t.entity_type.as_str(), "book" | "annotation"))
        .map(|t| {
            (
                format!("tomb:{}:{}", t.entity_type, t.entity_id),
                t.raw_json,
            )
        })
        .collect())
}

pub async fn run_cloud_sync_round_in(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
) -> Result<CloudSyncReport, AppError> {
    let api_client = crate::http::client().map_err(AppError::network)?;
    let r2_client = crate::http::direct_object_client().map_err(AppError::network)?;
    run_cloud_sync_round_with_clients(data_dir, store, api_origin, api_client, r2_client).await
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
async fn run_cancellable_round(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
    progress: ProgressSink<'_>,
    cancel: RoundCancel<'_>,
) -> Result<CloudSyncOutcome, AppError> {
    let mut report = CloudSyncReport::default();
    let ended = tokio::select! {
        biased;
        () = wait_for_cancel(cancel.notify, cancel.round_id) => None,
        res = cloud_sync_round(
            data_dir, store, api_origin, api_client, r2_client, progress, &mut report,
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
async fn cloud_sync_round(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
    progress: ProgressSink<'_>,
    report: &mut CloudSyncReport,
) -> Result<(), AppError> {
    report_phase(progress, CloudSyncPhase::Connecting);
    let _sync_guard = CLOUD_SYNC_LOCK.lock().await;
    let creds = ensure_valid_creds_with_client(data_dir, api_origin, api_client).await?;
    let dek = cloud_keystore::load_dek(data_dir)?.ok_or_else(|| {
        AppError::new(
            ErrorKind::Crypto,
            "Cloud Sync key is locked; unlock with your passphrase or recovery key first",
        )
    })?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;

    let state = store.with_connection(load_cloud_state)?;
    let (mut last_cloud_seq, mut local_key_epoch) = match state {
        Some((uid, _, _, epoch, seq, _)) if uid == creds.uid => (seq, epoch),
        _ => (0, 0),
    };

    report.last_cloud_seq = last_cloud_seq;

    'attempts: for attempt in 0..=MAX_SEQ_CONFLICT_RETRIES {
        // 1. Paginate unseen deltas since `last_cloud_seq`.
        let mut pull_since = last_cloud_seq;
        let mut merged_batch: HashMap<String, String> = HashMap::new();
        let mut pulled_markers: Vec<DeletedMarkerWire> = Vec::new();
        let mut latest_server_seq;
        let mut key_epoch;

        loop {
            let pull_resp = api_client
                .get(format!(
                    "{api_origin}/v1/sync/pull?since={pull_since}&limit=100"
                ))
                .bearer_auth(&creds.access_token)
                .timeout(CLOUD_REQUEST_TIMEOUT)
                .send()
                .await
                .map_err(|e| AppError::network(format!("cloud pull failed: {e}")))?;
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

            // Without a recorded epoch (sign-ins before 1.6.5 lost it) only the
            // server's envelope tells whether the held key is still the current one.
            let key_outdated = if local_key_epoch > 0 {
                pull.key_epoch > local_key_epoch
            } else {
                pull.key_epoch > 0 && {
                    let env = fetch_sync_key_envelope(api_origin, &creds, api_client).await?;
                    !key_opens_envelope(&dek, &creds.uid, &env)?
                }
            };
            if key_outdated {
                cloud_keystore::clear_dek(data_dir);
                let _ = store.with_connection(|conn| {
                    adopt_key_epoch(conn, &creds.uid, api_origin, pull.key_epoch)
                });
                return Err(AppError::new(
                    ErrorKind::Conflict,
                    "Sync key was reset on another device; unlock with your new passphrase or backup words",
                ));
            }
            local_key_epoch = key_epoch;

            if pull.checkpoint_download_url.is_some() {
                return Err(AppError::network(
                    "Cloud history was compacted into a checkpoint; reset and re-sync from your primary device to pull the full snapshot",
                ));
            }

            let expected_deltas = report.pulled_deltas + pull.deltas.len();
            for delta in &pull.deltas {
                progress(CloudSyncProgress {
                    phase: CloudSyncPhase::Pulling,
                    done: report.pulled_deltas + 1,
                    total: expected_deltas,
                });
                let dl_resp = r2_client
                    .get(&delta.download_url)
                    .timeout(OBJECT_TRANSFER_TIMEOUT)
                    .send()
                    .await
                    .map_err(|e| {
                        AppError::network(format!("download delta seq {}: {e}", delta.seq))
                    })?;
                let dl_status = dl_resp.status();
                let ct = crate::http::read_response_bytes_bounded(dl_resp, MAX_DELTA_PAYLOAD_BYTES)
                    .await
                    .map_err(AppError::network)?;
                if !dl_status.is_success() {
                    return Err(map_http_error(dl_status, &ct));
                }
                let compressed = cloud_crypto::decrypt_delta_payload(
                    &subkeys.batch_key,
                    &creds.uid,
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
                    let url_resp = api_client
                        .get(format!("{api_origin}/v1/sync/objects/{obj_hmac}"))
                        .bearer_auth(&creds.access_token)
                        .timeout(CLOUD_REQUEST_TIMEOUT)
                        .send()
                        .await
                        .map_err(|e| {
                            AppError::network(format!("fetch object URL {entry_key}: {e}"))
                        })?;
                    let url_status = url_resp.status();
                    if is_gone(url_status) {
                        log::warn!("[cloud-sync] {entry_key} is no longer in the cloud");
                        continue;
                    }
                    let url_bytes = crate::http::read_response_bytes_bounded(url_resp, 64 * 1024)
                        .await
                        .map_err(AppError::network)?;
                    if !url_status.is_success() {
                        return Err(map_http_error(url_status, &url_bytes));
                    }
                    let obj_dl: ObjectDownloadResponse = serde_json::from_slice(&url_bytes)
                        .map_err(|e| {
                            AppError::network(format!("invalid object download URL: {e}"))
                        })?;
                    let obj_resp = r2_client
                        .get(&obj_dl.download_url)
                        .timeout(OBJECT_TRANSFER_TIMEOUT)
                        .send()
                        .await
                        .map_err(|e| {
                            AppError::network(format!("download object {entry_key}: {e}"))
                        })?;
                    let obj_status = obj_resp.status();
                    if is_gone(obj_status) {
                        log::warn!("[cloud-sync] {entry_key} is no longer in the cloud");
                        continue;
                    }
                    let obj_ct =
                        crate::http::read_response_bytes_bounded(obj_resp, MAX_DELTA_PAYLOAD_BYTES)
                            .await
                            .map_err(AppError::network)?;
                    if !obj_status.is_success() {
                        return Err(AppError::network(format!(
                            "download object {entry_key}: HTTP {}",
                            obj_status.as_u16()
                        )));
                    }
                    let plain = cloud_crypto::decrypt_external_object(
                        &subkeys.batch_key,
                        &creds.uid,
                        pull.key_epoch,
                        &obj_hmac,
                        &obj_ct,
                    )
                    .ok()
                    .and_then(|plain| String::from_utf8(plain).ok());
                    match plain {
                        Some(value) => {
                            merged_batch.insert(entry_key, value);
                        }
                        // Damaged where it is stored: another try reads the same bytes.
                        None => log::warn!("[cloud-sync] {entry_key} cannot be decrypted"),
                    }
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
            store.with_connection(|conn| {
                for (key, value) in local_deletions(conn)? {
                    merged_batch.entry(key).or_insert(value);
                }
                sqlite_merge_sync_entries_with_dir(conn, merged_batch, Some(data_dir))?;
                Ok(())
            })?;
            report.merged_entries += pulled.len();
            report.pulled_entries.extend(pulled);
        }
        last_cloud_seq = latest_server_seq;
        report.last_cloud_seq = last_cloud_seq;
        // Persist pulled seq & key_epoch immediately so a later push error doesn't lose pull progress.
        let _ = store.with_connection(|conn| {
            store_cloud_state(
                conn,
                &creds.uid,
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
            store,
            api_origin,
            api_client,
            r2_client,
            &creds,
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
            api_origin,
            api_client,
            r2_client,
            &creds,
            &subkeys,
            key_epoch,
            &mut last_cloud_seq,
            report,
            progress,
        )
        .await;
        break;
    }

    let now_iso = theorem_sync_core::sync_crypto::now_iso8601();
    store.with_connection(|conn| {
        store_cloud_state(
            conn,
            &creds.uid,
            None,
            api_origin,
            load_cloud_state(conn)?.map(|s| s.3).unwrap_or(1).max(1),
            last_cloud_seq,
            Some(&now_iso),
        )
    })?;
    Ok(())
}

enum PushOutcome {
    Done,
    SeqConflict,
}

#[allow(clippy::too_many_arguments)]
async fn push_local_delta(
    store: &DataStore,
    api_origin: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
    creds: &CloudCredentials,
    subkeys: &theorem_sync_core::cloud_crypto::CloudSubkeys,
    key_epoch: u32,
    last_cloud_seq: &mut u64,
    report: &mut CloudSyncReport,
    progress: ProgressSink<'_>,
    retry_on_conflict: bool,
) -> Result<PushOutcome, AppError> {
    let (candidates, known_hashes, tombstones, existing_deleted_by_hmac) =
        store.with_connection(|conn| {
            let c = collect_sqlite_sync_entries_inner(conn, false)?;
            let pulled = markers_of_pulled_entries(&c, &report.pulled_entries);
            save_cloud_provision_hashes_inner(conn, &pulled)?;
            let h = load_cloud_provision_hashes_inner(conn)?;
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
        })?;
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
        let mut ext_ciphertexts: Vec<(String, String, Vec<u8>)> = Vec::new();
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
                    &creds.uid,
                    key_epoch,
                    &obj_hmac,
                    value.as_bytes(),
                )
                .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
                obj_specs.push(ObjectUploadSpec {
                    obj_hmac: obj_hmac.clone(),
                    size_bytes: u64::try_from(obj_ct.len()).unwrap_or(0),
                });
                external_objects.insert(key.clone(), obj_hmac.clone());
                ext_ciphertexts.push((key, obj_hmac, obj_ct));
            } else {
                inline_entries.insert(key, value);
            }
        }

        let envelope = DeltaEnvelopePayload {
            format_version: 1,
            protocol: sync_protocol::SYNC_PROTOCOL,
            uid: creds.uid.clone(),
            device_id: creds.device_id.clone(),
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
            &creds.uid,
            key_epoch,
            &creds.device_id,
            &compressed,
        )
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;

        let prep_resp = api_client
            .post(format!("{api_origin}/v1/sync/push/prepare"))
            .bearer_auth(&creds.access_token)
            .timeout(CLOUD_REQUEST_TIMEOUT)
            .json(&serde_json::json!({
                "keyEpoch": key_epoch,
                "deltaSizeBytes": delta_ct.len(),
                "objects": obj_specs,
            }))
            .send()
            .await
            .map_err(|e| AppError::network(format!("push prepare failed: {e}")))?;
        let prep_status = prep_resp.status();
        let prep_bytes = crate::http::read_response_bytes_bounded(prep_resp, 1024 * 1024)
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
                ext_ciphertexts
                    .iter()
                    .find(|(_, hmac, _)| target.key.contains(hmac))
                    .map(|(_, _, ct)| (target.upload_url.clone(), ct.clone()))
            })
            .collect();
        let total_objects = upload_jobs.len();
        if total_objects > 0 {
            use futures::StreamExt;
            let mut completed_objects = 0usize;
            let mut stream = futures::stream::iter(upload_jobs.into_iter().map(|(url, ct)| {
                let r2_client = r2_client.clone();
                async move {
                    let put = r2_client
                        .put(&url)
                        .header("content-length", ct.len().to_string())
                        .timeout(OBJECT_TRANSFER_TIMEOUT)
                        .body(ct)
                        .send()
                        .await
                        .map_err(|e| AppError::network(format!("object upload failed: {e}")))?;
                    if !put.status().is_success() {
                        return Err(AppError::network(format!(
                            "R2 object PUT returned HTTP {}",
                            put.status().as_u16()
                        )));
                    }
                    Ok::<(), AppError>(())
                }
            }))
            .buffer_unordered(6);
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
        let delta_put = r2_client
            .put(&prep.delta_target.upload_url)
            .header("content-length", delta_ct.len().to_string())
            .timeout(OBJECT_TRANSFER_TIMEOUT)
            .body(delta_ct)
            .send()
            .await
            .map_err(|e| AppError::network(format!("delta upload failed: {e}")))?;
        if !delta_put.status().is_success() {
            return Err(AppError::network(format!(
                "R2 delta PUT returned HTTP {}",
                delta_put.status().as_u16()
            )));
        }

        let commit_resp = api_client
            .post(format!("{api_origin}/v1/sync/push/commit"))
            .bearer_auth(&creds.access_token)
            .timeout(CLOUD_REQUEST_TIMEOUT)
            .json(&serde_json::json!({
                    "reservationId": prep.reservation_id,
                    "keyEpoch": key_epoch,
                "baseSeq": *last_cloud_seq,
                "deletedMarkers": deleted_markers,
            }))
            .send()
            .await
            .map_err(|e| AppError::network(format!("push commit failed: {e}")))?;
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
    api_origin: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
    creds: &CloudCredentials,
    subkeys: &theorem_sync_core::cloud_crypto::CloudSubkeys,
    key_epoch: u32,
    last_cloud_seq: &mut u64,
    report: &mut CloudSyncReport,
    progress: ProgressSink<'_>,
) {
    let pending: Vec<(String, String)> = match store.with_connection(|conn| {
        let mut stmt = conn.prepare(
            "SELECT bm.book_id, bm.metadata_json
             FROM book_metadata bm
             LEFT JOIN cloud_blob_state cbs ON cbs.book_id = bm.book_id
             WHERE cbs.book_id IS NULL OR cbs.remote_status != 'ready'",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }) {
        Ok(v) => v,
        Err(e) => {
            log::warn!("[cloud-sync] failed to scan books for blob upload: {e}");
            return;
        }
    };

    let mut uploads = Vec::new();
    for (book_id, meta_json) in pending {
        let meta: serde_json::Value = match serde_json::from_str(&meta_json) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if meta.get("syncedWithoutFile").and_then(|v| v.as_bool()) == Some(true) {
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
        if let Ok(meta_fs) = std::fs::metadata(&file_path) {
            if meta_fs.len() > 60 * 1024 * 1024 {
                log::info!(
                    "[cloud-sync] skipping blob upload for {book_id} (size {} exceeds 60 MiB gateway limit)",
                    meta_fs.len()
                );
                continue;
            }
        }
        uploads.push((book_id, meta_json, file_path));
    }

    let total = uploads.len();
    let mut network_failures = 0;
    let mut uploaded_since_flush = 0usize;
    const BLOB_METADATA_FLUSH_INTERVAL: usize = 10;
    for (index, (book_id, meta_json, file_path)) in uploads.into_iter().enumerate() {
        progress(CloudSyncProgress {
            phase: CloudSyncPhase::UploadingBooks,
            done: index + 1,
            total,
        });
        match upload_book_blob_with_clients(
            data_dir, store, api_origin, &book_id, &file_path, api_client, r2_client,
        )
        .await
        {
            Ok(()) => {
                network_failures = 0;
                uploaded_since_flush += 1;
                let _ = store.with_connection(|conn| {
                    let blob_hash: Option<String> = conn
                        .query_row(
                            "SELECT blob_hash FROM cloud_blob_state WHERE book_id = ?1",
                            params![&book_id],
                            |row| row.get(0),
                        )
                        .optional()?;
                    if let Some(hash) = blob_hash {
                        if let Some(mut obj) = serde_json::from_str::<serde_json::Value>(&meta_json)
                            .ok()
                            .filter(|v| v.is_object())
                        {
                            if obj.get("blobHash").and_then(|v| v.as_str()) != Some(hash.as_str()) {
                                obj["blobHash"] = serde_json::Value::String(hash);
                                sqlite_save_book_metadata_inner(conn, &book_id, &obj.to_string())?;
                            }
                        }
                    }
                    Ok(())
                });
                if uploaded_since_flush >= BLOB_METADATA_FLUSH_INTERVAL {
                    uploaded_since_flush = 0;
                    let _ = push_local_delta(
                        store,
                        api_origin,
                        api_client,
                        r2_client,
                        creds,
                        subkeys,
                        key_epoch,
                        last_cloud_seq,
                        report,
                        progress,
                        false,
                    )
                    .await;
                }
            }
            Err(e) if e.kind() == ErrorKind::QuotaExceeded => {
                log::info!("[cloud-sync] blob storage quota reached; skipping remaining uploads");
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
    if uploaded_since_flush > 0 {
        let _ = push_local_delta(
            store,
            api_origin,
            api_client,
            r2_client,
            creds,
            subkeys,
            key_epoch,
            last_cloud_seq,
            report,
            progress,
            false,
        )
        .await;
    }
}

/// Streams and encrypts a personal book file in bounded `2 MiB` AEAD chunks and
/// uploads it directly to R2. Returning `QuotaExceeded` never affects metadata sync.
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
        data_dir, store, api_origin, book_id, file_path, api_client, r2_client,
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
    let creds = ensure_valid_creds_with_client(data_dir, api_origin, api_client).await?;
    let dek = cloud_keystore::load_dek(data_dir)?
        .ok_or_else(|| AppError::new(ErrorKind::Crypto, "Cloud Sync key is locked"))?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let key_epoch = store
        .with_connection(load_cloud_state)?
        .map(|s| s.3)
        .unwrap_or(1)
        .max(1);

    let raw = std::fs::read(file_path).map_err(|e| AppError::io(format!("read book file: {e}")))?;
    let sha: [u8; 32] = Sha256::digest(&raw).into();
    let blob_hmac = cloud_crypto::blinded_blob_hmac(&subkeys.index_key, &sha)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;

    let mut encrypted = Vec::new();
    let chunks: Vec<&[u8]> = if raw.is_empty() {
        vec![&[][..]]
    } else {
        raw.chunks(cloud_crypto::DEFAULT_BLOB_CHUNK_BYTES).collect()
    };
    let total_chunks = chunks.len();
    for (idx, chunk) in chunks.into_iter().enumerate() {
        let is_final = idx + 1 == total_chunks;
        let ct = cloud_crypto::encrypt_blob_chunk(
            &subkeys.blob_key,
            &creds.uid,
            key_epoch,
            &blob_hmac,
            idx as u64,
            is_final,
            chunk,
        )
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
        let chunk_len = u32::try_from(ct.len())
            .map_err(|_| AppError::internal("encrypted chunk exceeded u32"))?;
        encrypted.extend_from_slice(&chunk_len.to_le_bytes());
        encrypted.extend_from_slice(&ct);
    }

    let prep_resp = api_client
        .post(format!("{api_origin}/v1/sync/blobs/prepare"))
        .bearer_auth(&creds.access_token)
        .timeout(CLOUD_REQUEST_TIMEOUT)
        .json(&serde_json::json!({
            "keyEpoch": key_epoch,
            "blobHmac": blob_hmac,
            "sizeBytes": encrypted.len(),
        }))
        .send()
        .await
        .map_err(|e| AppError::network(format!("blob prepare failed: {e}")))?;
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
        let put = r2_client
            .put(&target.upload_url)
            .header("content-length", encrypted.len().to_string())
            .timeout(OBJECT_TRANSFER_TIMEOUT)
            .body(encrypted.clone())
            .send()
            .await
            .map_err(|e| AppError::network(format!("blob upload failed: {e}")))?;
        if !put.status().is_success() {
            return Err(AppError::network(format!(
                "R2 blob PUT returned HTTP {}",
                put.status().as_u16()
            )));
        }

        let commit = api_client
            .post(format!("{api_origin}/v1/sync/blobs/commit"))
            .bearer_auth(&creds.access_token)
            .timeout(CLOUD_REQUEST_TIMEOUT)
            .json(&serde_json::json!({
                "reservationId": reservation_id,
                "keyEpoch": key_epoch,
                "blobHmac": blob_hmac,
            }))
            .send()
            .await
            .map_err(|e| AppError::network(format!("blob commit failed: {e}")))?;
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
        conn.execute(
            "INSERT INTO cloud_blob_state (book_id, blob_hash, blob_hmac, remote_status, size_bytes, updated_at)
             VALUES (?1, ?2, ?3, 'ready', ?4, unixepoch())
             ON CONFLICT(book_id) DO UPDATE SET
                 blob_hash = excluded.blob_hash,
                 blob_hmac = excluded.blob_hmac,
                 remote_status = 'ready',
                 size_bytes = excluded.size_bytes,
                 updated_at = unixepoch()",
            params![book_id, blob_hash_hex, blob_hmac, raw.len() as i64],
        )?;
        Ok(())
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
        data_dir, store, api_origin, blob_hmac, dest_path, api_client, r2_client,
    )
    .await
}

async fn download_book_blob_with_clients(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    blob_hmac: &str,
    dest_path: &Path,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
) -> Result<(), AppError> {
    let creds = ensure_valid_creds_with_client(data_dir, api_origin, api_client).await?;
    let dek = cloud_keystore::load_dek(data_dir)?
        .ok_or_else(|| AppError::new(ErrorKind::Crypto, "Cloud Sync key is locked"))?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let key_epoch = store
        .with_connection(load_cloud_state)?
        .map(|s| s.3)
        .unwrap_or(1)
        .max(1);

    let resp = api_client
        .get(format!("{api_origin}/v1/sync/blobs/{blob_hmac}"))
        .bearer_auth(&creds.access_token)
        .timeout(CLOUD_REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|e| AppError::network(format!("blob download URL failed: {e}")))?;
    let st = resp.status();
    let bytes = crate::http::read_response_bytes_bounded(resp, 64 * 1024)
        .await
        .map_err(AppError::network)?;
    if !st.is_success() {
        return Err(map_http_error(st, &bytes));
    }
    let dl: BlobDownloadResponse = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid blob download response: {e}")))?;

    let r2_resp = r2_client
        .get(&dl.download_url)
        .timeout(OBJECT_TRANSFER_TIMEOUT)
        .send()
        .await
        .map_err(|e| AppError::network(format!("R2 blob download failed: {e}")))?;
    if !r2_resp.status().is_success() {
        return Err(AppError::network(format!(
            "R2 blob GET returned HTTP {}",
            r2_resp.status().as_u16()
        )));
    }
    let encrypted = crate::http::read_response_bytes_bounded(r2_resp, 256 * 1024 * 1024)
        .await
        .map_err(AppError::network)?;
    if encrypted.is_empty() {
        return Err(AppError::new(
            ErrorKind::Crypto,
            "empty encrypted book blob",
        ));
    }

    let mut plain = Vec::new();
    let mut cursor = 0usize;
    let mut chunk_idx = 0_u64;
    while cursor < encrypted.len() {
        if cursor + 4 > encrypted.len() {
            return Err(AppError::new(ErrorKind::Crypto, "truncated chunk header"));
        }
        let len = u32::from_le_bytes(
            encrypted[cursor..cursor + 4]
                .try_into()
                .map_err(|_| AppError::new(ErrorKind::Crypto, "invalid chunk header"))?,
        ) as usize;
        cursor += 4;
        if cursor + len > encrypted.len() {
            return Err(AppError::new(ErrorKind::Crypto, "truncated chunk body"));
        }
        let is_final = cursor + len == encrypted.len();
        let dec = cloud_crypto::decrypt_blob_chunk(
            &subkeys.blob_key,
            &creds.uid,
            key_epoch,
            blob_hmac,
            chunk_idx,
            is_final,
            &encrypted[cursor..cursor + len],
        )
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
        plain.extend_from_slice(&dec);
        cursor += len;
        chunk_idx += 1;
    }

    if let Some(parent) = dest_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(dest_path, &plain).map_err(|e| AppError::io(format!("write book: {e}")))?;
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
        return Ok(refreshed_cloud_status_in(&dir, &store, &resolve_api_origin()).await?);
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
    let outcome = run_cancellable_round(
        &dir,
        &store,
        &resolve_api_origin(),
        api_client,
        r2_client,
        &progress,
        RoundCancel {
            notify: &CLOUD_SYNC_CANCEL,
            round_id: round_id.as_deref(),
        },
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

/// Downloads an encrypted book blob by `book_id` into `book-cache/{id}.book`,
/// derives `blob_hmac` from the book's `blobHash` + `index_key`, and registers
/// the materialized file in SQLite. Returns the local file path.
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
        let Ok(client) = crate::http::client() else {
            return;
        };
        let mut backoff_ms: u64 = 1_000;
        loop {
            if *rx.borrow() {
                break;
            }
            let creds = match ensure_valid_creds_with_client(&dir, &api_origin, client).await {
                Ok(c) => c,
                Err(e) if matches!(e.kind(), ErrorKind::Unauthorized | ErrorKind::Forbidden) => {
                    break;
                }
                Err(_) => {
                    let jitter = now_ms().unsigned_abs() % 500;
                    tokio::select! {
                        _ = rx.changed() => break,
                        _ = tokio::time::sleep(Duration::from_millis(backoff_ms + jitter)) => {}
                    }
                    backoff_ms = std::cmp::min(backoff_ms * 2, 60_000);
                    continue;
                }
            };
            let since_seq = store
                .with_connection(load_cloud_state)
                .ok()
                .flatten()
                .map(|s| s.4)
                .unwrap_or(0);

            let req = client
                .get(format!("{api_origin}/v1/sync/events?sinceSeq={since_seq}"))
                .bearer_auth(&creds.access_token)
                .header("accept", "text/event-stream");

            let resp = tokio::select! {
                _ = rx.changed() => break,
                r = req.send() => r,
            };

            match resp {
                Ok(mut r) if r.status().is_success() => {
                    backoff_ms = 1_000;
                    let mut buf = String::new();
                    loop {
                        let chunk = tokio::select! {
                            _ = rx.changed() => break,
                            c = r.chunk() => c,
                        };
                        match chunk {
                            Ok(Some(bytes)) => {
                                buf.push_str(&String::from_utf8_lossy(&bytes));
                                while let Some(pos) = buf.find('\n') {
                                    let line = buf[..pos].trim().to_string();
                                    buf.drain(..=pos);
                                    if let Some(data) = line.strip_prefix("data:") {
                                        let data = data.trim();
                                        let seq = data.parse::<u64>().ok().or_else(|| {
                                            serde_json::from_str::<serde_json::Value>(data)
                                                .ok()
                                                .and_then(|v| v.get("seq").and_then(|s| s.as_u64()))
                                        });
                                        if let Some(seq) = seq {
                                            let known_seq = store
                                                .with_connection(load_cloud_state)
                                                .ok()
                                                .flatten()
                                                .map(|s| s.4)
                                                .unwrap_or(since_seq);
                                            if seq > known_seq {
                                                let _ = app.emit(
                                                    "cloud-sync-seq-advanced",
                                                    serde_json::json!({ "seq": seq }),
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                            Ok(None) | Err(_) => break,
                        }
                    }
                }
                Ok(r) if matches!(r.status().as_u16(), 404 | 405 | 501) => {
                    // Server SSE endpoint not deployed yet; stop quietly.
                    break;
                }
                Ok(_) | Err(_) => {}
            }

            if *rx.borrow() {
                break;
            }
            let jitter = now_ms().unsigned_abs() % 500;
            tokio::select! {
                _ = rx.changed() => break,
                _ = tokio::time::sleep(Duration::from_millis(backoff_ms + jitter)) => {}
            }
            backoff_ms = std::cmp::min(backoff_ms * 2, 60_000);
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn cloud_download_book(
    app: tauri::AppHandle,
    book_id: String,
) -> Result<String, StructuredAppError> {
    let (dir, store) = app_store(&app)?;
    let dek = cloud_keystore::load_dek(&dir)?
        .ok_or_else(|| AppError::new(ErrorKind::Crypto, "Cloud Sync key is locked"))?;
    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;

    let blob_hmac = store.with_connection(|conn| {
        if let Some(meta_json) = sqlite_get_book_metadata_inner(conn, &book_id)? {
            if let Ok(meta) = serde_json::from_str::<serde_json::Value>(&meta_json) {
                if let Some(hash_hex) = meta
                    .get("blobHash")
                    .or_else(|| meta.get("contentHash"))
                    .and_then(|v| v.as_str())
                {
                    if let Ok(raw_hash) = hex::decode(hash_hex) {
                        if raw_hash.len() == 32 {
                            let mut sha = [0u8; 32];
                            sha.copy_from_slice(&raw_hash);
                            if let Ok(hmac) =
                                cloud_crypto::blinded_blob_hmac(&subkeys.index_key, &sha)
                            {
                                return Ok(Some(hmac));
                            }
                        }
                    }
                }
            }
        }
        conn.query_row(
            "SELECT blob_hmac FROM cloud_blob_state WHERE book_id = ?1",
            params![&book_id],
            |row| row.get(0),
        )
        .optional()
    })?;

    let blob_hmac = blob_hmac.ok_or_else(|| {
        AppError::new(
            ErrorKind::NotFound,
            format!("no cloud blob hash recorded for book {book_id}"),
        )
    })?;

    let dest = materialized_book_path_in_dir(&dir, &book_id);
    download_book_blob_in(&dir, &store, &resolve_api_origin(), &blob_hmac, &dest).await?;
    store.with_connection(|conn| sqlite_register_materialized_book_inner(conn, &book_id))?;
    Ok(dest.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::sqlite_set_kv_inner;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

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
    ) -> Option<(String, String, String, Vec<u8>)> {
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
        // Test tokens name their device: "tok_dev_b" and "tok_b" are "dev_b".
        let mut device_id = "dev_a".to_string();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-length") {
                    content_length = v.trim().parse().unwrap_or(0);
                } else if k.trim().eq_ignore_ascii_case("authorization") {
                    if let Some(name) = v.trim().strip_prefix("Bearer tok_") {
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
        Some((method, path, device_id, body))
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
                    let Some((method, path, device_id, body)) =
                        read_http_request(&mut stream).await
                    else {
                        return;
                    };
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
                            });
                            (200, "application/json", serde_json::to_vec(&resp).unwrap())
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
                        ("POST", "/v1/sync/push/prepare") => {
                            let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                            let delta_key =
                                format!("delta_{}", state.lock().unwrap().deltas.len() + 1);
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
                            let next_seq = (guard.deltas.len() as u64) + 1;
                            guard.deltas.push((next_seq, device_id, ct));
                            guard.deleted_markers.extend(markers);
                            let resp = serde_json::json!({
                                "seq": next_seq,
                                "keyEpoch": guard.key_epoch().unwrap_or(1),
                                "serverTimeMs": 1_700_000_000_000_i64,
                            });
                            (200, "application/json", serde_json::to_vec(&resp).unwrap())
                        }
                        ("GET", p) if p.starts_with("/v1/sync/pull") => {
                            let since: u64 = p
                                .split("since=")
                                .nth(1)
                                .and_then(|s| s.split('&').next())
                                .and_then(|s| s.parse().ok())
                                .unwrap_or(0);
                            let guard = state.lock().unwrap();
                            let latest_seq = guard.deltas.len() as u64;
                            let deltas: Vec<_> = guard
                                .deltas
                                .iter()
                                .filter(|(seq, _, _)| *seq > since)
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
                                "activeCheckpointSeq": 0,
                                "checkpointDownloadUrl": null,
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
        let creds = cloud_keystore::load_credentials(second.path())
            .unwrap()
            .unwrap();
        let epoch = fetch_server_key_epoch(&origin, &creds, &test_client())
            .await
            .unwrap();
        second.apply_epoch(epoch);
        let status = second.status();
        assert_eq!((status.key_epoch, status.key_unlocked), (1, false));
        server.abort();
    }

    #[tokio::test]
    async fn an_account_without_a_sync_key_has_epoch_zero() {
        let (_, origin, server) = mock_server(MockServerState::default()).await;
        let device = TestDevice::signed_in("dev_a");
        let creds = cloud_keystore::load_credentials(device.path())
            .unwrap()
            .unwrap();
        let epoch = fetch_server_key_epoch(&origin, &creds, &test_client()).await;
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
                let pulled_cover = crate::database::sqlite_get_kv_inner(conn, "cover:b_1")?
                    .expect("externalized cover entry synced into kv_store");
                assert!(pulled_cover.contains(&large_cover));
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
}
