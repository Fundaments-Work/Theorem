//! Device-local secure credential and DEK storage for Cloud Sync.
//!
//! Credentials and unwrapped keys stay isolated under `app_data_dir/cloud-secrets/`
//! with `0600` Unix permissions and are never written to `AppSettings` or
//! `.theorem-backup`.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::error::{AppError, ErrorKind};

const SECRETS_DIR: &str = "cloud-secrets";
const CREDENTIALS_FILE: &str = "session.json";
const DEK_FILE: &str = "dek.bin";
const ACCOUNT_FILE: &str = "account.json";

/// What the server last said about the account, for when it cannot be asked.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAccount {
    /// Whether the plan includes automatic sync; `None` when not known.
    #[serde(default)]
    pub auto_sync: Option<bool>,
    /// Cloud blob storage quota in bytes; `Some(0)` on Free accounts.
    #[serde(default)]
    pub blob_quota_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudCredentials {
    pub uid: String,
    pub device_id: String,
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at_ms: i64,
}

fn secrets_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(SECRETS_DIR)
}

fn write_private_bytes(path: &Path, bytes: &[u8]) -> Result<(), AppError> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::io(format!("create cloud-secrets dir: {e}")))?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts
        .open(path)
        .map_err(|e| AppError::io(format!("open secret file: {e}")))?;
    file.write_all(bytes)
        .map_err(|e| AppError::io(format!("write secret file: {e}")))?;
    file.sync_all()
        .map_err(|e| AppError::io(format!("sync secret file: {e}")))?;
    Ok(())
}

pub fn save_credentials(app_data_dir: &Path, creds: &CloudCredentials) -> Result<(), AppError> {
    let json = serde_json::to_vec(creds)
        .map_err(|e| AppError::internal(format!("serialize credentials: {e}")))?;
    write_private_bytes(&secrets_dir(app_data_dir).join(CREDENTIALS_FILE), &json)
}

pub fn load_credentials(app_data_dir: &Path) -> Result<Option<CloudCredentials>, AppError> {
    let path = secrets_dir(app_data_dir).join(CREDENTIALS_FILE);
    let raw = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(AppError::io(format!("read cloud credentials: {e}"))),
    };
    let parsed: CloudCredentials = serde_json::from_slice(&raw).map_err(|e| {
        AppError::new(
            ErrorKind::Corrupt,
            format!("corrupt cloud credentials: {e}"),
        )
    })?;
    Ok(Some(parsed))
}

pub fn save_dek(app_data_dir: &Path, dek: &[u8; 32]) -> Result<(), AppError> {
    write_private_bytes(&secrets_dir(app_data_dir).join(DEK_FILE), dek)
}

pub fn load_dek(app_data_dir: &Path) -> Result<Option<Zeroizing<[u8; 32]>>, AppError> {
    let path = secrets_dir(app_data_dir).join(DEK_FILE);
    let raw = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(AppError::io(format!("read cloud DEK: {e}"))),
    };
    let arr: [u8; 32] = raw
        .as_slice()
        .try_into()
        .map_err(|_| AppError::new(ErrorKind::Crypto, "stored cloud DEK has invalid length"))?;
    Ok(Some(Zeroizing::new(arr)))
}

pub fn save_account(app_data_dir: &Path, account: &CloudAccount) -> Result<(), AppError> {
    let json = serde_json::to_vec(account)
        .map_err(|e| AppError::internal(format!("serialize cloud account: {e}")))?;
    write_private_bytes(&secrets_dir(app_data_dir).join(ACCOUNT_FILE), &json)
}

/// The recorded account. A missing or unreadable record is an unknown account.
pub fn load_account(app_data_dir: &Path) -> CloudAccount {
    std::fs::read(secrets_dir(app_data_dir).join(ACCOUNT_FILE))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default()
}

pub fn clear_dek(app_data_dir: &Path) {
    let _ = std::fs::remove_file(secrets_dir(app_data_dir).join(DEK_FILE));
}

pub fn clear_all_secrets(app_data_dir: &Path) {
    let dir = secrets_dir(app_data_dir);
    let _ = std::fs::remove_file(dir.join(CREDENTIALS_FILE));
    let _ = std::fs::remove_file(dir.join(DEK_FILE));
    let _ = std::fs::remove_file(dir.join(ACCOUNT_FILE));
}
