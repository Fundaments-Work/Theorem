//! Whole-file reads and disk-backed CBR->CBZ conversion for the reader.

use crate::cbr;
use crate::error::AppError;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;
use tauri::{ipc::Response, AppHandle, Manager};
use tauri_plugin_fs::FsExt;

const MAX_READ_FILE_BYTES: u64 = 512 * 1024 * 1024;

fn io_error(context: impl std::fmt::Display, e: std::io::Error) -> AppError {
    if e.kind() == std::io::ErrorKind::NotFound {
        AppError::not_found(format!("{context}: {e}"))
    } else {
        AppError::io(format!("{context}: {e}"))
    }
}

pub(crate) fn is_app_owned_path(app: &AppHandle, canonical: &Path) -> bool {
    let app_dirs = [
        app.path().app_data_dir().ok(),
        app.path().app_local_data_dir().ok(),
        app.path().app_cache_dir().ok(),
        app.path().app_config_dir().ok(),
        app.path().resource_dir().ok(),
    ];
    for dir_opt in app_dirs.into_iter().flatten() {
        if let Ok(canon_dir) = fs::canonicalize(&dir_opt) {
            if canonical.starts_with(&canon_dir) {
                return true;
            }
        }
    }
    false
}

/// Validates that `raw_path` resolves to an existing file inside app-owned
/// storage, an explicit Tauri FS scope grant (dialog/E2E), or a registered
/// library book/source folder in SQLite.
pub(crate) fn authorize_reader_file(app: &AppHandle, raw_path: &Path) -> Result<PathBuf, AppError> {
    if raw_path.as_os_str().is_empty() {
        return Err(AppError::invalid_input("Empty file path"));
    }
    let canonical = fs::canonicalize(raw_path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AppError::not_found(format!("File not found: {}", raw_path.display()))
        } else {
            AppError::io(format!(
                "Failed to resolve path '{}': {e}",
                raw_path.display()
            ))
        }
    })?;

    if !canonical.is_file() {
        return Err(AppError::invalid_input("Target path is not a regular file"));
    }

    if is_app_owned_path(app, &canonical)
        || app
            .try_fs_scope()
            .is_some_and(|scope| scope.is_allowed(&canonical))
        || crate::database::is_registered_book_path(app, &canonical)
    {
        return Ok(canonical);
    }

    Err(AppError::invalid_input(
        "Access denied: path is outside authorized app and library locations",
    ))
}

pub(crate) fn read_file(app: &AppHandle, path: String) -> Result<Response, AppError> {
    let target = authorize_reader_file(app, Path::new(&path))?;
    let meta = fs::metadata(&target)
        .map_err(|e| io_error(format!("Failed to stat file '{}'", path), e))?;
    if meta.len() > MAX_READ_FILE_BYTES {
        return Err(AppError::invalid_input(
            "File exceeds maximum direct read size",
        ));
    }
    let data =
        fs::read(&target).map_err(|e| io_error(format!("Failed to read file '{}'", path), e))?;
    Ok(Response::new(data))
}

pub(crate) fn read_cbr_as_cbz(app: &AppHandle, path: String) -> Result<Response, AppError> {
    let target = authorize_reader_file(app, Path::new(&path))?;
    let bytes = cbr::convert_cbr_to_cbz(&target).map_err(AppError::io)?;
    Ok(Response::new(bytes))
}

pub(crate) fn prepare_cbr_as_cbz(app: &AppHandle, path: String) -> Result<String, AppError> {
    static NEXT_TMP: AtomicU64 = AtomicU64::new(0);
    let src = authorize_reader_file(app, Path::new(&path))?;
    let meta =
        fs::metadata(&src).map_err(|e| io_error(format!("Failed to stat CBR '{}'", path), e))?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());

    let mut hasher = Sha256::new();
    hasher.update(path.as_bytes());
    hasher.update(meta.len().to_le_bytes());
    hasher.update(mtime_ns.to_le_bytes());
    let digest = hasher.finalize();
    let mut key = String::with_capacity(32);
    for byte in &digest[..16] {
        let _ = write!(key, "{byte:02x}");
    }

    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| AppError::io(format!("Cache dir unavailable: {e}")))?
        .join("cbr-cache");
    fs::create_dir_all(&cache_dir)
        .map_err(|e| io_error("Failed to create CBR cache directory", e))?;
    let dest = cache_dir.join(format!("{key}.cbz"));
    if dest.is_file() {
        return Ok(dest.to_string_lossy().into_owned());
    }

    let tmp = cache_dir.join(format!(
        ".{key}.{}.{}.part",
        std::process::id(),
        NEXT_TMP.fetch_add(1, Ordering::Relaxed)
    ));
    cbr::convert_cbr_to_cbz_file(&src, &tmp).map_err(AppError::io)?;
    if let Err(err) = fs::rename(&tmp, &dest) {
        let _ = fs::remove_file(&tmp);
        if dest.is_file() {
            return Ok(dest.to_string_lossy().into_owned());
        }
        return Err(io_error("Failed to store converted CBZ", err));
    }
    Ok(dest.to_string_lossy().into_owned())
}
