//! The `explain_runs` table. Runs go away with their connection (foreign key cascade) and are pruned
//! with history.

use sqlx::{Row as _, SqlitePool};
use uuid::Uuid;

use super::{ExplainOptions, ExplainRun, ExplainRunSummary, NewExplainRun, summary};
use crate::connections::Engine;
use crate::history::{Origin, fingerprint};

/// Columns every full read selects, in the order [`run`] reads them.
const COLUMNS: &str = r#"
    id,
    connection_id,
    started_at,
    duration_ms,
    sql,
    schema,
    analyzed,
    verbose,
    engine,
    server_version,
    plan,
    planning_ms,
    execution_ms,
    rows,
    source,
    source_path,
    source_line,
    source_entry
"#;

#[derive(Clone, Debug)]
pub struct ExplainRepo {
    pool: SqlitePool,
}

fn uuid(text: &str) -> Result<Uuid, sqlx::Error> {
    Uuid::parse_str(text).map_err(|e| sqlx::Error::Decode(Box::new(e)))
}

fn origin(row: &sqlx::sqlite::SqliteRow) -> Result<Origin, sqlx::Error> {
    let source: String = row.try_get("source")?;
    Ok(if source == "history" {
        Origin::History {
            entry: row
                .try_get::<Option<i64>, _>("source_entry")?
                .unwrap_or_default(),
        }
    } else {
        Origin::Script {
            path: row
                .try_get::<Option<String>, _>("source_path")?
                .unwrap_or_default(),
            line: row
                .try_get::<Option<i64>, _>("source_line")?
                .unwrap_or_default() as u32,
        }
    })
}

fn run(row: &sqlx::sqlite::SqliteRow) -> Result<ExplainRun, sqlx::Error> {
    let engine: String = row.try_get("engine")?;
    Ok(ExplainRun {
        id: uuid(row.try_get("id")?)?,
        connection_id: uuid(row.try_get("connection_id")?)?,
        started_at: row.try_get("started_at")?,
        duration_ms: row.try_get("duration_ms")?,
        sql: row.try_get("sql")?,
        schema: row.try_get("schema")?,
        options: ExplainOptions {
            analyze: row.try_get("analyzed")?,
            verbose: row.try_get("verbose")?,
        },
        engine: engine
            .parse::<Engine>()
            .map_err(|e| sqlx::Error::Decode(Box::new(e)))?,
        server_version: row.try_get("server_version")?,
        plan: row.try_get("plan")?,
        planning_ms: row.try_get("planning_ms")?,
        execution_ms: row.try_get("execution_ms")?,
        rows: row.try_get("rows")?,
        origin: origin(row)?,
    })
}

impl ExplainRepo {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// Stores a completed run and returns it as saved.
    pub async fn save(&self, new: &NewExplainRun) -> Result<ExplainRun, sqlx::Error> {
        let id = new.id.to_string();
        let connection_id = new.connection_id.to_string();
        let started = new.started_at_ms as f64 / 1000.0;
        let print = fingerprint(new.sql.trim());
        let engine = new.engine.as_str();
        let (planning, execution, rows) = summary(&new.plan, new.engine);
        let (source, path, line, entry) = match &new.origin {
            Origin::History { entry } => ("history", None, None, Some(*entry)),
            Origin::Script { path, line } => {
                ("script", Some(path.clone()), Some(i64::from(*line)), None)
            }
            Origin::Grid { schema, table } => {
                ("script", Some(format!("{schema}.{table}")), None, None)
            }
        };
        let sql = new.sql.trim();

        sqlx::query!(
            r#"
            INSERT INTO
                explain_runs (
                    id,
                    connection_id,
                    started_at,
                    duration_ms,
                    sql,
                    fingerprint,
                    schema,
                    analyzed,
                    verbose,
                    engine,
                    server_version,
                    plan,
                    planning_ms,
                    execution_ms,
                    rows,
                    source,
                    source_path,
                    source_line,
                    source_entry
                )
            VALUES
                (
                    ?,
                    ?,
                    strftime('%Y-%m-%dT%H:%M:%fZ', ?, 'unixepoch'),
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    ?
                )
            "#,
            id,
            connection_id,
            started,
            new.duration_ms,
            sql,
            print,
            new.schema,
            new.options.analyze,
            new.options.verbose,
            engine,
            new.server_version,
            new.plan,
            planning,
            execution,
            rows,
            source,
            path,
            line,
            entry,
        )
        .execute(&self.pool)
        .await?;

        self.get(new.id)
            .await?
            .ok_or_else(|| sqlx::Error::RowNotFound)
    }

    pub async fn get(&self, id: Uuid) -> Result<Option<ExplainRun>, sqlx::Error> {
        let sql = format!("SELECT {COLUMNS} FROM explain_runs WHERE id = ?");
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id.to_string())
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(run)
            .transpose()
    }

    /// The other saved runs of the same statement as `id`, from any connection, newest first.
    pub async fn same_statement(
        &self,
        id: Uuid,
        limit: u32,
    ) -> Result<Vec<ExplainRunSummary>, sqlx::Error> {
        let id = id.to_string();
        let rows = sqlx::query(
            r#"
            SELECT
                other.id,
                other.connection_id,
                other.started_at,
                other.analyzed,
                other.verbose,
                other.planning_ms,
                other.execution_ms,
                other.rows
            FROM
                explain_runs AS this
                JOIN explain_runs AS other ON other.fingerprint = this.fingerprint
                AND other.id <> this.id
            WHERE
                this.id = ?
            ORDER BY
                other.started_at DESC
            LIMIT
                ?
            "#,
        )
        .bind(id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;

        rows.iter()
            .map(|row| {
                Ok(ExplainRunSummary {
                    id: uuid(row.try_get("id")?)?,
                    connection_id: uuid(row.try_get("connection_id")?)?,
                    started_at: row.try_get("started_at")?,
                    options: ExplainOptions {
                        analyze: row.try_get("analyzed")?,
                        verbose: row.try_get("verbose")?,
                    },
                    planning_ms: row.try_get("planning_ms")?,
                    execution_ms: row.try_get("execution_ms")?,
                    rows: row.try_get("rows")?,
                })
            })
            .collect()
    }

    /// Whether the run is saved, for the History tab's Open plan.
    pub async fn exists(&self, id: Uuid) -> Result<bool, sqlx::Error> {
        let id = id.to_string();
        let found = sqlx::query_scalar!(
            r#"
            SELECT
                COUNT(*) AS "count!: i64"
            FROM
                explain_runs
            WHERE
                id = ?
            "#,
            id
        )
        .fetch_one(&self.pool)
        .await?;
        Ok(found > 0)
    }

    /// Deletes runs older than `days` days. Returns how many.
    pub async fn prune(&self, days: u32) -> Result<u64, sqlx::Error> {
        let modifier = format!("-{days} days");
        let result = sqlx::query!(
            r#"
            DELETE FROM
                explain_runs
            WHERE
                started_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)
            "#,
            modifier
        )
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }
}
