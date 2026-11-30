//! Query history: every statement the user runs, with its run stats and never its result rows.
//!
//! Sessions hold a [`HistoryRecorder`] and send it entries as statements finish; its writer task
//! stores them in order with [`HistoryRepo`]. Entries are kept 90 days.

mod recorder;
mod repo;
mod sql;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub use recorder::{HistoryRecorder, RunToken};
pub use repo::HistoryRepo;
pub use sql::{fingerprint, mask_passwords, truncate};

use crate::classify::StatementKind;

/// How long entries are kept.
pub const RETENTION_DAYS: u32 = 90;

/// Largest SQL text stored; longer statements keep their first part and are marked truncated.
pub const SQL_LIMIT: usize = 64 * 1024;

/// Where a recorded statement came from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Origin {
    /// A script tab: `path` is relative to the scripts folder (or the Scratchpad's tab key), `line`
    /// the statement's first line, from 1.
    Script { path: String, line: u32 },
    /// A grid commit or apply on a table.
    Grid { schema: String, table: String },
    /// Run again from a history entry.
    History {
        #[cfg_attr(feature = "specta", specta(type = f64))]
        entry: i64,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
pub enum RunStatus {
    Ok,
    Error,
    Canceled,
    /// Refused by the access level before anything was sent.
    Blocked,
}

/// What became of the transaction a statement ran in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
pub enum TxnState {
    AutoCommit,
    Open,
    Committed,
    RolledBack,
    Lost,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
pub enum HistorySource {
    Script,
    Grid,
    History,
}

/// Which entries the History panel shows. Writes include DDL.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
pub enum KindFilter {
    #[default]
    All,
    Reads,
    Writes,
    Errors,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct HistoryFilter {
    pub search: Option<String>,
    pub kind: KindFilter,
    pub connection_id: Option<Uuid>,
}

/// Keyset paging position: the last entry of the previous page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct HistoryCursor {
    pub started_at: String,
    #[cfg_attr(feature = "specta", specta(type = f64))]
    pub id: i64,
}

/// A stored entry. `started_at` is UTC (`2026-11-29T14:03:05.123Z`). `rows` counts rows affected for
/// writes and DDL, or rows fetched for reads, with `rows_more` when more were left unread.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct HistoryEntry {
    #[cfg_attr(feature = "specta", specta(type = f64))]
    pub id: i64,
    pub connection_id: Uuid,
    pub started_at: String,
    pub duration_ms: Option<f64>,
    pub sql: String,
    pub truncated: bool,
    pub masked: bool,
    pub kind: StatementKind,
    pub status: RunStatus,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    #[cfg_attr(feature = "specta", specta(type = Option<f64>))]
    pub rows: Option<i64>,
    pub rows_more: bool,
    pub source: HistorySource,
    pub source_path: Option<String>,
    pub source_line: Option<u32>,
    #[cfg_attr(feature = "specta", specta(type = Option<f64>))]
    pub source_entry: Option<i64>,
    pub txn_state: TxnState,
    /// Set on Explain entries: the saved run they produced, which may since be gone.
    pub explain_run: Option<Uuid>,
}

/// An entry to store, as a session reports it. The SQL is masked and truncated when stored.
#[derive(Clone, Debug, PartialEq)]
pub struct NewEntry {
    pub connection_id: Uuid,
    /// Unix time in milliseconds.
    pub started_at_ms: i64,
    pub duration_ms: Option<f64>,
    pub sql: String,
    pub kind: StatementKind,
    pub status: RunStatus,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub rows: Option<u64>,
    pub rows_more: bool,
    pub origin: Origin,
    pub txn_id: Option<String>,
    pub txn_state: TxnState,
    /// The saved explain run this entry produced (see `explain`).
    pub explain_run: Option<Uuid>,
}

/// Now as Unix milliseconds, for [`NewEntry::started_at_ms`].
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

impl StatementKind {
    fn history_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Ddl => "ddl",
        }
    }
}

impl RunStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Error => "error",
            Self::Canceled => "canceled",
            Self::Blocked => "blocked",
        }
    }
}

impl TxnState {
    fn as_str(self) -> &'static str {
        match self {
            Self::AutoCommit => "auto-commit",
            Self::Open => "open",
            Self::Committed => "committed",
            Self::RolledBack => "rolled-back",
            Self::Lost => "lost",
        }
    }
}

impl HistorySource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Script => "script",
            Self::Grid => "grid",
            Self::History => "history",
        }
    }
}

impl KindFilter {
    fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Reads => "reads",
            Self::Writes => "writes",
            Self::Errors => "errors",
        }
    }
}
