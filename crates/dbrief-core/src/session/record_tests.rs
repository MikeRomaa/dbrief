//! Recording statements and grid batches in history. SQLite always; PostgreSQL needs Docker.

use super::apply_tests::{info, load, set};
use super::tests::{no_ssh, sqlite_file};
use super::*;
use crate::Storage;
use crate::classify::StatementKind;
use crate::connections::{ConnectionInput, ConnectionRepo};
use crate::edit::{Change, EditBatch};
use crate::history::{
    HistoryEntry, HistoryFilter, HistoryRecorder, HistoryRepo, HistorySource, Origin, RunStatus,
    TxnState,
};
use crate::schema::ObjectKind;

struct Fixture {
    _dir: tempfile::TempDir,
    repo: HistoryRepo,
    recorder: HistoryRecorder,
    connection_id: Uuid,
    input: ConnectionInput,
}

/// An app database with one connection, and a recorder writing to it.
async fn fixture(input: ConnectionInput) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open(&dir.path().join("app")).await.unwrap();
    let connections = ConnectionRepo::new(storage.pool().clone());
    let mut stored = input.clone();
    if stored.file_path.is_none() && stored.host.is_none() {
        stored.file_path = Some("/unused.db".into());
    }
    let connection_id = connections.create_connection(stored).await.unwrap().id;
    let repo = HistoryRepo::new(storage.pool().clone());
    Fixture {
        _dir: dir,
        recorder: HistoryRecorder::start(repo.clone(), || {}),
        repo,
        connection_id,
        input,
    }
}

impl Fixture {
    async fn session(&self, credentials: &Credentials) -> Session {
        let target =
            ConnectTarget::new(self.connection_id, &self.input, credentials, &no_ssh()).unwrap();
        let mut session = Session::open(target).await.unwrap();
        session.set_history(self.recorder.clone());
        session
    }

    /// Every entry, oldest first.
    async fn entries(&self) -> Vec<HistoryEntry> {
        self.recorder.flush().await;
        let mut all = self
            .repo
            .list(&HistoryFilter::default(), None, 1000)
            .await
            .unwrap();
        all.reverse();
        all
    }
}

fn script(line: u32) -> Origin {
    Origin::Script {
        path: "a.sql".into(),
        line,
    }
}

async fn sqlite_fixture(dir: &tempfile::TempDir, level: AccessLevel) -> Fixture {
    let path = sqlite_file(dir.path()).await;
    let mut input = ConnectionInput::new("app", Engine::Sqlite, level);
    input.file_path = Some(path);
    fixture(input).await
}

#[tokio::test]
async fn records_statements_with_their_status_and_rows() {
    let dir = tempfile::tempdir().unwrap();
    let f = sqlite_fixture(&dir, AccessLevel::Rw).await;
    let mut session = f.session(&Credentials::default()).await;
    session.set_transaction_mode(TransactionMode::Auto).unwrap();

    session
        .run_from(
            "INSERT INTO items (name) VALUES ('b'), ('c')",
            10,
            script(1),
        )
        .await
        .unwrap();
    session
        .run_from("SELECT * FROM items", 2, script(2))
        .await
        .unwrap();
    session.fetch_more().await.unwrap();
    session
        .run_from("SELECT * FROM missing", 10, script(3))
        .await
        .unwrap_err();
    session
        .run_from("DROP TABLE items", 10, script(4))
        .await
        .unwrap_err();
    // Not recorded: no origin.
    session.run("SELECT 1", 10).await.unwrap();

    let entries = f.entries().await;
    assert_eq!(entries.len(), 4);

    let insert = &entries[0];
    assert_eq!(insert.kind, StatementKind::Write);
    assert_eq!(insert.status, RunStatus::Ok);
    assert_eq!(insert.rows, Some(2));
    assert_eq!(insert.txn_state, TxnState::AutoCommit);
    assert_eq!(insert.source, HistorySource::Script);
    assert_eq!(insert.source_line, Some(1));
    assert!(insert.duration_ms.is_some());

    // Fetched to the end: the full count, no "more".
    let read = &entries[1];
    assert_eq!(read.rows, Some(3));
    assert!(!read.rows_more);

    let failed = &entries[2];
    assert_eq!(failed.status, RunStatus::Error);
    assert!(failed.error_message.as_deref().unwrap().contains("missing"));

    let blocked = &entries[3];
    assert_eq!(blocked.status, RunStatus::Blocked);
    assert_eq!(blocked.kind, StatementKind::Ddl);
    assert_eq!(blocked.duration_ms, None);
}

#[tokio::test]
async fn a_read_closed_early_keeps_its_partial_count() {
    let dir = tempfile::tempdir().unwrap();
    let f = sqlite_fixture(&dir, AccessLevel::Rw).await;
    let mut session = f.session(&Credentials::default()).await;
    session
        .run_from(
            "INSERT INTO items (name) VALUES ('b'), ('c'), ('d')",
            10,
            script(1),
        )
        .await
        .unwrap();
    session.commit().await.unwrap();

    session
        .run_from("SELECT * FROM items", 2, script(2))
        .await
        .unwrap();
    session.run_from("SELECT 1", 10, script(3)).await.unwrap();

    let entries = f.entries().await;
    assert_eq!(entries[1].rows, Some(2));
    assert!(entries[1].rows_more);
}

#[tokio::test]
async fn follows_transactions_to_their_end() {
    let dir = tempfile::tempdir().unwrap();
    let f = sqlite_fixture(&dir, AccessLevel::Rw).await;
    let mut session = f.session(&Credentials::default()).await;
    assert_eq!(session.transaction_mode(), TransactionMode::Manual);

    // Manual mode: the implicit BEGIN isn't recorded; the toolbar's Commit ends the transaction.
    session
        .run_from("UPDATE items SET name = 'x'", 10, script(1))
        .await
        .unwrap();
    session
        .run_from("SELECT * FROM items", 10, script(2))
        .await
        .unwrap();
    session.commit().await.unwrap();

    // Rolled back from the toolbar.
    session
        .run_from("UPDATE items SET name = 'y'", 10, script(3))
        .await
        .unwrap();
    session.rollback().await.unwrap();

    // Typed by the user, in auto-commit mode.
    session.set_transaction_mode(TransactionMode::Auto).unwrap();
    session.run_from("BEGIN", 10, script(4)).await.unwrap();
    session
        .run_from("DELETE FROM items", 10, script(5))
        .await
        .unwrap();
    session.run_from("COMMIT", 10, script(6)).await.unwrap();
    session.run_from("SELECT 1", 10, script(7)).await.unwrap();

    // Open, then lost.
    session.run_from("BEGIN", 10, script(8)).await.unwrap();
    session.drop_connection().await;
    session
        .run_from("SELECT 2", 10, script(9))
        .await
        .unwrap_err();

    let states: Vec<_> = f
        .entries()
        .await
        .iter()
        .map(|e| (e.source_line.unwrap(), e.txn_state))
        .collect();
    assert_eq!(
        states,
        [
            (1, TxnState::Committed),
            (2, TxnState::Committed),
            (3, TxnState::RolledBack),
            (4, TxnState::Committed),
            (5, TxnState::Committed),
            (6, TxnState::Committed),
            (7, TxnState::AutoCommit),
            (8, TxnState::Lost),
            (9, TxnState::Lost),
        ]
    );
}

fn items_batch(info: &crate::edit::EditInfo, changes: Vec<Change>) -> EditBatch {
    EditBatch {
        schema: "main".into(),
        name: "items".into(),
        identity: info.identity.clone().unwrap(),
        columns: info.columns.clone(),
        changes,
    }
}

#[tokio::test]
async fn records_each_grid_batch_as_one_entry() {
    let dir = tempfile::tempdir().unwrap();
    let f = sqlite_fixture(&dir, AccessLevel::Rw).await;
    let mut session = f.session(&Credentials::default()).await;
    let info = info(&mut session, "main", "items", ObjectKind::Table).await;

    // Auto mode, committed.
    session.set_transaction_mode(TransactionMode::Auto).unwrap();
    load(&mut session, "items", None).await;
    let batch = items_batch(
        &info,
        vec![
            Change::Update {
                row: 0,
                values: vec![set("name", "uno")],
            },
            Change::Insert {
                values: vec![set("name", "two")],
            },
        ],
    );
    session.apply_edits(&batch, false).await.unwrap();

    // Auto mode, failing: the row is gone, so the batch rolls back.
    load(&mut session, "items", None).await;
    session
        .execute("DELETE FROM items WHERE id = 1")
        .await
        .unwrap();
    let failing = items_batch(
        &info,
        vec![Change::Update {
            row: 0,
            values: vec![set("name", "gone")],
        }],
    );
    session.apply_edits(&failing, false).await.unwrap_err();

    // Confirm before commit, then rolled back.
    load(&mut session, "items", None).await;
    let confirm = items_batch(
        &info,
        vec![Change::Update {
            row: 0,
            values: vec![set("name", "maybe")],
        }],
    );
    session.apply_edits(&confirm, true).await.unwrap();
    session.rollback().await.unwrap();

    // Manual mode: applied in the open transaction, then committed.
    session
        .set_transaction_mode(TransactionMode::Manual)
        .unwrap();
    load(&mut session, "items", None).await;
    session.apply_edits(&confirm, false).await.unwrap();
    session.commit().await.unwrap();

    let entries = f.entries().await;
    assert_eq!(entries.len(), 4);
    assert!(entries.iter().all(|e| e.source == HistorySource::Grid
        && e.source_path.as_deref() == Some("main.items")
        && e.kind == StatementKind::Write));

    assert_eq!(entries[0].status, RunStatus::Ok);
    assert_eq!(entries[0].rows, Some(2));
    assert_eq!(entries[0].sql.matches(';').count(), 2);
    assert_eq!(entries[0].txn_state, TxnState::Committed);

    assert_eq!(entries[1].status, RunStatus::Error);
    assert!(
        entries[1]
            .error_message
            .as_deref()
            .unwrap()
            .contains("changed or deleted")
    );
    assert_eq!(entries[1].txn_state, TxnState::RolledBack);

    assert_eq!(entries[2].status, RunStatus::Ok);
    assert_eq!(entries[2].txn_state, TxnState::RolledBack);

    assert_eq!(entries[3].txn_state, TxnState::Committed);
}

#[tokio::test]
async fn background_and_unrecorded_sessions_write_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let f = sqlite_fixture(&dir, AccessLevel::Rw).await;
    let manager = SessionManager::default();
    manager.set_history(f.recorder.clone());
    let target = ConnectTarget::new(
        f.connection_id,
        &f.input,
        &Credentials::default(),
        &no_ssh(),
    )
    .unwrap();

    let (background, _) = manager.open_background(target.clone()).await.unwrap();
    let background = manager.get(background.id).await.unwrap();
    background
        .lock()
        .await
        .run_from("SELECT 1", 10, script(1))
        .await
        .unwrap();

    let tab = manager.open(target).await.unwrap();
    let tab = manager.get(tab.id).await.unwrap();
    tab.lock()
        .await
        .run_from("SELECT 2", 10, script(2))
        .await
        .unwrap();

    let entries = f.entries().await;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].sql, "SELECT 2");
}

#[cfg(test)]
mod postgres {
    use testcontainers::ImageExt as _;
    use testcontainers::runners::AsyncRunner as _;
    use testcontainers_modules::postgres::Postgres;

    use super::super::tests::postgres::{PASSWORD, pg_input};
    use super::*;

    #[tokio::test]
    async fn postgres_recording() {
        let container = match Postgres::default().with_tag("17-alpine").start().await {
            Ok(container) => container,
            Err(e) => {
                eprintln!("skipping PostgreSQL recording tests: Docker is not available ({e})");
                return;
            }
        };
        let port = container.get_host_port_ipv4(5432).await.unwrap();
        let f = fixture(pg_input(port, AccessLevel::Ddl)).await;
        let mut session = f.session(&Credentials::password(PASSWORD)).await;

        // Manual mode: a failing statement aborts the transaction; rolling back ends it.
        session
            .run_from("CREATE TABLE t (a int PRIMARY KEY)", 10, script(1))
            .await
            .unwrap();
        session
            .run_from("INSERT INTO t VALUES (1), (1)", 10, script(2))
            .await
            .unwrap_err();
        session.rollback().await.unwrap();

        session.set_transaction_mode(TransactionMode::Auto).unwrap();
        session
            .run_from("SELECT pg_sleep(0)", 10, script(3))
            .await
            .unwrap();
        session
            .run_from("ALTER ROLE postgres PASSWORD 'postgres'", 10, script(4))
            .await
            .unwrap();

        let entries = f.entries().await;
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].kind, StatementKind::Ddl);
        assert_eq!(entries[0].txn_state, TxnState::RolledBack);
        assert_eq!(entries[1].status, RunStatus::Error);
        assert_eq!(entries[1].error_code.as_deref(), Some("23505"));
        assert_eq!(entries[1].txn_state, TxnState::RolledBack);
        assert_eq!(entries[2].txn_state, TxnState::AutoCommit);
        assert_eq!(entries[2].rows, Some(1));
        assert!(entries[3].masked);
        assert!(!entries[3].sql.contains("'postgres'"));
    }
}
