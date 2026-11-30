//! History commands, the `HistoryChanged` event, and pruning old entries.
//!
//! Entry ids are `f64` at the command boundary (TypeScript numbers); they are SQLite row ids, well
//! inside the exact integer range.

use std::time::Duration;

use dbrief_core::explain::ExplainRepo;
use dbrief_core::history::{
    HistoryCursor, HistoryEntry, HistoryFilter, HistoryRecorder, HistoryRepo, HistorySource,
    RETENTION_DAYS,
};
use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_specta::Event as _;
use uuid::Uuid;

use crate::AppState;

type Result<T> = std::result::Result<T, String>;

/// Entries per page of the History panel.
const PAGE: u32 = 200;
/// Other runs of the same statement shown in a history tab.
const SAME_STATEMENT: u32 = 50;
/// Runs listed for the active tab in the bottom panel.
const FOR_SOURCE: u32 = 100;
/// Entries in the connection inspector's Recent queries.
const RECENT: u32 = 5;

const PRUNE_EVERY: Duration = Duration::from_secs(24 * 60 * 60);

/// History entries were added, changed or removed.
#[derive(Clone, Debug, Serialize, specta::Type, tauri_specta::Event)]
pub struct HistoryChanged {}

fn emit_changed(app: &AppHandle) {
    let _ = HistoryChanged {}.emit(app);
}

/// Starts the writer, marks transactions left open by the last run as rolled back, and prunes old
/// entries and saved explain runs now and once a day. Call from setup, on the async runtime.
pub async fn start(app: &AppHandle, repo: HistoryRepo, explain: ExplainRepo) -> HistoryRecorder {
    if let Err(e) = repo.sweep_open().await {
        tracing::warn!("could not update open transactions in history: {e}");
    }

    let pruning = repo.clone();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            match pruning.prune(RETENTION_DAYS).await {
                Ok(0) => {}
                Ok(_) => emit_changed(&handle),
                Err(e) => tracing::warn!("could not prune history: {e}"),
            }
            if let Err(e) = explain.prune(RETENTION_DAYS).await {
                tracing::warn!("could not prune explain runs: {e}");
            }
            tokio::time::sleep(PRUNE_EVERY).await;
        }
    });

    let handle = app.clone();
    HistoryRecorder::start(repo, move || emit_changed(&handle))
}

fn failed(e: impl std::fmt::Display) -> String {
    format!("history: {e}")
}

/// One page of entries matching the filter, newest first, after `before`.
#[tauri::command]
#[specta::specta]
pub async fn list_history(
    state: State<'_, AppState>,
    filter: HistoryFilter,
    before: Option<HistoryCursor>,
) -> Result<Vec<HistoryEntry>> {
    state
        .history
        .list(&filter, before.as_ref(), PAGE)
        .await
        .map_err(failed)
}

/// An entry, or `None` once it was removed or pruned.
#[tauri::command]
#[specta::specta]
pub async fn get_history(state: State<'_, AppState>, id: f64) -> Result<Option<HistoryEntry>> {
    state.history.get(id as i64).await.map_err(failed)
}

/// Other runs of the entry's statement, on any connection.
#[tauri::command]
#[specta::specta]
pub async fn earlier_runs(state: State<'_, AppState>, id: f64) -> Result<Vec<HistoryEntry>> {
    state
        .history
        .same_statement(id as i64, SAME_STATEMENT)
        .await
        .map_err(failed)
}

/// Runs from one script, or grid commits on one table (`path` is `schema.table`).
#[tauri::command]
#[specta::specta]
pub async fn history_for_source(
    state: State<'_, AppState>,
    source: HistorySource,
    path: String,
    connection_id: Option<Uuid>,
) -> Result<Vec<HistoryEntry>> {
    state
        .history
        .for_source(source, &path, connection_id, FOR_SOURCE)
        .await
        .map_err(failed)
}

/// The connection's latest entries, for the connection inspector.
#[tauri::command]
#[specta::specta]
pub async fn recent_history(
    state: State<'_, AppState>,
    connection_id: Uuid,
) -> Result<Vec<HistoryEntry>> {
    let filter = HistoryFilter {
        connection_id: Some(connection_id),
        ..Default::default()
    };
    state
        .history
        .list(&filter, None, RECENT)
        .await
        .map_err(failed)
}

#[tauri::command]
#[specta::specta]
pub async fn remove_history(app: AppHandle, state: State<'_, AppState>, id: f64) -> Result<()> {
    if state.history.remove(id as i64).await.map_err(failed)? {
        emit_changed(&app);
    }
    Ok(())
}
