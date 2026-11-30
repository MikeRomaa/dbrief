//! Recording statements and grid batches in history (see `history`). Only statements run with an
//! origin are recorded, and only on sessions that have a recorder (tab sessions).

use std::time::Instant;

use super::{ApplyOutcome, EditFailure, RunError, RunOutput, Session, SessionError};
use crate::classify::{StatementKind, classify};
use crate::edit::{EditBatch, EditStatement};
use crate::history::{NewEntry, Origin, RunStatus, TxnState, now_ms};

/// The state of a run as it started, to tell afterwards which transaction it belonged to.
pub(super) struct RunStart {
    pub(super) started_at_ms: i64,
    pub(super) started: Instant,
    txn_ends: u64,
}

/// Status, error code and message of a failed run.
pub(super) fn failure(e: &SessionError) -> (RunStatus, Option<String>, String) {
    match e {
        SessionError::Blocked { .. } => (RunStatus::Blocked, None, e.to_string()),
        SessionError::Canceled | SessionError::QueryTimeout(_) => {
            (RunStatus::Canceled, None, e.to_string())
        }
        SessionError::Query(error) => (RunStatus::Error, error.code.clone(), error.message.clone()),
        _ => (RunStatus::Error, None, e.to_string()),
    }
}

fn run_error_failure(e: &RunError) -> (RunStatus, Option<String>, String) {
    match e {
        RunError::Query { error } => (RunStatus::Error, error.code.clone(), error.message.clone()),
        RunError::Blocked { message, .. } => (RunStatus::Blocked, None, message.clone()),
        RunError::Canceled { message } => (RunStatus::Canceled, None, message.clone()),
        RunError::TransactionLost { message } | RunError::Failed { message } => {
            (RunStatus::Error, None, message.clone())
        }
    }
}

impl Session {
    pub(super) fn run_start(&self) -> RunStart {
        RunStart {
            started_at_ms: now_ms(),
            started: Instant::now(),
            txn_ends: self.txn_ends,
        }
    }

    /// The transaction a run that started at `start` belongs to: the open one, else one that ended
    /// during the run (a `COMMIT`, or a lost connection), else none.
    fn run_transaction(&self, start: &RunStart) -> (Option<String>, TxnState) {
        if let Some(id) = &self.txn_id {
            return (Some(id.clone()), TxnState::Open);
        }
        match &self.last_end {
            Some((id, state)) if self.txn_ends > start.txn_ends => (Some(id.clone()), *state),
            _ => (None, TxnState::AutoCommit),
        }
    }

    /// Runs one statement like [`Session::run`] and records it in history with its origin.
    pub async fn run_from(
        &mut self,
        sql: &str,
        page_size: usize,
        origin: Origin,
    ) -> Result<RunOutput, SessionError> {
        let start = self.run_start();
        let result = self.run(sql, page_size).await;
        let Some(history) = self.history.clone() else {
            return result;
        };

        let (txn_id, txn_state) = self.run_transaction(&start);
        let mut entry = NewEntry {
            connection_id: self.info.connection_id,
            started_at_ms: start.started_at_ms,
            duration_ms: None,
            sql: sql.to_owned(),
            kind: classify(sql, self.info.engine),
            status: RunStatus::Ok,
            error_code: None,
            error_message: None,
            rows: None,
            rows_more: false,
            origin,
            txn_id,
            txn_state,
            explain_run: None,
        };

        match &result {
            Ok(output) => {
                entry.duration_ms = Some(output.duration_ms);
                entry.kind = output.kind;
                if output.columns.is_some() {
                    entry.rows = Some(output.rows.len() as u64);
                    entry.rows_more = output.more;
                } else {
                    entry.rows = output.rows_affected;
                }
                let token = history.record(entry);
                if output.more {
                    self.open_token = Some((token, output.rows.len() as u64));
                }
            }
            Err(e) => {
                let (status, code, message) = failure(e);
                if status != RunStatus::Blocked {
                    entry.duration_ms = Some(start.started.elapsed().as_secs_f64() * 1000.0);
                }
                entry.status = status;
                entry.error_code = code;
                entry.error_message = Some(message);
                history.record(entry);
            }
        }
        result
    }

    /// Records a grid batch as one entry: its statements joined, rows affected added up.
    pub(super) fn record_batch(
        &self,
        batch: &EditBatch,
        statements: &[EditStatement],
        start: &RunStart,
        result: &Result<ApplyOutcome, EditFailure>,
    ) {
        let Some(history) = &self.history else {
            return;
        };
        if statements.is_empty() {
            return;
        }

        let sql = statements
            .iter()
            .map(|s| s.sql.trim().trim_end_matches(';'))
            .collect::<Vec<_>>()
            .join(";\n")
            + ";";
        let (txn_id, txn_state) = self.run_transaction(start);
        let mut entry = NewEntry {
            connection_id: self.info.connection_id,
            started_at_ms: start.started_at_ms,
            duration_ms: Some(start.started.elapsed().as_secs_f64() * 1000.0),
            sql,
            kind: StatementKind::Write,
            status: RunStatus::Ok,
            error_code: None,
            error_message: None,
            rows: None,
            rows_more: false,
            origin: Origin::Grid {
                schema: batch.schema.clone(),
                table: batch.name.clone(),
            },
            txn_id,
            txn_state,
            explain_run: None,
        };

        match result {
            Ok(outcome) => {
                entry.rows = Some(
                    outcome
                        .statements
                        .iter()
                        .filter_map(|s| s.rows_affected)
                        .sum(),
                );
            }
            Err(failure) => {
                let (status, code, message) = run_error_failure(&failure.error);
                entry.status = status;
                entry.error_code = code;
                entry.error_message = Some(message);
            }
        }
        history.record(entry);
    }
}
