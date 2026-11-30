//! Saved ER diagrams: which tables of a connection are on the canvas, where, and in which groups.
//!
//! Diagrams only show the schema. Tables are named by `(schema, table)` and drawn from the schema
//! cache, so a diagram opens without connecting; a table that left the cache stays on the diagram
//! (shown as missing) until it comes back or is removed. Text exports are in [`export`].

pub mod export;
mod repo;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub use repo::DiagramRepo;

#[derive(Debug, thiserror::Error)]
pub enum DiagramError {
    #[error("the diagram was not found")]
    NotFound,
    #[error("the group was not found on this diagram")]
    GroupNotFound,
    #[error("{0}")]
    Invalid(String),
    #[error("database error: {0}")]
    Db(#[from] sqlx::Error),
}

/// A saved diagram. `options` and `viewport` are JSON owned by the frontend; `table_count` counts
/// the tables on it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Diagram {
    pub id: Uuid,
    pub connection_id: Uuid,
    pub name: String,
    pub options: String,
    pub viewport: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub table_count: u32,
}

/// Names a table of the diagram's connection.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TableName {
    pub schema: String,
    pub table: String,
}

/// A table on a diagram. `x` and `y` are `None` until the canvas places it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct DiagramTable {
    pub schema: String,
    pub table: String,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub group_id: Option<Uuid>,
}

/// A named, colored group of tables. `color` names one of the frontend's group colors.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct DiagramGroup {
    pub id: Uuid,
    pub name: String,
    pub color: String,
}

/// A diagram with its tables (by schema and name) and its groups (oldest first, so later groups
/// draw on top).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct DiagramDetail {
    pub diagram: Diagram,
    pub tables: Vec<DiagramTable>,
    pub groups: Vec<DiagramGroup>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TablePosition {
    pub schema: String,
    pub table: String,
    pub x: f64,
    pub y: f64,
}

/// Moves a table into a group, or out of every group (`group_id: None`).
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TableGroupChange {
    pub schema: String,
    pub table: String,
    pub group_id: Option<Uuid>,
}
