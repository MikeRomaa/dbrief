//! History tests: SQL helpers, and the repo and recorder against a migrated database in a temp
//! directory.

use uuid::Uuid;

use super::*;
use crate::Storage;
use crate::connections::{AccessLevel, ConnectionInput, ConnectionRepo, Engine, ItemRef};

#[test]
fn fingerprint_ignores_layout_but_not_content() {
    let base = fingerprint("SELECT * FROM t WHERE a = 1");
    assert_eq!(fingerprint("select_x"), fingerprint("select_x;"));
    assert_eq!(base, fingerprint("  SELECT *\n\tFROM t   WHERE a = 1;  "));
    assert_eq!(
        base,
        fingerprint("SELECT * -- all\nFROM t /* note */ WHERE a = 1;;")
    );
    assert_ne!(base, fingerprint("SELECT * FROM t WHERE a = 2"));
    assert_ne!(base, fingerprint("select * from t where a = 1"));

    // Whitespace inside strings, quoted names and dollar quotes counts.
    assert_ne!(fingerprint("SELECT 'a  b'"), fingerprint("SELECT 'a b'"));
    assert_ne!(
        fingerprint(r#"SELECT "a  b""#),
        fingerprint(r#"SELECT "a b""#)
    );
    assert_ne!(
        fingerprint("SELECT $$a  b$$"),
        fingerprint("SELECT $$a b$$")
    );
    // A comment marker inside a string is text.
    assert_ne!(fingerprint("SELECT '--x'"), fingerprint("SELECT '--y'"));
    // Positional parameters aren't dollar quotes.
    assert_eq!(fingerprint("SELECT $1, $2"), fingerprint("SELECT  $1,  $2"));
}

#[test]
fn masks_passwords_in_role_statements() {
    assert_eq!(
        mask_passwords("ALTER ROLE app WITH PASSWORD 'secret'"),
        ("ALTER ROLE app WITH PASSWORD '••••••'".to_owned(), true)
    );
    assert_eq!(
        mask_passwords("create user bob encrypted password 'it''s' valid until 'infinity'"),
        (
            "create user bob encrypted password '••••••' valid until 'infinity'".to_owned(),
            true
        )
    );
    assert_eq!(
        mask_passwords("/* x */ CREATE ROLE a PASSWORD E'a\\'b' LOGIN"),
        (
            "/* x */ CREATE ROLE a PASSWORD '••••••' LOGIN".to_owned(),
            true
        )
    );
    assert_eq!(
        mask_passwords("ALTER ROLE a PASSWORD NULL"),
        ("ALTER ROLE a PASSWORD NULL".to_owned(), false)
    );
    assert_eq!(
        mask_passwords("UPDATE users SET password = 'x'"),
        ("UPDATE users SET password = 'x'".to_owned(), false)
    );
    assert_eq!(
        mask_passwords("SELECT 'ALTER ROLE a PASSWORD ''x'''"),
        ("SELECT 'ALTER ROLE a PASSWORD ''x'''".to_owned(), false)
    );
}

#[test]
fn truncates_at_a_character_boundary() {
    let short = "SELECT 1";
    assert_eq!(truncate(short), (short, false));

    let long = "é".repeat(SQL_LIMIT);
    let (kept, cut) = truncate(&long);
    assert!(cut);
    assert!(kept.len() <= SQL_LIMIT && kept.len() >= SQL_LIMIT - 1);
}

struct Fixture {
    _dir: tempfile::TempDir,
    storage: Storage,
    repo: HistoryRepo,
    connections: ConnectionRepo,
    a: Uuid,
    b: Uuid,
}

async fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open(dir.path()).await.unwrap();
    let connections = ConnectionRepo::new(storage.pool().clone());
    let mut ids = Vec::new();
    for name in ["a", "b"] {
        let mut input = ConnectionInput::new(name, Engine::Sqlite, AccessLevel::Rw);
        input.file_path = Some(format!("/data/{name}.db"));
        ids.push(connections.create_connection(input).await.unwrap().id);
    }
    Fixture {
        _dir: dir,
        repo: HistoryRepo::new(storage.pool().clone()),
        storage,
        connections,
        a: ids[0],
        b: ids[1],
    }
}

fn entry(connection_id: Uuid, sql: &str, at_ms: i64) -> NewEntry {
    NewEntry {
        connection_id,
        started_at_ms: at_ms,
        duration_ms: Some(1.5),
        sql: sql.to_owned(),
        kind: crate::classify::classify(sql, Engine::Sqlite),
        status: RunStatus::Ok,
        error_code: None,
        error_message: None,
        rows: Some(1),
        rows_more: false,
        origin: Origin::Script {
            path: "a.sql".into(),
            line: 3,
        },
        txn_id: None,
        txn_state: TxnState::AutoCommit,
        explain_run: None,
    }
}

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

#[tokio::test]
async fn stores_and_reads_back_an_entry() {
    let f = fixture().await;
    let mut new = entry(f.a, "  ALTER USER x PASSWORD 'p';  ", now_ms());
    new.status = RunStatus::Error;
    new.error_code = Some("42601".into());
    new.error_message = Some("syntax error".into());
    let id = f.repo.insert(&new).await.unwrap();

    let got = f.repo.get(id).await.unwrap().unwrap();
    assert_eq!(got.sql, "ALTER USER x PASSWORD '••••••';");
    assert!(got.masked && !got.truncated);
    assert_eq!(got.kind, crate::classify::StatementKind::Ddl);
    assert_eq!(got.status, RunStatus::Error);
    assert_eq!(got.error_code.as_deref(), Some("42601"));
    assert_eq!(got.source, HistorySource::Script);
    assert_eq!(got.source_path.as_deref(), Some("a.sql"));
    assert_eq!(got.source_line, Some(3));
    assert_eq!(got.connection_id, f.a);
    assert!(got.started_at.ends_with('Z') && got.started_at.contains('T'));
    assert_eq!(f.repo.get(id + 100).await.unwrap(), None);

    let long = format!("SELECT '{}'", "x".repeat(SQL_LIMIT));
    let id = f.repo.insert(&entry(f.a, &long, now_ms())).await.unwrap();
    let got = f.repo.get(id).await.unwrap().unwrap();
    assert!(got.truncated);
    assert_eq!(got.sql.len(), SQL_LIMIT);
}

#[tokio::test]
async fn filters_combine_and_pages_follow_each_other() {
    let f = fixture().await;
    let now = now_ms();
    f.repo
        .insert(&entry(f.a, "SELECT * FROM orders", now - 5000))
        .await
        .unwrap();
    f.repo
        .insert(&entry(f.a, "UPDATE orders SET paid = 1", now - 4000))
        .await
        .unwrap();
    f.repo
        .insert(&entry(f.b, "CREATE TABLE notes (a)", now - 3000))
        .await
        .unwrap();
    let mut failed = entry(f.b, "SELECT * FROM missing", now - 2000);
    failed.status = RunStatus::Error;
    f.repo.insert(&failed).await.unwrap();
    f.repo
        .insert(&entry(f.a, "SELECT '100%_done\\'", now - 1000))
        .await
        .unwrap();

    let sqls = |entries: Vec<HistoryEntry>| -> Vec<String> {
        entries.into_iter().map(|e| e.sql).collect()
    };
    let list = |filter: HistoryFilter| {
        let repo = f.repo.clone();
        async move { sqls(repo.list(&filter, None, 100).await.unwrap()) }
    };

    assert_eq!(list(HistoryFilter::default()).await.len(), 5);
    assert_eq!(
        list(HistoryFilter {
            kind: KindFilter::Writes,
            ..Default::default()
        })
        .await,
        ["CREATE TABLE notes (a)", "UPDATE orders SET paid = 1"]
    );
    assert_eq!(
        list(HistoryFilter {
            kind: KindFilter::Errors,
            ..Default::default()
        })
        .await,
        ["SELECT * FROM missing"]
    );
    assert_eq!(
        list(HistoryFilter {
            kind: KindFilter::Reads,
            connection_id: Some(f.a),
            search: Some(" ORDERS ".into()),
        })
        .await,
        ["SELECT * FROM orders"]
    );
    // LIKE wildcards in the search are literal.
    assert_eq!(
        list(HistoryFilter {
            search: Some("%_d".into()),
            ..Default::default()
        })
        .await,
        ["SELECT '100%_done\\'"]
    );
    assert_eq!(
        list(HistoryFilter {
            search: Some("\\".into()),
            ..Default::default()
        })
        .await
        .len(),
        1
    );

    // Keyset paging, including entries that share a start time.
    for _ in 0..3 {
        f.repo.insert(&entry(f.a, "SELECT 1", now)).await.unwrap();
    }
    let mut seen = Vec::new();
    let mut cursor = None;
    loop {
        let page = f
            .repo
            .list(&HistoryFilter::default(), cursor.as_ref(), 2)
            .await
            .unwrap();
        let Some(last) = page.last() else { break };
        cursor = Some(HistoryCursor {
            started_at: last.started_at.clone(),
            id: last.id,
        });
        seen.extend(page.iter().map(|e| e.id));
    }
    assert_eq!(seen.len(), 8);
    let mut sorted = seen.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_eq!(sorted.len(), 8);
}

#[tokio::test]
async fn finds_runs_of_the_same_statement_and_by_source() {
    let f = fixture().await;
    let now = now_ms();
    let first = f
        .repo
        .insert(&entry(f.a, "SELECT * FROM t", now - 2000))
        .await
        .unwrap();
    let second = f
        .repo
        .insert(&entry(f.b, "select_ignored", now - 1500))
        .await
        .unwrap();
    let third = f
        .repo
        .insert(&entry(f.b, "SELECT *\n  FROM t;", now - 1000))
        .await
        .unwrap();
    let mut grid = entry(f.a, "UPDATE t SET a = 1", now);
    grid.origin = Origin::Grid {
        schema: "main".into(),
        table: "t".into(),
    };
    let grid = f.repo.insert(&grid).await.unwrap();

    let ids = |entries: Vec<HistoryEntry>| entries.into_iter().map(|e| e.id).collect::<Vec<_>>();
    assert_eq!(
        ids(f.repo.same_statement(first, 10).await.unwrap()),
        [third]
    );
    assert_eq!(
        ids(f.repo.same_statement(third, 10).await.unwrap()),
        [first]
    );
    assert!(f.repo.same_statement(second, 10).await.unwrap().is_empty());

    assert_eq!(
        ids(f
            .repo
            .for_source(HistorySource::Script, "a.sql", None, 10)
            .await
            .unwrap()),
        [third, second, first]
    );
    assert_eq!(
        ids(f
            .repo
            .for_source(HistorySource::Grid, "main.t", Some(f.a), 10)
            .await
            .unwrap()),
        [grid]
    );
    assert!(
        f.repo
            .for_source(HistorySource::Grid, "main.t", Some(f.b), 10)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn prunes_sweeps_removes_and_cascades() {
    let f = fixture().await;
    let now = now_ms();
    let old = f
        .repo
        .insert(&entry(f.a, "SELECT 'old'", now - 91 * DAY_MS))
        .await
        .unwrap();
    let kept = f
        .repo
        .insert(&entry(f.a, "SELECT 'kept'", now - 89 * DAY_MS))
        .await
        .unwrap();
    let mut open = entry(f.b, "UPDATE t SET a = 1", now);
    open.txn_id = Some("t1".into());
    open.txn_state = TxnState::Open;
    let open = f.repo.insert(&open).await.unwrap();

    assert_eq!(f.repo.prune(RETENTION_DAYS).await.unwrap(), 1);
    assert_eq!(f.repo.get(old).await.unwrap(), None);
    assert!(f.repo.get(kept).await.unwrap().is_some());

    f.repo
        .end_transaction("t1", TxnState::Committed)
        .await
        .unwrap();
    assert_eq!(
        f.repo.get(open).await.unwrap().unwrap().txn_state,
        TxnState::Committed
    );
    f.repo.end_transaction("t1", TxnState::Open).await.unwrap();
    assert_eq!(f.repo.sweep_open().await.unwrap(), 1);
    assert_eq!(
        f.repo.get(open).await.unwrap().unwrap().txn_state,
        TxnState::RolledBack
    );

    assert!(f.repo.remove(kept).await.unwrap());
    assert!(!f.repo.remove(kept).await.unwrap());

    let counts = f
        .connections
        .delete_counts(ItemRef::Connection(f.b))
        .await
        .unwrap();
    assert_eq!(counts.history, 1);
    f.connections
        .delete(ItemRef::Connection(f.b))
        .await
        .unwrap();
    assert_eq!(f.repo.get(open).await.unwrap(), None);
    f.storage.close().await;
}

#[tokio::test]
async fn recorder_writes_in_order_and_updates_row_counts() {
    let f = fixture().await;
    let writes = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = writes.clone();
    let recorder = HistoryRecorder::start(f.repo.clone(), move || {
        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    });

    let mut read = entry(f.a, "SELECT * FROM t", now_ms());
    read.rows = Some(50);
    read.rows_more = true;
    read.txn_id = Some("t1".into());
    read.txn_state = TxnState::Open;
    let token = recorder.record(read);
    recorder.end_transaction("t1".into(), TxnState::RolledBack);
    recorder.set_rows(token, 120);
    recorder.flush().await;

    let all = f
        .repo
        .list(&HistoryFilter::default(), None, 10)
        .await
        .unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].rows, Some(120));
    assert!(!all[0].rows_more);
    assert_eq!(all[0].txn_state, TxnState::RolledBack);
    assert_eq!(writes.load(std::sync::atomic::Ordering::SeqCst), 3);

    // A failed write (the database is closed) doesn't stop the recorder.
    f.storage.close().await;
    recorder.record(entry(f.a, "SELECT 2", now_ms()));
    recorder.flush().await;
    assert_eq!(writes.load(std::sync::atomic::Ordering::SeqCst), 3);
}
