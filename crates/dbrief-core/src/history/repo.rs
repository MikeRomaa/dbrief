//! The `history` table. Entries go away with their connection (foreign key cascade).

use sqlx::{Row as _, SqlitePool};
use uuid::Uuid;

use super::{
    HistoryCursor, HistoryEntry, HistoryFilter, HistorySource, NewEntry, Origin, RunStatus,
    TxnState, fingerprint, mask_passwords, truncate,
};
use crate::classify::StatementKind;

const TRUNCATED: i64 = 1;
const MASKED: i64 = 2;

/// Columns every read selects, in the order [`entry`] reads them. Reads build their SQL from this
/// list at run time, so they share one mapping instead of repeating it per `query!`.
const COLUMNS: &str = r#"
    id,
    connection_id,
    started_at,
    duration_ms,
    sql,
    sql_flags,
    kind,
    status,
    error_code,
    error_message,
    rows,
    rows_more,
    source,
    source_path,
    source_line,
    source_entry,
    txn_state,
    explain_run
"#;

#[derive(Clone, Debug)]
pub struct HistoryRepo {
    pool: SqlitePool,
}

fn parse_kind(text: &str) -> StatementKind {
    match text {
        "read" => StatementKind::Read,
        "write" => StatementKind::Write,
        _ => StatementKind::Ddl,
    }
}

fn parse_status(text: &str) -> RunStatus {
    match text {
        "ok" => RunStatus::Ok,
        "canceled" => RunStatus::Canceled,
        "blocked" => RunStatus::Blocked,
        _ => RunStatus::Error,
    }
}

fn parse_source(text: &str) -> HistorySource {
    match text {
        "grid" => HistorySource::Grid,
        "history" => HistorySource::History,
        _ => HistorySource::Script,
    }
}

fn parse_txn(text: &str) -> TxnState {
    match text {
        "open" => TxnState::Open,
        "committed" => TxnState::Committed,
        "rolled-back" => TxnState::RolledBack,
        "lost" => TxnState::Lost,
        _ => TxnState::AutoCommit,
    }
}

fn entry(row: &sqlx::sqlite::SqliteRow) -> Result<HistoryEntry, sqlx::Error> {
    let connection_id: String = row.try_get("connection_id")?;
    let flags: i64 = row.try_get("sql_flags")?;
    Ok(HistoryEntry {
        id: row.try_get("id")?,
        connection_id: Uuid::parse_str(&connection_id)
            .map_err(|e| sqlx::Error::Decode(Box::new(e)))?,
        started_at: row.try_get("started_at")?,
        duration_ms: row.try_get("duration_ms")?,
        sql: row.try_get("sql")?,
        truncated: flags & TRUNCATED != 0,
        masked: flags & MASKED != 0,
        kind: parse_kind(row.try_get("kind")?),
        status: parse_status(row.try_get("status")?),
        error_code: row.try_get("error_code")?,
        error_message: row.try_get("error_message")?,
        rows: row.try_get("rows")?,
        rows_more: row.try_get("rows_more")?,
        source: parse_source(row.try_get("source")?),
        source_path: row.try_get("source_path")?,
        source_line: row
            .try_get::<Option<i64>, _>("source_line")?
            .map(|l| l as u32),
        source_entry: row.try_get("source_entry")?,
        txn_state: parse_txn(row.try_get("txn_state")?),
        explain_run: row
            .try_get::<Option<String>, _>("explain_run")?
            .and_then(|id| Uuid::parse_str(&id).ok()),
    })
}

/// Escapes `%`, `_` and `\` for a `LIKE … ESCAPE '\'` pattern.
fn escape_like(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

impl HistoryRepo {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// Stores an entry, masking passwords and truncating long SQL first. Returns its id.
    pub async fn insert(&self, new: &NewEntry) -> Result<i64, sqlx::Error> {
        let (masked_sql, masked) = mask_passwords(&new.sql);
        let (sql, truncated) = truncate(masked_sql.trim());
        let flags = if truncated { TRUNCATED } else { 0 } | if masked { MASKED } else { 0 };
        let print = fingerprint(sql);
        let connection_id = new.connection_id.to_string();
        let kind = new.kind.history_str();
        let status = new.status.as_str();
        let rows = new.rows.map(|r| r as i64);
        let (source, path, line, from_entry) = match &new.origin {
            Origin::Script { path, line } => (
                HistorySource::Script,
                Some(path.clone()),
                Some(i64::from(*line)),
                None,
            ),
            Origin::Grid { schema, table } => (
                HistorySource::Grid,
                Some(format!("{schema}.{table}")),
                None,
                None,
            ),
            Origin::History { entry } => (HistorySource::History, None, None, Some(*entry)),
        };
        let source = source.as_str();
        let txn_state = new.txn_state.as_str();
        let started = new.started_at_ms as f64 / 1000.0;
        let explain_run = new.explain_run.map(|id| id.to_string());

        let result = sqlx::query!(
            r#"
            INSERT INTO
                history (
                    connection_id,
                    started_at,
                    duration_ms,
                    sql,
                    sql_flags,
                    fingerprint,
                    kind,
                    status,
                    error_code,
                    error_message,
                    rows,
                    rows_more,
                    source,
                    source_path,
                    source_line,
                    source_entry,
                    txn_id,
                    txn_state,
                    explain_run
                )
            VALUES
                (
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
                    ?,
                    ?
                )
            "#,
            connection_id,
            started,
            new.duration_ms,
            sql,
            flags,
            print,
            kind,
            status,
            new.error_code,
            new.error_message,
            rows,
            new.rows_more,
            source,
            path,
            line,
            from_entry,
            new.txn_id,
            txn_state,
            explain_run,
        )
        .execute(&self.pool)
        .await?;
        Ok(result.last_insert_rowid())
    }

    /// Sets the full row count once a read was fetched to its end.
    pub async fn set_rows(&self, id: i64, rows: u64) -> Result<(), sqlx::Error> {
        let rows = rows as i64;
        sqlx::query!(
            r#"
            UPDATE history
            SET
                rows = ?,
                rows_more = 0
            WHERE
                id = ?
            "#,
            rows,
            id
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Marks every entry of a transaction with how it ended.
    pub async fn end_transaction(&self, txn_id: &str, state: TxnState) -> Result<(), sqlx::Error> {
        let state = state.as_str();
        sqlx::query!(
            r#"
            UPDATE history
            SET
                txn_state = ?
            WHERE
                txn_id = ?
            "#,
            state,
            txn_id
        )
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// At launch: transactions still open belonged to sessions that are gone, and the database
    /// rolled them back when they closed.
    pub async fn sweep_open(&self) -> Result<u64, sqlx::Error> {
        let result = sqlx::query!(
            r#"
            UPDATE history
            SET
                txn_state = 'rolled-back'
            WHERE
                txn_state = 'open'
            "#
        )
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    /// Deletes entries older than `days` days. Returns how many.
    pub async fn prune(&self, days: u32) -> Result<u64, sqlx::Error> {
        let modifier = format!("-{days} days");
        let result = sqlx::query!(
            r#"
            DELETE FROM
                history
            WHERE
                started_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)
            "#,
            modifier
        )
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    pub async fn remove(&self, id: i64) -> Result<bool, sqlx::Error> {
        let result = sqlx::query!(
            r#"
            DELETE FROM
                history
            WHERE
                id = ?
            "#,
            id
        )
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    pub async fn get(&self, id: i64) -> Result<Option<HistoryEntry>, sqlx::Error> {
        let sql = format!("SELECT {COLUMNS} FROM history WHERE id = ?");
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?
            .as_ref()
            .map(entry)
            .transpose()
    }

    /// Entries matching the filter, newest first, `limit` at a time after `before`.
    pub async fn list(
        &self,
        filter: &HistoryFilter,
        before: Option<&HistoryCursor>,
        limit: u32,
    ) -> Result<Vec<HistoryEntry>, sqlx::Error> {
        let sql = format!(
            r#"
            SELECT
                {COLUMNS}
            FROM
                history
            WHERE
                (?1 IS NULL OR connection_id = ?1)
                AND (?2 IS NULL OR sql LIKE ?2 ESCAPE '\')
                AND (
                    ?3 = 'all'
                    OR (?3 = 'reads' AND kind = 'read')
                    OR (?3 = 'writes' AND kind IN ('write', 'ddl'))
                    OR (?3 = 'errors' AND status IN ('error', 'blocked'))
                )
                AND (?4 IS NULL OR (started_at, id) < (?4, ?5))
            ORDER BY
                started_at DESC,
                id DESC
            LIMIT
                ?6
            "#
        );
        let search = filter
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| format!("%{}%", escape_like(s)));
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(filter.connection_id.map(|id| id.to_string()))
            .bind(search)
            .bind(filter.kind.as_str())
            .bind(before.map(|c| c.started_at.clone()))
            .bind(before.map(|c| c.id))
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(entry)
            .collect()
    }

    /// Other runs of the same statement, on any connection, newest first.
    pub async fn same_statement(
        &self,
        id: i64,
        limit: u32,
    ) -> Result<Vec<HistoryEntry>, sqlx::Error> {
        let sql = format!(
            r#"
            SELECT
                {COLUMNS}
            FROM
                history
            WHERE
                fingerprint = (SELECT fingerprint FROM history WHERE id = ?1)
                AND id <> ?1
            ORDER BY
                started_at DESC,
                id DESC
            LIMIT
                ?2
            "#
        );
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(entry)
            .collect()
    }

    /// Runs from one script (`path`), or grid commits on one table (`path` is `schema.table`) of
    /// `connection_id`. Newest first.
    pub async fn for_source(
        &self,
        source: HistorySource,
        path: &str,
        connection_id: Option<Uuid>,
        limit: u32,
    ) -> Result<Vec<HistoryEntry>, sqlx::Error> {
        let sql = format!(
            r#"
            SELECT
                {COLUMNS}
            FROM
                history
            WHERE
                source = ?1
                AND source_path = ?2
                AND (?3 IS NULL OR connection_id = ?3)
            ORDER BY
                started_at DESC,
                id DESC
            LIMIT
                ?4
            "#
        );
        sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(source.as_str())
            .bind(path)
            .bind(connection_id.map(|id| id.to_string()))
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(entry)
            .collect()
    }
}
