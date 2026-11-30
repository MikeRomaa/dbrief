//! Tauri app crate: thin commands that call into `dbrief-core`.

mod commands;
mod connections;
mod diagrams;
mod edit;
mod explain;
mod history;
mod run;
mod schema;
mod scripts;

use std::sync::Mutex;

use dbrief_core::connections::ConnectionRepo;
use dbrief_core::diagrams::DiagramRepo;
use dbrief_core::explain::ExplainRepo;
use dbrief_core::history::HistoryRepo;
use dbrief_core::schema::SchemaCache;
use dbrief_core::scripts::ScriptWatcher;
use dbrief_core::scripts::meta::ScriptMetaRepo;
use dbrief_core::secrets::Secrets;
use dbrief_core::session::SessionManager;
use dbrief_core::ssh::SshEnv;
use dbrief_core::{SettingsFile, Storage};
use tauri::Manager;

pub struct AppState {
    pub storage: Storage,
    pub settings: Mutex<SettingsFile>,
    pub connections: ConnectionRepo,
    pub secrets: Secrets,
    pub sessions: SessionManager,
    pub schema: SchemaCache,
    pub ssh_env: SshEnv,
    pub script_meta: ScriptMetaRepo,
    pub script_watcher: Mutex<Option<ScriptWatcher>>,
    pub history: HistoryRepo,
    pub diagrams: DiagramRepo,
    pub explain: ExplainRepo,
}

/// Builds the tauri-specta command set. Also used by the `export_bindings` test.
pub fn specta_builder() -> tauri_specta::Builder<tauri::Wry> {
    tauri_specta::Builder::<tauri::Wry>::new()
        .events(tauri_specta::collect_events![
            scripts::ScriptsChanged,
            schema::SchemaChanged,
            schema::SessionsChanged,
            history::HistoryChanged,
            diagrams::DiagramsChanged
        ])
        .commands(tauri_specta::collect_commands![
            commands::get_settings,
            commands::update_settings,
            commands::get_ui_state,
            commands::set_ui_state,
            commands::default_scripts_folder,
            commands::create_scripts_folder,
            connections::connection_tree,
            connections::get_connection,
            connections::saved_secrets,
            connections::secret_store_persistent,
            connections::create_folder,
            connections::rename_folder,
            connections::create_connection,
            connections::update_connection,
            connections::duplicate_connection,
            connections::move_item,
            connections::set_pinned,
            connections::delete_counts,
            connections::remove_item,
            connections::test_connection,
            connections::connect,
            connections::disconnect,
            connections::list_sessions,
            connections::parse_connection_url,
            connections::build_connection_url,
            connections::open_sqlite_file,
            scripts::script_tree,
            scripts::read_script,
            scripts::write_script,
            scripts::create_script,
            scripts::create_script_folder,
            scripts::rename_script,
            scripts::delete_script,
            scripts::script_meta,
            scripts::set_script_connection,
            scripts::set_script_schema,
            scripts::remember_script_params,
            run::run_statement,
            run::fetch_more,
            run::close_result,
            run::cancel_statement,
            run::transaction_state,
            run::set_transaction_mode,
            run::commit,
            run::rollback,
            run::acknowledge_lost_transaction,
            run::set_session_schema,
            run::export_result,
            schema::refresh_schema,
            schema::disconnect_connection,
            schema::schema_tree,
            schema::table_columns,
            schema::completion_columns,
            schema::search_schema,
            schema::table_structure,
            schema::object_ddl,
            schema::count_rows,
            schema::table_page,
            schema::page_value,
            schema::save_page_value,
            schema::find_in_page,
            schema::copy_page,
            schema::export_table,
            schema::table_layout,
            schema::set_table_layout,
            edit::table_edit_info,
            edit::preview_changes,
            edit::apply_changes,
            edit::stage_file,
            edit::discard_uploads,
            edit::copy_rows,
            history::list_history,
            history::get_history,
            history::earlier_runs,
            history::history_for_source,
            history::recent_history,
            history::remove_history,
            diagrams::list_diagrams,
            diagrams::get_diagram,
            diagrams::diagram_schema,
            diagrams::create_diagram,
            diagrams::rename_diagram,
            diagrams::duplicate_diagram,
            diagrams::delete_diagram,
            diagrams::add_diagram_tables,
            diagrams::remove_diagram_tables,
            diagrams::save_diagram_positions,
            diagrams::save_diagram_options,
            diagrams::create_diagram_group,
            diagrams::update_diagram_group,
            diagrams::delete_diagram_group,
            diagrams::set_table_groups,
            diagrams::group_diagram_by_schema,
            diagrams::diagram_text,
            diagrams::write_text_file,
            diagrams::write_png_file,
            diagrams::copy_png,
            explain::check_explain,
            explain::explain_statement,
            explain::get_explain_run,
            explain::explain_run_exists,
            explain::explain_runs_like,
        ])
}

/// Where the generated TypeScript bindings are written (relative to this crate).
pub const BINDINGS_PATH: &str = "../src/lib/ipc/bindings.ts";

pub fn export_bindings(builder: &tauri_specta::Builder<tauri::Wry>) {
    builder
        .export(
            specta_typescript::Typescript::default()
                .header("// @ts-nocheck\n// Generated by tauri-specta. Do not edit.\n"),
            BINDINGS_PATH,
        )
        .expect("failed to export TypeScript bindings");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = specta_builder();

    #[cfg(debug_assertions)]
    export_bindings(&builder);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(builder.invoke_handler())
        .setup(move |app| {
            builder.mount_events(app);
            let data_dir = app.path().app_data_dir()?;
            let storage = tauri::async_runtime::block_on(Storage::open(&data_dir))?;
            let storage_pool = storage.pool().clone();
            let settings = SettingsFile::load(&data_dir)?;
            let history = HistoryRepo::new(storage_pool.clone());
            let sessions = SessionManager::default();
            let handle = app.handle().clone();
            let explain = ExplainRepo::new(storage_pool.clone());
            let recorder = tauri::async_runtime::block_on(history::start(
                &handle,
                history.clone(),
                explain.clone(),
            ));
            sessions.set_history(recorder);
            app.manage(AppState {
                connections: ConnectionRepo::new(storage.pool().clone()),
                storage,
                settings: Mutex::new(settings),
                secrets: Secrets::detect(),
                sessions,
                schema: SchemaCache::new(storage_pool.clone()),
                ssh_env: SshEnv::new(&data_dir),
                script_meta: ScriptMetaRepo::new(storage_pool.clone()),
                diagrams: DiagramRepo::new(storage_pool),
                explain,
                script_watcher: Mutex::new(None),
                history,
            });
            scripts::watch(app.handle());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running dbrief");
}

#[cfg(test)]
mod tests {
    /// `cargo test` regenerates the TypeScript bindings so they never drift from the commands.
    #[test]
    fn export_bindings() {
        super::export_bindings(&super::specta_builder());
    }
}
