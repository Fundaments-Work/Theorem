//! End-to-end encrypted Cloud Sync client for Theorem.
//!
//! Uses `theorem_sync_core::cloud_crypto` for `KEK`-wraps-`DEK` key custody,
//! blinded object/deletion HMACs, compressed delta batches, and streaming
//! chunked book blob transfers directly against presigned R2 URLs.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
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
};
use crate::error::{AppError, ErrorKind};

pub const DEFAULT_CLOUD_API_ORIGIN: &str = "https://sync.fundaments.work";
pub const DEFAULT_CLOUD_PORTAL_ORIGIN: &str = "https://cloud.fundaments.work";
const EXTERNAL_OBJECT_THRESHOLD_BYTES: usize = 16 * 1024;
const CLOUD_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const OBJECT_TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_DELTA_PAYLOAD_BYTES: usize = 32 * 1024 * 1024;
const MAX_SEQ_CONFLICT_RETRIES: usize = 2;

static CLOUD_SYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncReport {
    pub pulled_deltas: usize,
    pub merged_entries: usize,
    pub pushed_seq: Option<u64>,
    pub last_cloud_seq: u64,
    #[serde(default)]
    pub pulled_entries: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySetupResult {
    pub key_epoch: u32,
    pub recovery_words: String,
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
    AppError::new(kind, format!("{title} (HTTP {})", status.as_u16()))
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
    let existing_uid = store.with_connection(load_cloud_state)?.map(|s| s.0);
    if let Some(prev) = existing_uid {
        if prev != tok.uid {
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
    store
        .with_connection(|conn| store_cloud_state(conn, &tok.uid, None, api_origin, 0, 0, None))?;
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

pub fn logout_in(data_dir: &Path, store: &DataStore) -> Result<(), AppError> {
    stop_event_stream_internal();
    cloud_keystore::clear_all_secrets(data_dir);
    store.with_connection(|conn| {
        conn.execute("DELETE FROM cloud_sync_state", [])?;
        clear_cloud_provision_hashes_inner(conn)?;
        conn.execute("DELETE FROM cloud_deleted_markers", [])?;
        conn.execute("DELETE FROM cloud_blob_state", [])?;
        Ok(())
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
    let mut current_epoch = store
        .with_connection(load_cloud_state)?
        .map(|s| s.3)
        .unwrap_or(0);
    if reset_existing && current_epoch == 0 {
        if let Ok(me_resp) = client
            .get(format!("{api_origin}/v1/me"))
            .bearer_auth(&creds.access_token)
            .timeout(CLOUD_REQUEST_TIMEOUT)
            .send()
            .await
        {
            if me_resp.status().is_success() {
                if let Ok(me) = me_resp.json::<serde_json::Value>().await {
                    if let Some(server_epoch) = me.get("keyEpoch").and_then(|v| v.as_u64()) {
                        current_epoch = server_epoch as u32;
                    }
                }
            }
        }
    }
    let target_epoch = if reset_existing {
        current_epoch.saturating_add(1).max(1)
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
    if !status.is_success() {
        return Err(map_http_error(status, &bytes));
    }
    let stored: SyncKeyEnvelope = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid key envelope: {e}")))?;

    cloud_keystore::save_dek(data_dir, &dek)?;
    store.with_connection(|conn| {
        if reset_existing {
            clear_cloud_provision_hashes_inner(conn)?;
            conn.execute("DELETE FROM cloud_deleted_markers", [])?;
            conn.execute("DELETE FROM cloud_blob_state", [])?;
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

async fn unlock_sync_key_with_client(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    passphrase: Option<&str>,
    recovery_words: Option<&str>,
    client: &reqwest::Client,
) -> Result<u32, AppError> {
    let creds = ensure_valid_creds_with_client(data_dir, api_origin, client).await?;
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
    let env: SyncKeyEnvelope = serde_json::from_slice(&bytes)
        .map_err(|e| AppError::network(format!("invalid sync key envelope: {e}")))?;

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

    let subkeys = cloud_crypto::derive_subkeys(&dek)
        .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    let computed_tag =
        cloud_crypto::compute_key_check_tag(&subkeys.key_check_key, &creds.uid, env.key_epoch)
            .map_err(|e| AppError::new(ErrorKind::Crypto, e.to_string()))?;
    if computed_tag != env.key_check_tag_hex {
        return Err(AppError::new(
            ErrorKind::Crypto,
            "sync key verification tag mismatch (wrong key or passphrase)",
        ));
    }

    cloud_keystore::save_dek(data_dir, &dek)?;
    store.with_connection(|conn| {
        let last_seq = load_cloud_state(conn)?.map(|s| s.4).unwrap_or(0);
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
        .take(MAX_DELTA_PAYLOAD_BYTES as u64)
        .read_to_end(&mut out)
        .map_err(|e| AppError::new(ErrorKind::Crypto, format!("zstd decode: {e}")))?;
    Ok(out)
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

    let mut total_pulled_deltas = 0usize;
    let mut total_merged_entries = 0usize;
    let mut all_pulled_entries: HashMap<String, String> = HashMap::new();
    let mut pushed_seq = None;

    for attempt in 0..=MAX_SEQ_CONFLICT_RETRIES {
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

            if local_key_epoch > 0 && pull.key_epoch > local_key_epoch {
                cloud_keystore::clear_dek(data_dir);
                let _ = store.with_connection(|conn| {
                    store_cloud_state(
                        conn,
                        &creds.uid,
                        None,
                        api_origin,
                        pull.key_epoch,
                        pull.latest_seq,
                        None,
                    )
                });
                return Err(AppError::new(
                    ErrorKind::Conflict,
                    "Sync key was reset on another device; unlock with your new passphrase or backup words",
                ));
            }
            local_key_epoch = key_epoch;

            for delta in &pull.deltas {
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
                                "deletedAt": clamped_sent_at,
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
                    if !url_resp.status().is_success() {
                        continue;
                    }
                    let url_bytes = crate::http::read_response_bytes_bounded(url_resp, 64 * 1024)
                        .await
                        .map_err(AppError::network)?;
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
                    if obj_resp.status().is_success() {
                        let obj_ct = crate::http::read_response_bytes_bounded(
                            obj_resp,
                            MAX_DELTA_PAYLOAD_BYTES,
                        )
                        .await
                        .map_err(AppError::network)?;
                        if let Ok(obj_plain) = cloud_crypto::decrypt_external_object(
                            &subkeys.batch_key,
                            &creds.uid,
                            pull.key_epoch,
                            &obj_hmac,
                            &obj_ct,
                        ) {
                            if let Ok(val) = String::from_utf8(obj_plain) {
                                merged_batch.insert(entry_key, val);
                            }
                        }
                    }
                }
                total_pulled_deltas += 1;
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
            total_merged_entries += merged_batch.len();
            for (k, v) in &merged_batch {
                all_pulled_entries.insert(k.clone(), v.clone());
            }
            store.with_connection(|conn| {
                sqlite_merge_sync_entries_with_dir(conn, merged_batch, Some(data_dir))?;
                Ok(())
            })?;
        }
        last_cloud_seq = latest_server_seq;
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

        // 2. Upload any local cached book blobs not yet marked 'ready' so their
        // `blobHash` is included in the metadata diff below.
        if attempt == 0 {
            upload_missing_book_blobs(data_dir, store, api_origin, api_client, r2_client).await;
        }

        // 3. Collect local SQLite diff + deduplicated tombstones and push if anything changed.
        let (candidates, known_hashes, tombstones, existing_deleted_by_hmac) = store
            .with_connection(|conn| {
                let c = collect_sqlite_sync_entries_inner(conn, false)?;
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
            break;
        }

        let mut inline_entries = HashMap::new();
        let mut external_objects = HashMap::new();
        let mut ext_ciphertexts: Vec<(String, String, Vec<u8>)> = Vec::new();
        let mut obj_specs = Vec::new();
        let mut marker_updates = Vec::new();

        for (key, value, marker) in changed {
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

        // Direct R2 PUT without Authorization header.
        for target in &prep.object_targets {
            if let Some((_, _, ct)) = ext_ciphertexts
                .iter()
                .find(|(_, hmac, _)| target.key.contains(hmac))
            {
                let put = r2_client
                    .put(&target.upload_url)
                    .header("content-length", ct.len().to_string())
                    .timeout(OBJECT_TRANSFER_TIMEOUT)
                    .body(ct.clone())
                    .send()
                    .await
                    .map_err(|e| AppError::network(format!("object upload failed: {e}")))?;
                if !put.status().is_success() {
                    return Err(AppError::network(format!(
                        "R2 object PUT returned HTTP {}",
                        put.status().as_u16()
                    )));
                }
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
                "baseSeq": last_cloud_seq,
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
                && attempt < MAX_SEQ_CONFLICT_RETRIES
            {
                let code = serde_json::from_slice::<ProblemBody>(&commit_bytes)
                    .ok()
                    .and_then(|p| p.code)
                    .unwrap_or_default();
                if code != "key_epoch_mismatch" {
                    log::info!(
                        "[cloud-sync] seq_conflict on push commit (attempt {}), re-pulling...",
                        attempt + 1
                    );
                    continue;
                }
            }
            return Err(err);
        }
        let commit: PushCommitResponse = serde_json::from_slice(&commit_bytes)
            .map_err(|e| AppError::network(format!("invalid push commit response: {e}")))?;
        last_cloud_seq = commit.seq;
        pushed_seq = Some(commit.seq);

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

    Ok(CloudSyncReport {
        pulled_deltas: total_pulled_deltas,
        merged_entries: total_merged_entries,
        pushed_seq,
        last_cloud_seq,
        pulled_entries: all_pulled_entries,
    })
}

async fn upload_missing_book_blobs(
    data_dir: &Path,
    store: &DataStore,
    api_origin: &str,
    api_client: &reqwest::Client,
    r2_client: &reqwest::Client,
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

        match upload_book_blob_with_clients(
            data_dir, store, api_origin, &book_id, &file_path, api_client, r2_client,
        )
        .await
        {
            Ok(()) => {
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
            }
            Err(e) if e.kind() == ErrorKind::QuotaExceeded => {
                log::info!("[cloud-sync] blob storage quota reached; skipping remaining uploads");
                break;
            }
            Err(e) => {
                log::warn!("[cloud-sync] blob upload failed for {book_id}: {e}");
            }
        }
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

#[tauri::command]
pub async fn cloud_auth_status(app: tauri::AppHandle) -> Result<CloudStatus, AppError> {
    let (dir, store) = app_store(&app)?;
    cloud_status_in(&dir, &store)
}

#[tauri::command]
pub async fn cloud_auth_start_device_login(
    device_name: String,
    platform: String,
) -> Result<DeviceLoginStart, AppError> {
    start_device_login(&resolve_api_origin(), &device_name, &platform).await
}

#[tauri::command]
pub async fn cloud_auth_poll_device_login(
    app: tauri::AppHandle,
    device_code: String,
) -> Result<bool, AppError> {
    let (dir, store) = app_store(&app)?;
    let res = poll_device_login(&dir, &store, &resolve_api_origin(), &device_code).await?;
    Ok(res.is_some())
}

#[tauri::command]
pub async fn cloud_auth_logout(app: tauri::AppHandle) -> Result<(), AppError> {
    let (dir, store) = app_store(&app)?;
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
    logout_in(&dir, &store)
}

#[tauri::command]
pub async fn cloud_redeem_coupon(
    app: tauri::AppHandle,
    code: String,
) -> Result<serde_json::Value, AppError> {
    let (dir, _) = app_store(&app)?;
    redeem_coupon_in(&dir, &resolve_api_origin(), &code).await
}

#[tauri::command]
pub async fn cloud_key_setup(
    app: tauri::AppHandle,
    passphrase: String,
    reset_existing: Option<bool>,
) -> Result<KeySetupResult, AppError> {
    let (dir, store) = app_store(&app)?;
    setup_sync_key_in(
        &dir,
        &store,
        &resolve_api_origin(),
        &passphrase,
        reset_existing.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn cloud_key_unlock(
    app: tauri::AppHandle,
    passphrase: Option<String>,
    recovery_words: Option<String>,
) -> Result<u32, AppError> {
    let (dir, store) = app_store(&app)?;
    unlock_sync_key_in(
        &dir,
        &store,
        &resolve_api_origin(),
        passphrase.as_deref(),
        recovery_words.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn cloud_sync_now(app: tauri::AppHandle) -> Result<CloudSyncReport, AppError> {
    let (dir, store) = app_store(&app)?;
    run_cloud_sync_round_in(&dir, &store, &resolve_api_origin()).await
}

#[tauri::command]
pub async fn cloud_upload_book_blob(
    app: tauri::AppHandle,
    book_id: String,
    file_path: String,
) -> Result<(), AppError> {
    let (dir, store) = app_store(&app)?;
    upload_book_blob_in(
        &dir,
        &store,
        &resolve_api_origin(),
        &book_id,
        Path::new(&file_path),
    )
    .await
}

#[tauri::command]
pub async fn cloud_download_book_blob(
    app: tauri::AppHandle,
    blob_hmac: String,
    dest_path: String,
) -> Result<(), AppError> {
    let (dir, store) = app_store(&app)?;
    download_book_blob_in(
        &dir,
        &store,
        &resolve_api_origin(),
        &blob_hmac,
        Path::new(&dest_path),
    )
    .await
}

/// Downloads an encrypted book blob by `book_id` into `book-cache/{id}.book`,
/// derives `blob_hmac` from the book's `blobHash` + `index_key`, and registers
/// the materialized file in SQLite. Returns the local file path.
#[tauri::command]
pub async fn cloud_stop_event_stream() -> Result<(), AppError> {
    stop_event_stream_internal();
    Ok(())
}

#[tauri::command]
pub async fn cloud_start_event_stream(app: tauri::AppHandle) -> Result<(), AppError> {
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
                    let jitter = u64::try_from(now_ms().unsigned_abs() % 500).unwrap_or(0);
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
                                            let _ = app.emit(
                                                "cloud-sync-seq-advanced",
                                                serde_json::json!({ "seq": seq }),
                                            );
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
            let jitter = u64::try_from(now_ms().unsigned_abs() % 500).unwrap_or(0);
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
) -> Result<String, AppError> {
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
    }

    async fn read_http_request(
        stream: &mut tokio::net::TcpStream,
    ) -> Option<(String, String, Vec<u8>)> {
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
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("content-length") {
                    content_length = v.trim().parse().unwrap_or(0);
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
        Some((method, path, body))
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
                    let Some((method, path, body)) = read_http_request(&mut stream).await else {
                        return;
                    };
                    let (status, ct, resp_body) = match (method.as_str(), path.as_str()) {
                        ("POST", "/v1/sync/key/init") => {
                            let env: SyncKeyEnvelope = serde_json::from_slice(&body).unwrap();
                            state.lock().unwrap().key_envelope = Some(env.clone());
                            (200, "application/json", serde_json::to_vec(&env).unwrap())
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
                            guard.deltas.push((next_seq, "dev_a".to_string(), ct));
                            guard.deleted_markers.extend(markers);
                            let resp = serde_json::json!({
                                "seq": next_seq,
                                "keyEpoch": 1,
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
                                "keyEpoch": 1,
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
}
