//! Diagram commands, the `DiagramsChanged` event, and writing exported files.
//!
//! Diagrams read the schema from the cache, never from a live session, so they work while
//! disconnected.

use base64::Engine as _;
use dbrief_core::diagrams::export::{self, ExportInput, ExportTable, TextFormat};
use dbrief_core::diagrams::{Diagram, DiagramDetail, TableGroupChange, TableName, TablePosition};
use dbrief_core::schema::{ForeignKey, SchemaColumn};
use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_clipboard_manager::ClipboardExt as _;
use tauri_specta::Event as _;
use uuid::Uuid;

use crate::AppState;

type Result<T> = std::result::Result<T, String>;

fn failed(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// A diagram was created, renamed, deleted, or its tables or groups changed. `id` is `None` when
/// several may have changed. Saving positions, options and the viewport doesn't report: only the
/// tab that shows the diagram does that.
#[derive(Clone, Debug, Serialize, specta::Type, tauri_specta::Event)]
pub struct DiagramsChanged {
    pub id: Option<Uuid>,
}

fn changed(app: &AppHandle, id: Option<Uuid>) {
    let _ = DiagramsChanged { id }.emit(app);
}

#[tauri::command]
#[specta::specta]
pub async fn list_diagrams(state: State<'_, AppState>) -> Result<Vec<Diagram>> {
    state.diagrams.list().await.map_err(failed)
}

/// The diagram, or `None` once it was deleted.
#[tauri::command]
#[specta::specta]
pub async fn get_diagram(state: State<'_, AppState>, id: Uuid) -> Result<Option<DiagramDetail>> {
    state.diagrams.get(id).await.map_err(failed)
}

/// The cached columns and foreign keys of a connection's whole schema: diagrams draw from them,
/// and "Add related tables" and "Referenced by" look past the tables on the canvas.
#[derive(Clone, Debug, Serialize, specta::Type)]
pub struct DiagramSchema {
    pub columns: Vec<SchemaColumn>,
    pub foreign_keys: Vec<ForeignKey>,
}

#[tauri::command]
#[specta::specta]
pub async fn diagram_schema(
    state: State<'_, AppState>,
    connection_id: Uuid,
) -> Result<DiagramSchema> {
    Ok(DiagramSchema {
        columns: state
            .schema
            .all_columns(connection_id)
            .await
            .map_err(failed)?,
        foreign_keys: state
            .schema
            .foreign_keys(connection_id)
            .await
            .map_err(failed)?,
    })
}

#[tauri::command]
#[specta::specta]
pub async fn create_diagram(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: Uuid,
    name: String,
    tables: Vec<TableName>,
) -> Result<Uuid> {
    let id = state
        .diagrams
        .create(connection_id, &name, &tables)
        .await
        .map_err(failed)?;
    changed(&app, Some(id));
    Ok(id)
}

#[tauri::command]
#[specta::specta]
pub async fn rename_diagram(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    name: String,
) -> Result<()> {
    state.diagrams.rename(id, &name).await.map_err(failed)?;
    changed(&app, Some(id));
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn duplicate_diagram(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    name: String,
) -> Result<Uuid> {
    let copy = state.diagrams.duplicate(id, &name).await.map_err(failed)?;
    changed(&app, Some(copy));
    Ok(copy)
}

#[tauri::command]
#[specta::specta]
pub async fn delete_diagram(app: AppHandle, state: State<'_, AppState>, id: Uuid) -> Result<()> {
    state.diagrams.delete(id).await.map_err(failed)?;
    changed(&app, Some(id));
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn add_diagram_tables(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    tables: Vec<TableName>,
) -> Result<()> {
    state
        .diagrams
        .add_tables(id, &tables)
        .await
        .map_err(failed)?;
    changed(&app, Some(id));
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn remove_diagram_tables(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    tables: Vec<TableName>,
) -> Result<()> {
    state
        .diagrams
        .remove_tables(id, &tables)
        .await
        .map_err(failed)?;
    changed(&app, Some(id));
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn save_diagram_positions(
    state: State<'_, AppState>,
    id: Uuid,
    positions: Vec<TablePosition>,
) -> Result<()> {
    state
        .diagrams
        .save_positions(id, &positions)
        .await
        .map_err(failed)
}

#[tauri::command]
#[specta::specta]
pub async fn save_diagram_options(
    state: State<'_, AppState>,
    id: Uuid,
    options: String,
    viewport: Option<String>,
) -> Result<()> {
    state
        .diagrams
        .save_options(id, &options, viewport.as_deref())
        .await
        .map_err(failed)
}

#[tauri::command]
#[specta::specta]
pub async fn create_diagram_group(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    name: String,
    color: String,
    tables: Vec<TableName>,
) -> Result<Uuid> {
    let group = state
        .diagrams
        .create_group(id, &name, &color, &tables)
        .await
        .map_err(failed)?;
    changed(&app, Some(id));
    Ok(group)
}

#[tauri::command]
#[specta::specta]
pub async fn update_diagram_group(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    group: Uuid,
    name: String,
    color: String,
) -> Result<()> {
    state
        .diagrams
        .update_group(id, group, &name, &color)
        .await
        .map_err(failed)?;
    changed(&app, Some(id));
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn delete_diagram_group(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    group: Uuid,
) -> Result<()> {
    state
        .diagrams
        .delete_group(id, group)
        .await
        .map_err(failed)?;
    changed(&app, Some(id));
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn set_table_groups(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    changes: Vec<TableGroupChange>,
) -> Result<()> {
    state
        .diagrams
        .set_table_groups(id, &changes)
        .await
        .map_err(failed)?;
    changed(&app, Some(id));
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn group_diagram_by_schema(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
    colors: Vec<String>,
) -> Result<()> {
    state
        .diagrams
        .group_by_schema(id, &colors)
        .await
        .map_err(failed)?;
    changed(&app, Some(id));
    Ok(())
}

/// The diagram as Mermaid, DBML or a DDL sketch, from the cached schema.
#[tauri::command]
#[specta::specta]
pub async fn diagram_text(
    state: State<'_, AppState>,
    id: Uuid,
    format: TextFormat,
) -> Result<String> {
    let detail = state
        .diagrams
        .get(id)
        .await
        .map_err(failed)?
        .ok_or("The diagram was deleted.")?;
    let connection_id = detail.diagram.connection_id;
    let engine = state
        .connections
        .connection(connection_id)
        .await
        .map_err(failed)?
        .input
        .engine;
    let columns = state
        .schema
        .all_columns(connection_id)
        .await
        .map_err(failed)?;
    let keys = state
        .schema
        .foreign_keys(connection_id)
        .await
        .map_err(failed)?;

    let tables = detail
        .tables
        .iter()
        .map(|t| ExportTable {
            schema: t.schema.clone(),
            name: t.table.clone(),
            columns: columns
                .iter()
                .filter(|c| c.schema == t.schema && c.table_name == t.table)
                .cloned()
                .collect(),
            group: t
                .group_id
                .and_then(|g| detail.groups.iter().position(|x| x.id == g)),
        })
        .collect();
    let input = ExportInput {
        diagram: detail.diagram.name,
        engine,
        tables,
        keys,
        groups: detail.groups.into_iter().map(|g| g.name).collect(),
    };
    Ok(export::write(format, &input))
}

/// Writes an exported text file (SVG, Mermaid, DBML, SQL) to a path the user picked.
#[tauri::command]
#[specta::specta]
pub async fn write_text_file(path: String, text: String) -> Result<()> {
    std::fs::write(&path, text).map_err(|e| format!("could not write {path}: {e}"))
}

fn decode_png(base64: &str) -> Result<Vec<u8>> {
    let data = base64
        .strip_prefix("data:image/png;base64,")
        .unwrap_or(base64);
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| format!("the image could not be read: {e}"))
}

/// Writes a PNG (base64, optionally as a data URL) to a path the user picked.
#[tauri::command]
#[specta::specta]
pub async fn write_png_file(path: String, png: String) -> Result<()> {
    let bytes = decode_png(&png)?;
    std::fs::write(&path, bytes).map_err(|e| format!("could not write {path}: {e}"))
}

/// Puts a PNG (base64, optionally as a data URL) on the clipboard as an image.
#[tauri::command]
#[specta::specta]
pub async fn copy_png(app: AppHandle, png: String) -> Result<()> {
    let bytes = decode_png(&png)?;
    let image = tauri::image::Image::from_bytes(&bytes).map_err(failed)?;
    app.clipboard()
        .write_image(&image)
        .map_err(|e| format!("could not copy the image: {e}"))
}
