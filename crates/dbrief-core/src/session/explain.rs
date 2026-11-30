//! Explaining a statement on a session (see `explain`). On PostgreSQL with Analyze the statement runs
//! between `BEGIN` and `ROLLBACK`, and the rollback is sent whatever happens, so nothing it changes is
//! kept. The run is recorded in history like any statement, linked to its saved run.

use super::{Session, SessionError};
use crate::classify::{StatementKind, allows, classify};
use crate::connections::Engine;
use crate::explain::{ExplainOutcome, ExplainRequest, NewExplainRun, explain_sql, refusal};
use crate::history::{NewEntry, Origin, RunStatus, TxnState};

/// More plan rows than any plan has; SQLite's `EXPLAIN QUERY PLAN` returns one row per step.
const PLAN_ROWS: usize = 100_000;

impl Session {
    /// Explains one statement. Refuses statements that can't be explained before sending anything,
    /// and falls back to estimates when the access level doesn't allow running the statement.
    pub async fn explain(
        &mut self,
        request: &ExplainRequest,
    ) -> Result<ExplainOutcome, SessionError> {
        let engine = self.info.engine;
        if let Some(reason) = refusal(&request.sql, engine) {
            return Err(SessionError::Invalid(reason));
        }
        if matches!(request.origin, Origin::Grid { .. }) {
            return Err(SessionError::Invalid(
                "grid commits can't be explained".into(),
            ));
        }
        if self.in_transaction {
            return Err(SessionError::Invalid(
                "commit or roll back the open transaction before explaining".into(),
            ));
        }

        let mut options = request.options;
        let mut analyze_blocked = None;
        if engine == Engine::Sqlite {
            options = Default::default();
        } else if options.analyze {
            let kind = classify(&request.sql, engine);
            if !allows(self.info.access_level, kind) {
                options.analyze = false;
                analyze_blocked = Some(kind);
            }
        }

        let sql = explain_sql(&request.sql, engine, &self.info.server_version, options);
        let kind = classify(&sql, engine);
        if !allows(self.info.access_level, kind) {
            return Err(SessionError::Blocked {
                kind,
                level: self.info.access_level,
            });
        }

        let start = self.run_start();
        let wrapped = engine == Engine::Postgres && options.analyze;
        let result = self.explain_plan(&sql, kind, wrapped).await;
        self.record_explain(request, &sql, kind, wrapped, &start, &result);

        let (plan, duration_ms) = result?;
        Ok(ExplainOutcome {
            run: NewExplainRun {
                id: request.id,
                connection_id: self.info.connection_id,
                started_at_ms: start.started_at_ms,
                duration_ms,
                sql: request.sql.trim().to_owned(),
                schema: request.schema.clone(),
                options,
                engine,
                server_version: self.info.server_version.clone(),
                plan,
                origin: request.origin.clone(),
            },
            analyze_blocked,
        })
    }

    /// Runs the `EXPLAIN` and returns the plan and how long it took. With `wrapped`, it runs inside a
    /// transaction that is always rolled back.
    async fn explain_plan(
        &mut self,
        sql: &str,
        kind: StatementKind,
        wrapped: bool,
    ) -> Result<(String, f64), SessionError> {
        // A ping first, so a dropped connection reconnects before BEGIN rather than failing it.
        self.ensure_alive().await?;

        if wrapped {
            self.execute("BEGIN").await?;
        }
        let output = self.start(sql, PLAN_ROWS, kind).await;
        self.finish_open_result().await;
        if wrapped && let Some(conn) = self.conn.as_mut() {
            // A failed rollback means the connection is gone, and the database rolled back anyway.
            let _ = conn.execute("ROLLBACK").await;
        }
        let output = output?;

        let plan = match self.info.engine {
            Engine::Postgres => output
                .rows
                .first()
                .and_then(|row| row.first().cloned().flatten())
                .ok_or_else(|| SessionError::Invalid("PostgreSQL returned no plan".into()))?,
            Engine::Sqlite => crate::explain::sqlite_plan(&output.rows),
        };
        Ok((plan, output.duration_ms))
    }

    fn record_explain(
        &self,
        request: &ExplainRequest,
        sql: &str,
        kind: StatementKind,
        wrapped: bool,
        start: &super::record::RunStart,
        result: &Result<(String, f64), SessionError>,
    ) {
        let Some(history) = &self.history else {
            return;
        };

        let mut entry = NewEntry {
            connection_id: self.info.connection_id,
            started_at_ms: start.started_at_ms,
            duration_ms: Some(start.started.elapsed().as_secs_f64() * 1000.0),
            sql: sql.to_owned(),
            kind,
            status: RunStatus::Ok,
            error_code: None,
            error_message: None,
            rows: None,
            rows_more: false,
            origin: request.origin.clone(),
            txn_id: None,
            txn_state: if wrapped {
                TxnState::RolledBack
            } else {
                TxnState::AutoCommit
            },
            explain_run: Some(request.id),
        };
        if let Err(e) = result {
            let (status, code, message) = super::record::failure(e);
            entry.status = status;
            entry.error_code = code;
            entry.error_message = Some(message);
        }
        history.record(entry);
    }
}
