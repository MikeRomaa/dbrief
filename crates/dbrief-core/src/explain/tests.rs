//! Explain tests: which statements can be explained, the SQL built for each engine and version, plan
//! summaries, and the repo against a migrated database in a temp directory.

use uuid::Uuid;

use super::*;
use crate::Storage;
use crate::connections::{ConnectionInput, ConnectionRepo, ItemRef};
use crate::history::{HistoryRepo, now_ms};

#[test]
fn refuses_what_postgres_cant_explain() {
    let ok = [
        "SELECT 1",
        "with x as (select 1) select * from x",
        "VALUES (1)",
        "INSERT INTO t VALUES (1) RETURNING *",
        "UPDATE t SET a = 1",
        "DELETE FROM t;",
        "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE",
        "EXECUTE plan_a (1)",
        "CREATE TABLE t2 AS SELECT * FROM t",
        "CREATE MATERIALIZED VIEW v AS SELECT 1",
        // Doesn't parse: the database decides.
        "SELECT * FROM t WHERE a = ANY_THING(((",
    ];
    for sql in ok {
        assert_eq!(refusal(sql, Engine::Postgres), None, "{sql}");
    }

    let refused = [
        ("VACUUM t", "PostgreSQL can only explain"),
        ("CREATE TABLE t (a int)", "PostgreSQL can only explain"),
        ("CREATE VIEW v AS SELECT 1", "PostgreSQL can only explain"),
        ("SELECT 1; SELECT 2", "one statement at a time"),
        ("EXPLAIN SELECT 1", "already an EXPLAIN"),
        ("-- note\n explain analyze select 1", "already an EXPLAIN"),
        ("  ;  ", "no statement"),
    ];
    for (sql, message) in refused {
        let reason = refusal(sql, Engine::Postgres).unwrap_or_default();
        assert!(reason.contains(message), "{sql}: {reason}");
    }
}

#[test]
fn sqlite_explains_any_single_statement() {
    assert_eq!(refusal("CREATE TABLE t (a)", Engine::Sqlite), None);
    assert_eq!(refusal("DELETE FROM t", Engine::Sqlite), None);
    assert!(refusal("SELECT 1; SELECT 2", Engine::Sqlite).is_some());
    assert!(refusal("explain query plan select 1", Engine::Sqlite).is_some());
}

#[test]
fn check_reports_kind_and_whether_analyze_is_allowed() {
    let delete = check("DELETE FROM t", Engine::Postgres, AccessLevel::Ro);
    assert_eq!(delete.kind, StatementKind::Write);
    assert!(!delete.analyze_allowed);
    assert_eq!(delete.refused, None);

    assert!(check("DELETE FROM t", Engine::Postgres, AccessLevel::Rw).analyze_allowed);
    assert!(check("SELECT 1", Engine::Postgres, AccessLevel::Ro).analyze_allowed);
    assert!(
        !check(
            "CREATE TABLE a AS SELECT 1",
            Engine::Postgres,
            AccessLevel::Rw
        )
        .analyze_allowed
    );
    // SQLite never analyzes.
    assert!(!check("SELECT 1", Engine::Sqlite, AccessLevel::Ddl).analyze_allowed);
}

#[test]
fn reads_postgres_major_versions() {
    assert_eq!(postgres_major("PostgreSQL 17.2"), Some(17));
    assert_eq!(postgres_major("PostgreSQL 12beta1"), Some(12));
    assert_eq!(postgres_major("PostgreSQL 9.6.24"), Some(9));
    assert_eq!(postgres_major("SQLite 3.46.0"), Some(3));
    assert_eq!(postgres_major("unknown"), None);
}

#[test]
fn builds_explain_sql_per_engine_and_version() {
    let analyze = ExplainOptions {
        analyze: true,
        verbose: false,
    };
    let both = ExplainOptions {
        analyze: true,
        verbose: true,
    };
    let estimates = ExplainOptions::default();

    assert_eq!(
        explain_sql("SELECT 1;  ", Engine::Postgres, "PostgreSQL 17.2", analyze),
        "EXPLAIN (ANALYZE, BUFFERS, SETTINGS, FORMAT JSON) SELECT 1"
    );
    assert_eq!(
        explain_sql("SELECT 1", Engine::Postgres, "PostgreSQL 11.9", both),
        "EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) SELECT 1"
    );
    assert_eq!(
        explain_sql("SELECT 1", Engine::Postgres, "PostgreSQL 16.1", estimates),
        "EXPLAIN (SETTINGS, FORMAT JSON) SELECT 1"
    );
    // Verbose is PostgreSQL only; SQLite ignores the options.
    assert_eq!(
        explain_sql("SELECT 1;", Engine::Sqlite, "SQLite 3.46.0", both),
        "EXPLAIN QUERY PLAN SELECT 1"
    );
}

#[test]
fn summarizes_postgres_plans() {
    let analyzed = r#"[{"Plan": {"Node Type": "Seq Scan", "Plan Rows": 10, "Actual Rows": 4,
        "Actual Loops": 1}, "Planning Time": 0.25, "Execution Time": 1.5}]"#;
    assert_eq!(
        summary(analyzed, Engine::Postgres),
        (Some(0.25), Some(1.5), Some(4))
    );

    let estimates = r#"[{"Plan": {"Node Type": "Seq Scan", "Plan Rows": 10}}]"#;
    assert_eq!(summary(estimates, Engine::Postgres), (None, None, None));
    assert_eq!(summary("not json", Engine::Postgres), (None, None, None));
    assert_eq!(summary("[]", Engine::Sqlite), (None, None, None));
}

#[test]
fn sqlite_rows_become_a_json_array() {
    let rows = vec![
        vec![
            Some("2".into()),
            Some("0".into()),
            Some("0".into()),
            Some("SCAN t".into()),
        ],
        vec![
            Some("5".into()),
            Some("2".into()),
            None,
            Some("USE TEMP B-TREE FOR ORDER BY".into()),
        ],
    ];
    let plan: serde_json::Value = serde_json::from_str(&sqlite_plan(&rows)).unwrap();
    assert_eq!(
        plan,
        serde_json::json!([
            {"id": 2, "parent": 0, "detail": "SCAN t"},
            {"id": 5, "parent": 2, "detail": "USE TEMP B-TREE FOR ORDER BY"},
        ])
    );
}

struct Fixture {
    _dir: tempfile::TempDir,
    storage: Storage,
    repo: ExplainRepo,
    connections: ConnectionRepo,
}

async fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open(&dir.path().join("app")).await.unwrap();
    Fixture {
        repo: ExplainRepo::new(storage.pool().clone()),
        connections: ConnectionRepo::new(storage.pool().clone()),
        storage,
        _dir: dir,
    }
}

impl Fixture {
    async fn connection(&self) -> Uuid {
        let mut input = ConnectionInput::new("pg", Engine::Postgres, AccessLevel::Rw);
        input.host = Some("localhost".into());
        self.connections.create_connection(input).await.unwrap().id
    }
}

fn new_run(connection_id: Uuid, sql: &str, at_ms: i64) -> NewExplainRun {
    NewExplainRun {
        id: Uuid::new_v4(),
        connection_id,
        started_at_ms: at_ms,
        duration_ms: 3.0,
        sql: sql.into(),
        schema: Some("app".into()),
        options: ExplainOptions {
            analyze: true,
            verbose: false,
        },
        engine: Engine::Postgres,
        server_version: "PostgreSQL 17.2".into(),
        plan: r#"[{"Plan": {"Node Type": "Result", "Actual Rows": 1, "Actual Loops": 1},
            "Planning Time": 0.1, "Execution Time": 0.2}]"#
            .into(),
        origin: Origin::Script {
            path: "a.sql".into(),
            line: 3,
        },
    }
}

#[tokio::test]
async fn saves_and_reads_runs() {
    let f = fixture().await;
    let connection = f.connection().await;
    let new = new_run(connection, "  SELECT 1;  ", now_ms());

    let saved = f.repo.save(&new).await.unwrap();
    assert_eq!(saved.id, new.id);
    assert_eq!(saved.sql, "SELECT 1;");
    assert_eq!(saved.schema.as_deref(), Some("app"));
    assert_eq!(saved.options, new.options);
    assert_eq!(saved.engine, Engine::Postgres);
    assert_eq!(saved.planning_ms, Some(0.1));
    assert_eq!(saved.execution_ms, Some(0.2));
    assert_eq!(saved.rows, Some(1));
    assert_eq!(saved.origin, new.origin);
    assert!(saved.started_at.ends_with('Z'), "{}", saved.started_at);

    assert_eq!(f.repo.get(new.id).await.unwrap(), Some(saved));
    assert!(f.repo.exists(new.id).await.unwrap());
    assert_eq!(f.repo.get(Uuid::new_v4()).await.unwrap(), None);
    assert!(!f.repo.exists(Uuid::new_v4()).await.unwrap());

    // History as the source.
    let mut from_history = new_run(connection, "SELECT 2", now_ms());
    from_history.origin = Origin::History { entry: 41 };
    let saved = f.repo.save(&from_history).await.unwrap();
    assert_eq!(saved.origin, Origin::History { entry: 41 });
}

#[tokio::test]
async fn lists_runs_of_the_same_statement_across_connections() {
    let f = fixture().await;
    let staging = f.connection().await;
    let production = f.connection().await;
    let now = now_ms();

    let first = f
        .repo
        .save(&new_run(staging, "SELECT * FROM t", now - 3000))
        .await
        .unwrap();
    let second = f
        .repo
        .save(&new_run(production, "select * from t", now - 2000))
        .await
        .unwrap();
    // Same statement, other layout: same fingerprint.
    let third = f
        .repo
        .save(&new_run(production, "SELECT *\n  FROM t;", now - 1000))
        .await
        .unwrap();
    f.repo
        .save(&new_run(staging, "SELECT * FROM other", now))
        .await
        .unwrap();

    let like = f.repo.same_statement(first.id, 50).await.unwrap();
    let ids: Vec<Uuid> = like.iter().map(|r| r.id).collect();
    // `select * from t` differs in case, so it's another statement (as in history).
    assert_eq!(ids, vec![third.id]);
    assert_eq!(like[0].connection_id, production);
    assert_eq!(like[0].execution_ms, Some(0.2));

    assert!(
        f.repo
            .same_statement(second.id, 50)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        f.repo
            .same_statement(Uuid::new_v4(), 50)
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn prunes_old_runs_and_cascades_with_the_connection() {
    let f = fixture().await;
    let connection = f.connection().await;
    let day = 24 * 60 * 60 * 1000;
    let now = now_ms();

    let old = f
        .repo
        .save(&new_run(connection, "SELECT 1", now - 91 * day))
        .await
        .unwrap();
    let recent = f
        .repo
        .save(&new_run(connection, "SELECT 1", now - 89 * day))
        .await
        .unwrap();
    assert_eq!(f.repo.prune(90).await.unwrap(), 1);
    assert!(f.repo.get(old.id).await.unwrap().is_none());
    assert!(f.repo.get(recent.id).await.unwrap().is_some());

    let counts = f
        .connections
        .delete_counts(ItemRef::Connection(connection))
        .await
        .unwrap();
    assert_eq!(counts.plans, 1);

    f.connections
        .delete(ItemRef::Connection(connection))
        .await
        .unwrap();
    assert!(f.repo.get(recent.id).await.unwrap().is_none());
    // History is unaffected by the explain table.
    let history = HistoryRepo::new(f.storage.pool().clone());
    assert_eq!(history.prune(90).await.unwrap(), 0);
}
