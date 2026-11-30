//! Explaining statements: which statements can be explained, the `EXPLAIN` SQL for each engine and
//! server version, the summary read from a plan, and saved runs ([`ExplainRepo`]).
//!
//! The run itself is [`crate::session::Session::explain`]: on PostgreSQL with Analyze it runs between
//! `BEGIN` and `ROLLBACK`, so the statement never changes data.

mod repo;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use sqlparser::ast::Statement;
use sqlparser::dialect::{Dialect, PostgreSqlDialect, SQLiteDialect};
use sqlparser::parser::Parser;
use uuid::Uuid;

pub use repo::ExplainRepo;

use crate::classify::{StatementKind, allows, classify};
use crate::connections::{AccessLevel, Engine};
use crate::history::Origin;

/// What the user asked for. Buffers always comes with Analyze; Verbose is PostgreSQL only.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ExplainOptions {
    pub analyze: bool,
    pub verbose: bool,
}

/// One explain to run. `id` names the saved run (the frontend makes it, so its tab exists while the
/// explain runs). `schema` is the `search_path` schema the tab ran with, saved for Re-run.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ExplainRequest {
    pub id: Uuid,
    pub sql: String,
    pub options: ExplainOptions,
    pub schema: Option<String>,
    pub origin: Origin,
}

/// A completed explain, as the session returns it before it is saved.
#[derive(Clone, Debug, PartialEq)]
pub struct NewExplainRun {
    pub id: Uuid,
    pub connection_id: Uuid,
    pub started_at_ms: i64,
    pub duration_ms: f64,
    pub sql: String,
    pub schema: Option<String>,
    /// The options it ran with: Analyze is off when the access level didn't allow it.
    pub options: ExplainOptions,
    pub engine: Engine,
    pub server_version: String,
    pub plan: String,
    pub origin: Origin,
}

/// A saved run. `plan` is PostgreSQL's JSON as returned, or a JSON array of SQLite's
/// `EXPLAIN QUERY PLAN` rows (`{"id", "parent", "detail"}`).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ExplainRun {
    pub id: Uuid,
    pub connection_id: Uuid,
    pub started_at: String,
    pub duration_ms: f64,
    pub sql: String,
    pub schema: Option<String>,
    pub options: ExplainOptions,
    pub engine: Engine,
    pub server_version: String,
    pub plan: String,
    pub planning_ms: Option<f64>,
    pub execution_ms: Option<f64>,
    #[cfg_attr(feature = "specta", specta(type = Option<f64>))]
    pub rows: Option<i64>,
    pub origin: Origin,
}

/// A saved run without its plan, for the Compare picker.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ExplainRunSummary {
    pub id: Uuid,
    pub connection_id: Uuid,
    pub started_at: String,
    pub options: ExplainOptions,
    pub planning_ms: Option<f64>,
    pub execution_ms: Option<f64>,
    #[cfg_attr(feature = "specta", specta(type = Option<f64>))]
    pub rows: Option<i64>,
}

/// What the UI needs before an explain: the statement's own kind (for the confirm on writes),
/// whether Analyze is allowed at the access level, and why the statement can't be explained, if it
/// can't.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ExplainCheck {
    pub kind: StatementKind,
    pub analyze_allowed: bool,
    pub refused: Option<String>,
}

/// The outcome of [`crate::session::Session::explain`]. `analyze_blocked` is the statement's kind
/// when Analyze was asked for but the access level doesn't allow running it, so the run shows
/// estimates.
#[derive(Clone, Debug, PartialEq)]
pub struct ExplainOutcome {
    pub run: NewExplainRun,
    pub analyze_blocked: Option<StatementKind>,
}

/// The first keyword, skipping whitespace and comments.
fn first_word(sql: &str) -> &str {
    let mut rest = sql.trim_start();
    loop {
        if let Some(line) = rest.strip_prefix("--") {
            rest = line.split_once('\n').map_or("", |(_, r)| r).trim_start();
        } else if let Some(block) = rest.strip_prefix("/*") {
            rest = block.split_once("*/").map_or("", |(_, r)| r).trim_start();
        } else {
            break;
        }
    }

    let end = rest
        .find(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .unwrap_or(rest.len());
    &rest[..end]
}

const POSTGRES_EXPLAINABLE: &str = "PostgreSQL can only explain SELECT, VALUES, INSERT, UPDATE, DELETE, MERGE, EXECUTE, DECLARE, CREATE TABLE … AS and CREATE MATERIALIZED VIEW";

fn postgres_explainable(statement: &Statement) -> bool {
    match statement {
        Statement::Query(_)
        | Statement::Insert(_)
        | Statement::Update(_)
        | Statement::Delete(_)
        | Statement::Merge(_)
        | Statement::Execute { .. }
        | Statement::Declare { .. } => true,
        Statement::CreateTable(create) => create.query.is_some(),
        Statement::CreateView(view) => view.materialized,
        _ => false,
    }
}

/// Why `sql` can't be explained, or `None` when it can. SQL that doesn't parse is let through: the
/// database decides, and its error shows.
pub fn refusal(sql: &str, engine: Engine) -> Option<String> {
    if sql.trim().trim_end_matches(';').trim().is_empty() {
        return Some("there is no statement to explain".into());
    }
    if first_word(sql).eq_ignore_ascii_case("explain") {
        return Some(
            "this statement is already an EXPLAIN; run it with Run, or remove EXPLAIN".into(),
        );
    }

    let dialect: &dyn Dialect = match engine {
        Engine::Postgres => &PostgreSqlDialect {},
        Engine::Sqlite => &SQLiteDialect {},
    };
    let Ok(statements) = Parser::parse_sql(dialect, sql) else {
        return None;
    };
    match statements.as_slice() {
        [] => Some("there is no statement to explain".into()),
        [statement] => (engine == Engine::Postgres && !postgres_explainable(statement))
            .then(|| POSTGRES_EXPLAINABLE.into()),
        _ => Some("explain one statement at a time; select just one".into()),
    }
}

/// The check the UI runs before explaining `sql` on a connection at `level`.
pub fn check(sql: &str, engine: Engine, level: AccessLevel) -> ExplainCheck {
    let kind = classify(sql, engine);
    ExplainCheck {
        kind,
        analyze_allowed: engine == Engine::Postgres && allows(level, kind),
        refused: refusal(sql, engine),
    }
}

/// The major version from "PostgreSQL 17.2" (or "PostgreSQL 12beta1"), if there is one.
pub fn postgres_major(server_version: &str) -> Option<u32> {
    let digits = server_version
        .trim_start_matches(|c: char| !c.is_ascii_digit())
        .split(|c: char| !c.is_ascii_digit())
        .next()?;
    digits.parse().ok()
}

/// The statement without trailing semicolons, so it can follow `EXPLAIN (…)`.
fn statement_body(sql: &str) -> &str {
    sql.trim()
        .trim_end_matches(|c: char| c == ';' || c.is_whitespace())
}

/// The `EXPLAIN` statement sent for `sql`. PostgreSQL gets JSON output with Buffers alongside
/// Analyze, and Settings on 12 and later; SQLite gets `EXPLAIN QUERY PLAN`.
pub fn explain_sql(
    sql: &str,
    engine: Engine,
    server_version: &str,
    options: ExplainOptions,
) -> String {
    let body = statement_body(sql);
    match engine {
        Engine::Sqlite => format!("EXPLAIN QUERY PLAN {body}"),
        Engine::Postgres => {
            let mut parts = Vec::new();
            if options.analyze {
                parts.push("ANALYZE");
                parts.push("BUFFERS");
            }
            if options.verbose {
                parts.push("VERBOSE");
            }
            if postgres_major(server_version).is_some_and(|v| v >= 12) {
                parts.push("SETTINGS");
            }
            parts.push("FORMAT JSON");
            format!("EXPLAIN ({}) {body}", parts.join(", "))
        }
    }
}

/// Planning time, execution time and the root's rows from a PostgreSQL JSON plan. Rows are the
/// actual rows when the plan was analyzed, else none.
pub fn summary(plan: &str, engine: Engine) -> (Option<f64>, Option<f64>, Option<i64>) {
    if engine != Engine::Postgres {
        return (None, None, None);
    }
    let Ok(value) = serde_json::from_str::<serde_json::Value>(plan) else {
        return (None, None, None);
    };
    let Some(top) = value.get(0) else {
        return (None, None, None);
    };
    let planning = top.get("Planning Time").and_then(serde_json::Value::as_f64);
    let execution = top
        .get("Execution Time")
        .and_then(serde_json::Value::as_f64);
    let rows = top.get("Plan").and_then(|root| {
        let rows = root.get("Actual Rows")?.as_f64()?;
        let loops = root
            .get("Actual Loops")
            .and_then(serde_json::Value::as_f64)
            .unwrap_or(1.0);
        Some((rows * loops).round() as i64)
    });
    (planning, execution, rows)
}

/// SQLite's `EXPLAIN QUERY PLAN` rows as the JSON array the frontend reads.
pub fn sqlite_plan(rows: &[Vec<Option<String>>]) -> String {
    let items: Vec<serde_json::Value> = rows
        .iter()
        .map(|row| {
            let number = |i: usize| {
                row.get(i)
                    .and_then(|v| v.as_deref())
                    .and_then(|v| v.trim().parse::<i64>().ok())
                    .unwrap_or(0)
            };
            serde_json::json!({
                "id": number(0),
                "parent": number(1),
                "detail": row.get(3).cloned().flatten().unwrap_or_default(),
            })
        })
        .collect();
    serde_json::Value::Array(items).to_string()
}
