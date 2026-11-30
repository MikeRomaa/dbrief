//! Explain commands: the check before explaining, running an explain in a tab's session and saving
//! it, and reading saved runs. Exports go through the generic file commands in `diagrams`.

use dbrief_core::classify::StatementKind;
use dbrief_core::connections::{AccessLevel, Engine};
use dbrief_core::explain::{ExplainCheck, ExplainRequest, ExplainRun, ExplainRunSummary, check};
use dbrief_core::session::RunError;
use serde::Serialize;
use tauri::State;
use uuid::Uuid;

use crate::AppState;

/// Other runs of the same statement listed in the Compare picker.
const SAME_STATEMENT: u32 = 50;

/// A finished explain. `analyze_blocked` is the statement's kind when Analyze was asked for but the
/// access level doesn't allow running it, so the plan shows estimates.
#[derive(Clone, Debug, Serialize, specta::Type)]
pub struct ExplainResult {
    pub run: ExplainRun,
    pub analyze_blocked: Option<StatementKind>,
}

fn failed(e: impl std::fmt::Display) -> String {
    format!("explain: {e}")
}

/// What the UI checks before explaining: the statement's kind, whether Analyze may run it, and why
/// it can't be explained at all.
#[tauri::command]
#[specta::specta]
pub fn check_explain(sql: String, engine: Engine, level: AccessLevel) -> ExplainCheck {
    check(&sql, engine, level)
}

/// Explains a statement in the tab's session and saves the run under the request's id.
#[tauri::command]
#[specta::specta]
pub async fn explain_statement(
    state: State<'_, AppState>,
    session_id: Uuid,
    request: ExplainRequest,
) -> std::result::Result<ExplainResult, RunError> {
    let session = state.sessions.get(session_id).await?;
    let outcome = session.lock().await.explain(&request).await?;
    let run = state
        .explain
        .save(&outcome.run)
        .await
        .map_err(|e| RunError::Failed { message: failed(e) })?;
    Ok(ExplainResult {
        run,
        analyze_blocked: outcome.analyze_blocked,
    })
}

/// A saved run, or `None` once it was pruned or its connection removed.
#[tauri::command]
#[specta::specta]
pub async fn get_explain_run(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Option<ExplainRun>, String> {
    state.explain.get(id).await.map_err(failed)
}

/// Whether a run is still saved, for Explain entries in history.
#[tauri::command]
#[specta::specta]
pub async fn explain_run_exists(state: State<'_, AppState>, id: Uuid) -> Result<bool, String> {
    state.explain.exists(id).await.map_err(failed)
}

/// Other saved runs of the same statement, newest first, for Compare.
#[tauri::command]
#[specta::specta]
pub async fn explain_runs_like(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<Vec<ExplainRunSummary>, String> {
    state
        .explain
        .same_statement(id, SAME_STATEMENT)
        .await
        .map_err(failed)
}
