//! `theorem sync`: status, pairing and syncing through a headless app.

use super::*;

#[derive(Subcommand)]
pub(super) enum SyncCommand {
    /// Show device identity and paired devices
    Status,
    /// Pair with another device using its pairing code
    Pair { code: String },
    /// Unpair a device by id
    Unpair { device_id: String },
    /// Run a sync round now (all configured transports, or filtered by flag/device)
    Now {
        #[arg(long)]
        device: Option<String>,
        /// Run peer-to-peer local sync only
        #[arg(long)]
        p2p: bool,
        /// Run Theorem Cloud Sync only
        #[arg(long)]
        cloud: bool,
    },
    /// Run a Theorem Cloud Sync round now (headless)
    Cloud,
}

const SYNC_COMMAND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);
const SYNC_ROUND_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);

pub(super) fn run_sync(output: &Output, app: &tauri::AppHandle, command: SyncCommand) -> i32 {
    match command {
        SyncCommand::Status => sync_status(output, app),
        SyncCommand::Pair { code } => sync_pair(output, app, &code),
        SyncCommand::Unpair { device_id } => sync_unpair(output, app, &device_id),
        SyncCommand::Now { device, p2p, cloud } => {
            sync_now(output, app, device.as_deref(), p2p, cloud)
        }
        SyncCommand::Cloud => {
            let Some(store) = tauri::Manager::path(app)
                .app_data_dir()
                .ok()
                .and_then(|dir| crate::database::DataStore::open(&dir).ok())
            else {
                return output.error("failed to open library database");
            };
            let dir = store.dir().to_path_buf();
            run_cloud_sync_inner(output, &dir, &store)
        }
    }
}

pub(super) fn run_sync_cloud(output: &Output, ctx: &Ctx) -> i32 {
    run_cloud_sync_inner(output, ctx.dir(), &ctx.store)
}

fn run_cloud_sync_inner(
    output: &Output,
    dir: &std::path::Path,
    store: &crate::database::DataStore,
) -> i32 {
    let origin = crate::cloud_sync::resolve_api_origin();
    let dir_buf = dir.to_path_buf();
    let store_owned = store.clone();
    match block_on(move || async move {
        tokio::time::timeout(
            SYNC_ROUND_TIMEOUT,
            crate::cloud_sync::run_cloud_sync_round_in(&dir_buf, &store_owned, &origin),
        )
        .await
    }) {
        Ok(Ok(report)) => {
            if output.json {
                output.print_json(&report)
            } else {
                println!(
                    "{}: pulled {} delta(s) ({} entries), pushed seq {:?}, cloud seq {}",
                    output.green("cloud sync"),
                    report.pulled_deltas,
                    report.merged_entries,
                    report.pushed_seq,
                    report.last_cloud_seq
                );
                0
            }
        }
        Ok(Err(e)) => output.error(&e),
        Err(_) => output.error("cloud sync timed out"),
    }
}

fn sync_status(output: &Output, app: &tauri::AppHandle) -> i32 {
    let identity = match block_on(|| {
        tokio::time::timeout(
            SYNC_COMMAND_TIMEOUT,
            crate::sync_commands::get_device_identity(app.clone()),
        )
    }) {
        Ok(Ok(identity)) => identity,
        Ok(Err(e)) => return output.error(&e),
        Err(_) => return output.error("device identity lookup timed out"),
    };
    let devices = match block_on(|| {
        tokio::time::timeout(
            SYNC_COMMAND_TIMEOUT,
            crate::sync_commands::get_paired_devices(app.clone()),
        )
    }) {
        Ok(Ok(devices)) => devices,
        Ok(Err(e)) => return output.error(&e),
        Err(_) => return output.error("paired device lookup timed out"),
    };

    if output.json {
        return output.print_json(&serde_json::json!({
            "identity": identity,
            "pairedDevices": devices,
        }));
    }
    println!(
        "{}: {} ({})",
        output.dim("this device"),
        output.bold(&identity.device_name),
        output.dim(&identity.fingerprint)
    );
    for device in &devices {
        println!(
            "  {}  {}  {}",
            output.dim(&device.device_id),
            output.bold(&device.device_name),
            output.dim(&device.fingerprint)
        );
    }
    output.note(&format!("# {} paired devices", devices.len()));
    0
}

fn sync_pair(output: &Output, app: &tauri::AppHandle, code: &str) -> i32 {
    let future = crate::sync_commands::submit_pairing_code(app.clone(), code.to_string());
    match block_on(|| tokio::time::timeout(SYNC_COMMAND_TIMEOUT, future)) {
        Ok(Ok(device)) => {
            if output.json {
                output.print_json(&device)
            } else {
                println!(
                    "{} {}",
                    output.green("paired with"),
                    output.bold(&device.device_name)
                );
                0
            }
        }
        Ok(Err(e)) => output.error(&e),
        Err(_) => output.error("pairing timed out (is the other device online and pairing?)"),
    }
}

fn sync_unpair(output: &Output, app: &tauri::AppHandle, device_id: &str) -> i32 {
    let future = crate::sync_commands::unpair_device(app.clone(), device_id.to_string());
    match block_on(|| tokio::time::timeout(SYNC_COMMAND_TIMEOUT, future)) {
        Ok(Ok(())) => {
            if output.json {
                output.print_json(&serde_json::json!({ "unpaired": device_id }))
            } else {
                println!("{} {device_id}", output.green("unpaired"));
                0
            }
        }
        Ok(Err(e)) => output.error(&e),
        Err(_) => output.error("unpair timed out"),
    }
}

fn sync_now(
    output: &Output,
    app: &tauri::AppHandle,
    device: Option<&str>,
    p2p_only: bool,
    cloud_only: bool,
) -> i32 {
    if device.is_some() && cloud_only && !p2p_only {
        return output.error("--device cannot be combined with --cloud");
    }
    let include_p2p = p2p_only || !cloud_only;
    let include_cloud = (cloud_only || !p2p_only) && device.is_none();

    let targets: Vec<String> = if include_p2p {
        let devices = match block_on(|| {
            tokio::time::timeout(
                SYNC_COMMAND_TIMEOUT,
                crate::sync_commands::get_paired_devices(app.clone()),
            )
        }) {
            Ok(Ok(devices)) => devices,
            Ok(Err(e)) => return output.error(&e),
            Err(_) => return output.error("paired device lookup timed out"),
        };

        match device {
            Some(id) => {
                if !devices.iter().any(|d| d.device_id == id) {
                    return output.error(format!("device '{id}' is not paired"));
                }
                vec![id.to_string()]
            }
            None => devices.iter().map(|d| d.device_id.clone()).collect(),
        }
    } else {
        Vec::new()
    };

    let cloud_ready = if include_cloud {
        tauri::Manager::path(app)
            .app_data_dir()
            .ok()
            .and_then(|dir| {
                let store = crate::database::DataStore::open(&dir).ok()?;
                let status = crate::cloud_sync::cloud_status_in(&dir, &store).ok()?;
                Some((status.signed_in && status.key_unlocked, dir, store))
            })
            .filter(|(ready, _, _)| *ready)
            .map(|(_, dir, store)| (dir, store))
    } else {
        None
    };

    if targets.is_empty() && cloud_ready.is_none() {
        let note = match (include_p2p, include_cloud) {
            (true, false) => "no paired devices to sync with",
            (false, true) => "Cloud Sync is not signed in and unlocked",
            _ => "no paired devices or unlocked Cloud Sync to sync with",
        };
        output.note(note);
        return 0;
    }

    let started = std::time::Instant::now();
    let mut results = Vec::new();
    for device_id in targets {
        let future = crate::sync_commands::sync_run_round_rust(app.clone(), device_id.clone());
        let outcome = match block_on(|| tokio::time::timeout(SYNC_ROUND_TIMEOUT, future)) {
            Ok(Ok(report)) if report.reached_peer => "ok".to_string(),
            Ok(Ok(_)) => "peer offline".to_string(),
            Ok(Err(e)) => format!("failed: {e}"),
            Err(_) => "timed out".to_string(),
        };
        results.push(serde_json::json!({
            "deviceId": device_id,
            "result": outcome,
        }));
    }

    if let Some((dir, store)) = cloud_ready {
        let origin = crate::cloud_sync::resolve_api_origin();
        let outcome = match block_on(|| {
            tokio::time::timeout(
                SYNC_ROUND_TIMEOUT,
                crate::cloud_sync::run_cloud_sync_round_in(&dir, &store, &origin),
            )
        }) {
            Ok(Ok(_report)) => "ok".to_string(),
            Ok(Err(e)) => format!("failed: {e}"),
            Err(_) => "timed out".to_string(),
        };
        results.push(serde_json::json!({
            "deviceId": "cloud",
            "result": outcome,
        }));
    }

    let ok_count = results.iter().filter(|r| r["result"] == "ok").count();
    if output.json {
        return output.print_json(&serde_json::json!({
            "elapsedMs": started.elapsed().as_secs_f64() * 1000.0,
            "devices": results,
        }));
    }
    for r in &results {
        let status = if r["result"] == "ok" {
            output.green("ok")
        } else {
            output.red(r["result"].as_str().unwrap_or("?"))
        };
        println!(
            "{}  {}",
            output.dim(r["deviceId"].as_str().unwrap_or("?")),
            status
        );
    }
    if ok_count == results.len() {
        0
    } else {
        1
    }
}
