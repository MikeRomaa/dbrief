//! Core of dbrief: app storage, migrations, settings, connections, database engines, secrets, sessions,
//! SSH tunnels, and the scripts folder. Has no Tauri dependency.

pub mod actions;
pub mod classify;
pub mod connections;
pub mod diagrams;
pub mod edit;
pub mod engine;
pub mod explain;
pub mod export;
pub mod grid;
pub mod history;
pub mod query;
pub mod schema;
pub mod scripts;
pub mod secrets;
pub mod session;
pub mod settings;
pub mod ssh;
pub mod storage;

pub use settings::{Settings, SettingsFile, SettingsLoad};
pub use storage::Storage;
