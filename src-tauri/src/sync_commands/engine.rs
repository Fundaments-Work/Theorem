//! Unified Rust sync orchestration for provisioning SQLite state into
//! `iroh-docs`, running P2P sync rounds, and hydrating incoming entries back
//! into SQLite.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{Listener, Manager};
use theorem_sync_core::sync_engine;

use super::doc_merge::{
    docs_ack_entries, docs_get_changed_entries, docs_purge_entities, DeletedEntity,
};
use super::doc_ops::{docs_retain_own_entries, docs_set_entries, DocEntryInput};
use crate::database::{
    collect_sqlite_sync_entries_inner, collect_sqlite_tombstones_inner,
    load_provision_hashes_inner, save_provision_hashes_inner, sqlite_merge_sync_entries_with_dir,
    DataStore, SyncMergeResult,
};
use crate::sync_state::{get_sync_state, reads_legacy_lists, DeletedDocKey};

const PEER_SYNC_WAIT: Duration = Duration::from_secs(30);
const PEER_SYNC_MAX_WAIT: Duration = Duration::from_secs(20 * 60);
const CONTENT_SETTLE_GRACE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionReport {
    pub candidates: usize,
    pub changed: usize,
    pub written: usize,
    pub deleted_elsewhere: usize,
    pub purged: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HydrateReport {
    pub entries_read: usize,
    pub deletions_read: usize,
    pub acknowledged: bool,
    pub merge: SyncMergeResult,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RustSyncRoundReport {
    pub reached_peer: bool,
    pub provision: ProvisionReport,
    pub hydrate: HydrateReport,
}

pub(super) fn doc_deletion_to_tombstone_entry(
    deletion: &DeletedDocKey,
) -> Option<(String, String)> {
    let (entity_type, entity_id) = if deletion.key.starts_with("anno:") {
        ("annotation", sync_engine::annotation_id_of(&deletion.key)?)
    } else if let Some(id) = deletion.key.strip_prefix("book:") {
        ("book", id)
    } else if let Some(id) = deletion.key.strip_prefix("annotation:") {
        ("annotation", id)
    } else if let Some(id) = deletion.key.strip_prefix("vocab:") {
        ("vocabulary", id)
    } else if let Some(id) = deletion.key.strip_prefix("vocabulary:") {
        ("vocabulary", id)
    } else if let Some(id) = deletion.key.strip_prefix("rss_article:") {
        ("rss_article", id)
    } else if let Some(id) = deletion.key.strip_prefix("rss_feed:") {
        ("rss_feed", id)
    } else {
        ("collection", deletion.key.strip_prefix("collection:")?)
    };
    if entity_id.is_empty() {
        return None;
    }
    let tomb_key = format!("tomb:{entity_type}:{entity_id}");
    let tomb_val = serde_json::json!({
        "entityId": entity_id,
        "entityType": entity_type,
        "deletedAt": deletion.at,
    })
    .to_string();
    Some((tomb_key, tomb_val))
}

pub(super) async fn sync_provision_from_sqlite(
    app: tauri::AppHandle,
) -> Result<ProvisionReport, String> {
    let sync_state = get_sync_state(&app)?;
    let include_legacy = {
        let devices = sync_state.transport_state.paired_devices.lock().await;
        devices.values().any(|d| reads_legacy_lists(d.protocol))
    };

    let store = DataStore::for_app(&app)?;
    let (candidates, known_hashes, tombstones) = store
        .with_connection_async(move |conn| {
            let candidates = collect_sqlite_sync_entries_inner(conn, include_legacy)?;
            let hashes = load_provision_hashes_inner(conn)?;
            let tombstones = collect_sqlite_tombstones_inner(conn)?;
            Ok((candidates, hashes, tombstones))
        })
        .await
        .map_err(|e| e.to_string())?;

    let candidate_count = candidates.len();
    let marker_by_key: HashMap<String, String> = candidates
        .iter()
        .map(|c| (c.key.clone(), c.marker.clone()))
        .collect();
    let value_by_key: HashMap<String, String> = candidates
        .iter()
        .map(|c| (c.key.clone(), c.value.clone()))
        .collect();

    let raw_pairs: Vec<(String, String, String)> = candidates
        .into_iter()
        .map(|c| (c.key, c.value, c.marker))
        .collect();
    let changed = sync_engine::filter_changed_entries(raw_pairs, &known_hashes);
    let changed_count = changed.len();

    let batches = sync_engine::provision_batches(
        changed
            .into_iter()
            .map(|(k, v, _)| (k, v))
            .collect::<Vec<_>>(),
        sync_engine::PROVISION_BATCH_MAX,
    );

    let mut total_written = 0usize;
    let mut written_markers: Vec<(String, String)> = Vec::new();
    let mut deleted_elsewhere: Vec<DeletedDocKey> = Vec::new();

    for batch in batches {
        let keys_in_batch: Vec<String> = batch.iter().map(|(k, _)| k.clone()).collect();
        let inputs: Vec<DocEntryInput> = batch
            .into_iter()
            .map(|(key, value)| DocEntryInput { key, value })
            .collect();
        let res = docs_set_entries(app.clone(), inputs, Some(false)).await?;
        total_written += res.written;
        let held: HashSet<String> = res.deleted.iter().map(|d| d.key.clone()).collect();
        for key in keys_in_batch {
            if !held.contains(&key) {
                if let Some(marker) = marker_by_key.get(&key) {
                    if !marker.is_empty() {
                        written_markers.push((key, marker.clone()));
                    }
                }
            }
        }
        deleted_elsewhere.extend(res.deleted);
    }

    if !deleted_elsewhere.is_empty() {
        let mut tomb_entries = HashMap::new();
        for d in &deleted_elsewhere {
            if let Some((tk, tv)) = doc_deletion_to_tombstone_entry(d) {
                tomb_entries.insert(tk, tv);
            } else if let Some(val) = value_by_key.get(&d.key) {
                let _ = docs_set_entries(
                    app.clone(),
                    vec![DocEntryInput {
                        key: d.key.clone(),
                        value: val.clone(),
                    }],
                    Some(true),
                )
                .await;
            }
        }
        if !tomb_entries.is_empty() {
            let app_data_dir = app.path().app_data_dir().ok();
            let _ = store
                .with_merge_async(move |conn| {
                    sqlite_merge_sync_entries_with_dir(conn, tomb_entries, app_data_dir.as_deref())
                })
                .await;
        }
    }

    if !written_markers.is_empty() {
        store
            .with_connection_async(move |conn| save_provision_hashes_inner(conn, &written_markers))
            .await
            .map_err(|e| e.to_string())?;
    }

    let purge_entities: Vec<DeletedEntity> = tombstones
        .iter()
        .map(|t| DeletedEntity {
            entity_type: t.entity_type.clone(),
            entity_id: t.entity_id.clone(),
        })
        .collect();
    let keep_tombs: Vec<String> = tombstones
        .iter()
        .map(|t| format!("tomb:{}:{}", t.entity_type, t.entity_id))
        .collect();

    let mut purged = 0usize;
    if !purge_entities.is_empty() {
        purged += docs_purge_entities(app.clone(), purge_entities)
            .await
            .unwrap_or(0);
    }
    purged += docs_retain_own_entries(app, "tomb:".to_string(), keep_tombs)
        .await
        .unwrap_or(0);

    Ok(ProvisionReport {
        candidates: candidate_count,
        changed: changed_count,
        written: total_written,
        deleted_elsewhere: deleted_elsewhere.len(),
        purged,
    })
}

pub(super) async fn sync_hydrate_from_docs(
    app: tauri::AppHandle,
    full: Option<bool>,
) -> Result<HydrateReport, String> {
    let changed = docs_get_changed_entries(app.clone(), full).await?;
    let entries_read = changed.entries.len();
    let deletions_read = changed.deleted.len();

    if entries_read == 0 && deletions_read == 0 {
        let _ = docs_ack_entries(changed.token).await;
        return Ok(HydrateReport {
            entries_read: 0,
            deletions_read: 0,
            acknowledged: true,
            merge: SyncMergeResult::default(),
        });
    }

    let mut merge_entries = changed.entries;
    for deletion in &changed.deleted {
        if let Some((tk, tv)) = doc_deletion_to_tombstone_entry(deletion) {
            merge_entries.entry(tk).or_insert(tv);
        }
    }

    let app_data_dir = app.path().app_data_dir().ok();
    let store = DataStore::for_app(&app)?;
    let merge = store
        .with_merge_async(move |conn| {
            sqlite_merge_sync_entries_with_dir(conn, merge_entries, app_data_dir.as_deref())
        })
        .await
        .map_err(|e| e.to_string())?;

    docs_ack_entries(changed.token).await?;

    Ok(HydrateReport {
        entries_read,
        deletions_read,
        acknowledged: true,
        merge,
    })
}

pub(super) async fn sync_run_round_rust(
    app: tauri::AppHandle,
    peer_device_id: String,
) -> Result<RustSyncRoundReport, String> {
    super::iroh_start(app.clone()).await?;
    let provision = sync_provision_from_sqlite(app.clone()).await?;

    let peer_node_id = {
        let sync_state = get_sync_state(&app)?;
        let devices = sync_state.transport_state.paired_devices.lock().await;
        devices
            .get(&peer_device_id)
            .map(|d| d.iroh_node_id.clone())
            .filter(|s| !s.is_empty())
    };

    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<bool>();
    let done_tx = Arc::new(Mutex::new(Some(done_tx)));
    let activity_at = Arc::new(Mutex::new(Instant::now()));
    let finished_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let content_ready_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let peer_for_activity = peer_node_id.clone();
    let activity_ref = Arc::clone(&activity_at);
    let unlisten_activity = app.listen("docs-sync-activity", move |event| {
        let Ok(payload) = serde_json::from_str::<serde_json::Value>(event.payload()) else {
            return;
        };
        if let Some(ref target) = peer_for_activity {
            if payload.get("peer").and_then(|v| v.as_str()) != Some(target.as_str()) {
                return;
            }
        }
        *activity_ref.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    });

    let finished_for_content = Arc::clone(&finished_flag);
    let ready_for_content = Arc::clone(&content_ready_flag);
    let tx_for_content = Arc::clone(&done_tx);
    let unlisten_content = app.listen("docs-pending-content-ready", move |_| {
        if finished_for_content.load(std::sync::atomic::Ordering::SeqCst)
            && !ready_for_content.swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            if let Some(tx) = tx_for_content
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = tx.send(true);
            }
        }
    });

    let peer_for_finish = peer_node_id;
    let finished_for_finish = Arc::clone(&finished_flag);
    let tx_for_finish = Arc::clone(&done_tx);
    let unlisten_finished = app.listen("docs-sync-finished", move |event| {
        let Ok(payload) = serde_json::from_str::<serde_json::Value>(event.payload()) else {
            return;
        };
        if let Some(ref target) = peer_for_finish {
            if payload.get("peer").and_then(|v| v.as_str()) != Some(target.as_str()) {
                return;
            }
        }
        let synced = payload
            .get("synced")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if !synced {
            if let Some(tx) = tx_for_finish
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = tx.send(false);
            }
            return;
        }
        if !finished_for_finish.swap(true, std::sync::atomic::Ordering::SeqCst) {
            let tx_grace = Arc::clone(&tx_for_finish);
            tokio::spawn(async move {
                tokio::time::sleep(CONTENT_SETTLE_GRACE).await;
                if let Some(tx) = tx_grace.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = tx.send(true);
                }
            });
        }
    });

    let sync_start_res = super::docs_sync_now(app.clone(), peer_device_id.clone()).await;
    if let Err(err) = sync_start_res {
        app.unlisten(unlisten_activity);
        app.unlisten(unlisten_content);
        app.unlisten(unlisten_finished);
        return Err(err);
    }

    let started = Instant::now();
    let mut done_rx = done_rx;
    let reached_peer = loop {
        let elapsed = started.elapsed();
        if elapsed >= PEER_SYNC_MAX_WAIT {
            break finished_flag.load(std::sync::atomic::Ordering::SeqCst);
        }
        let idle = activity_at
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .elapsed();
        if idle >= PEER_SYNC_WAIT {
            let reachable = super::sync_probe_device(app.clone(), peer_device_id.clone())
                .await
                .unwrap_or(false);
            if reachable {
                *activity_at.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
            } else {
                break finished_flag.load(std::sync::atomic::Ordering::SeqCst);
            }
        }
        let wait_step = Duration::from_secs(2).min(PEER_SYNC_MAX_WAIT.saturating_sub(elapsed));
        tokio::select! {
            res = &mut done_rx => {
                break res.unwrap_or(false);
            }
            _ = tokio::time::sleep(wait_step) => {}
        }
    };

    app.unlisten(unlisten_activity);
    app.unlisten(unlisten_content);
    app.unlisten(unlisten_finished);

    let hydrate = sync_hydrate_from_docs(app, Some(false)).await?;
    Ok(RustSyncRoundReport {
        reached_peer,
        provision,
        hydrate,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doc_deletion_maps_every_entity_prefix_to_tombstone() {
        let anno = doc_deletion_to_tombstone_entry(&DeletedDocKey {
            key: "anno:b1:a9".to_string(),
            at: 1234,
        })
        .unwrap();
        assert_eq!(anno.0, "tomb:annotation:a9");
        assert!(anno.1.contains("\"entityType\":\"annotation\""));

        let feed = doc_deletion_to_tombstone_entry(&DeletedDocKey {
            key: "rss_feed:f7".to_string(),
            at: 5678,
        })
        .unwrap();
        assert_eq!(feed.0, "tomb:rss_feed:f7");

        assert!(doc_deletion_to_tombstone_entry(&DeletedDocKey {
            key: "settings".to_string(),
            at: 1,
        })
        .is_none());
    }
}
