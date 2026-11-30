//! Explaining statements: plans on both engines, the rollback on every path, access levels, refused
//! statements and history entries. SQLite always; PostgreSQL needs Docker.
//!
//! With `DBRIEF_WRITE_FIXTURES=1`, the runs also write their plans to `tests/lib/explain/fixtures`,
//! which the frontend's plan model tests read.

use std::path::PathBuf;
use std::time::Duration;

use super::tests::{no_ssh, sqlite_file};
use super::*;
use crate::Storage;
use crate::connections::{ConnectionInput, ConnectionRepo};
use crate::explain::{ExplainOptions, ExplainOutcome, ExplainRequest};
use crate::history::{HistoryEntry, HistoryFilter, HistoryRecorder, HistoryRepo, Origin};

struct Fixture {
    _dir: tempfile::TempDir,
    repo: HistoryRepo,
    recorder: HistoryRecorder,
    connection_id: Uuid,
    input: ConnectionInput,
}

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

fn request(sql: &str, analyze: bool, verbose: bool) -> ExplainRequest {
    ExplainRequest {
        id: Uuid::new_v4(),
        sql: sql.into(),
        options: ExplainOptions { analyze, verbose },
        schema: None,
        origin: Origin::Script {
            path: "a.sql".into(),
            line: 1,
        },
    }
}

/// Writes a plan for the frontend tests when asked to.
fn write_fixture(name: &str, outcome: &ExplainOutcome) {
    if std::env::var_os("DBRIEF_WRITE_FIXTURES").is_none() {
        return;
    }
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/lib/explain/fixtures");
    std::fs::create_dir_all(&dir).unwrap();
    let plan: serde_json::Value = serde_json::from_str(&outcome.run.plan).unwrap();
    let fixture = serde_json::json!({
        "engine": outcome.run.engine.as_str(),
        "analyze": outcome.run.options.analyze,
        "verbose": outcome.run.options.verbose,
        "sql": outcome.run.sql,
        "plan": plan,
    });
    std::fs::write(
        dir.join(format!("{name}.json")),
        serde_json::to_string_pretty(&fixture).unwrap() + "\n",
    )
    .unwrap();
}

fn plan_rows(outcome: &ExplainOutcome) -> Vec<serde_json::Value> {
    serde_json::from_str::<Vec<serde_json::Value>>(&outcome.run.plan).unwrap()
}

async fn sqlite_fixture(dir: &tempfile::TempDir, level: AccessLevel) -> Fixture {
    let path = sqlite_file(dir.path()).await;
    let mut input = ConnectionInput::new("app", Engine::Sqlite, level);
    input.file_path = Some(path);
    fixture(input).await
}

#[tokio::test]
async fn sqlite_plans_come_from_explain_query_plan() {
    let dir = tempfile::tempdir().unwrap();
    let f = sqlite_fixture(&dir, AccessLevel::Ddl).await;
    let mut session = f.session(&Credentials::default()).await;
    session
        .execute(
            r#"
            CREATE TABLE
                tags (item_id INTEGER REFERENCES items (id), tag TEXT);
            CREATE INDEX
                tags_item ON tags (item_id);
            "#,
        )
        .await
        .unwrap();

    let join = session
        .explain(&request(
            "SELECT i.name, t.tag FROM items i JOIN tags t ON t.item_id = i.id ORDER BY t.tag;",
            true,
            true,
        ))
        .await
        .unwrap();
    // SQLite never analyzes or adds Verbose.
    assert_eq!(join.run.options, ExplainOptions::default());
    assert_eq!(join.analyze_blocked, None);
    assert_eq!(join.run.engine, Engine::Sqlite);
    let rows = plan_rows(&join);
    let details: Vec<&str> = rows.iter().map(|r| r["detail"].as_str().unwrap()).collect();
    assert!(details.iter().any(|d| d.starts_with("SCAN")), "{details:?}");
    assert!(
        details.iter().any(|d| d.contains("USING INDEX tags_item")
            || d.contains("USING INTEGER PRIMARY KEY")),
        "{details:?}"
    );
    assert!(
        details.iter().any(|d| d.contains("TEMP B-TREE")),
        "{details:?}"
    );
    write_fixture("sqlite-join", &join);

    let subquery = session
        .explain(&request(
            "SELECT name FROM items WHERE id IN (SELECT item_id FROM tags WHERE tag = 'a')",
            false,
            false,
        ))
        .await
        .unwrap();
    let rows = plan_rows(&subquery);
    // The subquery's steps sit under a parent step.
    assert!(
        rows.iter().any(|r| r["parent"].as_i64() != Some(0)),
        "{rows:?}"
    );
    write_fixture("sqlite-subquery", &subquery);

    let compound = session
        .explain(&request(
            "SELECT name FROM items UNION SELECT tag FROM tags",
            false,
            false,
        ))
        .await
        .unwrap();
    assert!(
        plan_rows(&compound)
            .iter()
            .any(|r| r["detail"].as_str().unwrap().contains("COMPOUND")),
        "{}",
        compound.run.plan
    );
    write_fixture("sqlite-compound", &compound);

    // A constant row is one step; a statement with nothing to plan has no rows.
    let constant = session
        .explain(&request("SELECT 1", false, false))
        .await
        .unwrap();
    assert_eq!(plan_rows(&constant).len(), 1, "{}", constant.run.plan);
    let empty = session
        .explain(&request("CREATE TABLE later (a)", false, false))
        .await
        .unwrap();
    assert!(plan_rows(&empty).is_empty(), "{}", empty.run.plan);

    // A write is only planned, never run.
    session
        .explain(&request("DELETE FROM items", false, false))
        .await
        .unwrap();
    let count = session
        .fetch_text("SELECT CAST(count(*) AS TEXT) FROM items")
        .await;
    assert_eq!(count.unwrap(), "1");

    let entries = f.entries().await;
    assert_eq!(entries.len(), 6);
    assert!(
        entries[0]
            .sql
            .starts_with("EXPLAIN QUERY PLAN SELECT i.name")
    );
    assert_eq!(entries[0].explain_run, Some(join.run.id));
    assert_eq!(entries[0].txn_state, crate::history::TxnState::AutoCommit);
}

#[tokio::test]
async fn refused_statements_send_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let f = sqlite_fixture(&dir, AccessLevel::Rw).await;
    let mut session = f.session(&Credentials::default()).await;

    for sql in ["SELECT 1; SELECT 2", "EXPLAIN SELECT 1"] {
        let error = session
            .explain(&request(sql, false, false))
            .await
            .unwrap_err();
        assert!(matches!(error, SessionError::Invalid(_)), "{sql}: {error}");
    }

    let mut grid = request("SELECT 1", false, false);
    grid.origin = Origin::Grid {
        schema: "main".into(),
        table: "items".into(),
    };
    assert!(session.explain(&grid).await.is_err());

    // A user transaction stays its own: explain refuses to nest one.
    session
        .set_transaction_mode(TransactionMode::Manual)
        .unwrap();
    session
        .run("UPDATE items SET name = 'x'", 10)
        .await
        .unwrap();
    assert!(session.in_transaction());
    assert!(
        session
            .explain(&request("SELECT 1", false, false))
            .await
            .is_err()
    );

    assert!(f.entries().await.iter().all(|e| e.explain_run.is_none()));
}

#[tokio::test]
async fn sqlite_failures_are_recorded_but_return_errors() {
    let dir = tempfile::tempdir().unwrap();
    let f = sqlite_fixture(&dir, AccessLevel::Rw).await;
    let mut session = f.session(&Credentials::default()).await;

    let missing = request("SELECT * FROM missing", false, false);
    let error = session.explain(&missing).await.unwrap_err();
    assert!(matches!(error, SessionError::Query(_)), "{error}");

    // The session keeps working.
    session
        .explain(&request("SELECT * FROM items", false, false))
        .await
        .unwrap();

    let entries = f.entries().await;
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].status, crate::history::RunStatus::Error);
    assert_eq!(entries[0].explain_run, Some(missing.id));
}

mod postgres {
    use testcontainers::ImageExt as _;
    use testcontainers::runners::AsyncRunner as _;
    use testcontainers_modules::postgres::Postgres;

    use super::super::tests::postgres::{PASSWORD, pg_input};
    use super::*;
    use crate::classify::StatementKind;
    use crate::history::{RunStatus, TxnState};

    fn find<'a>(node: &'a serde_json::Value, ty: &str) -> Option<&'a serde_json::Value> {
        if node["Node Type"] == ty {
            return Some(node);
        }
        node["Plans"]
            .as_array()
            .into_iter()
            .flatten()
            .find_map(|child| find(child, ty))
    }

    fn root(outcome: &ExplainOutcome) -> serde_json::Value {
        plan_rows(outcome)[0]["Plan"].clone()
    }

    /// All PostgreSQL scenarios share one container, since starting one takes a few seconds.
    #[tokio::test]
    async fn postgres_explain() {
        let container = match Postgres::default().with_tag("17-alpine").start().await {
            Ok(container) => container,
            Err(e) => {
                eprintln!("skipping PostgreSQL explain tests: Docker is not available ({e})");
                return;
            }
        };
        let port = container.get_host_port_ipv4(5432).await.unwrap();
        let credentials = Credentials::password(PASSWORD);

        let rw = fixture(pg_input(port, AccessLevel::Ddl)).await;
        let mut session = rw.session(&credentials).await;
        session
            .execute(
                r#"
                CREATE SCHEMA app;
                CREATE TABLE app.customers (id int PRIMARY KEY, region text NOT NULL);
                CREATE TABLE app.orders (
                    id int PRIMARY KEY,
                    customer_id int NOT NULL REFERENCES app.customers (id),
                    status text NOT NULL,
                    amount numeric NOT NULL
                );
                CREATE TABLE app.audit (order_id int, at timestamptz DEFAULT now());
                CREATE FUNCTION app.audit_order() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    INSERT INTO app.audit (order_id) VALUES (NEW.id);
                    RETURN NEW;
                END $$;
                CREATE TRIGGER orders_audit AFTER INSERT ON app.orders
                    FOR EACH ROW EXECUTE FUNCTION app.audit_order();
                INSERT INTO app.customers
                    SELECT i, (ARRAY['north', 'south', 'east', 'west'])[1 + i % 4]
                    FROM generate_series(1, 2000) i;
                ALTER TABLE app.orders DISABLE TRIGGER orders_audit;
                INSERT INTO app.orders
                    SELECT i, 1 + i % 2000, CASE WHEN i % 10 = 0 THEN 'open' ELSE 'paid' END, i % 500
                    FROM generate_series(1, 200000) i;
                ALTER TABLE app.orders ENABLE TRIGGER orders_audit;
                ANALYZE;
                "#,
            )
            .await
            .unwrap();

        // A read with Analyze: actual times, buffers and settings; rolled back.
        let read = session
            .explain(&request(
                "SELECT c.region, count(*), sum(o.amount) FROM app.orders o \
                 JOIN app.customers c ON c.id = o.customer_id GROUP BY c.region ORDER BY 2 DESC;",
                true,
                false,
            ))
            .await
            .unwrap();
        assert!(read.run.options.analyze);
        let top = &plan_rows(&read)[0];
        assert!(top["Execution Time"].as_f64().is_some(), "{top}");
        assert!(top["Planning Time"].as_f64().is_some(), "{top}");
        assert!(root(&read)["Shared Hit Blocks"].is_number(), "{top}");
        assert!(top.get("Settings").is_some(), "{top}");
        assert!(read.run.sql.ends_with("DESC;"), "{}", read.run.sql);
        write_fixture("pg-aggregate", &read);

        // Parallel plans need less setup cost than the defaults on this small table.
        session
            .execute(
                "SET parallel_setup_cost = 0; SET parallel_tuple_cost = 0; \
                 SET min_parallel_table_scan_size = 0; SET max_parallel_workers_per_gather = 2;",
            )
            .await
            .unwrap();
        let parallel = session
            .explain(&request(
                "SELECT o.status, count(*) FROM app.orders o JOIN app.customers c \
                 ON c.id = o.customer_id WHERE c.region <> 'east' GROUP BY o.status",
                true,
                false,
            ))
            .await
            .unwrap();
        let parallel_root = root(&parallel);
        let gather =
            find(&parallel_root, "Gather").or_else(|| find(&parallel_root, "Gather Merge"));
        assert!(gather.is_some(), "{}", parallel.run.plan);
        write_fixture("pg-parallel", &parallel);
        session.execute("RESET ALL").await.unwrap();

        // Nested loop with many loops.
        session
            .execute("SET enable_hashjoin = off; SET enable_mergejoin = off")
            .await
            .unwrap();
        let nested = session
            .explain(&request(
                "SELECT o.id, c.region FROM app.orders o JOIN app.customers c ON c.id = o.customer_id \
                 WHERE o.id < 500",
                true,
                false,
            ))
            .await
            .unwrap();
        let nested_loop = find(&root(&nested), "Nested Loop").cloned();
        assert!(nested_loop.is_some(), "{}", nested.run.plan);
        write_fixture("pg-nested-loop", &nested);

        // Never-executed nodes: the inner side of a join whose outer side is empty.
        let never = session
            .explain(&request(
                "SELECT * FROM app.orders o JOIN app.customers c ON c.id = o.customer_id \
                 WHERE o.id < 0",
                true,
                false,
            ))
            .await
            .unwrap();
        assert!(
            never.run.plan.contains("\"Actual Loops\": 0"),
            "{}",
            never.run.plan
        );
        write_fixture("pg-never-executed", &never);
        session.execute("RESET ALL").await.unwrap();

        // InitPlan and SubPlan, and a materialized CTE.
        let subplans = session
            .explain(&request(
                "SELECT id, (SELECT region FROM app.customers c WHERE c.id = o.customer_id) \
                 FROM app.orders o WHERE amount > (SELECT avg(amount) FROM app.orders) AND id < 100",
                true,
                false,
            ))
            .await
            .unwrap();
        assert!(
            subplans.run.plan.contains("InitPlan"),
            "{}",
            subplans.run.plan
        );
        assert!(
            subplans.run.plan.contains("SubPlan"),
            "{}",
            subplans.run.plan
        );
        write_fixture("pg-subplans", &subplans);

        let cte = session
            .explain(&request(
                "WITH big AS MATERIALIZED (SELECT customer_id, sum(amount) AS total FROM app.orders \
                 GROUP BY customer_id) SELECT * FROM big b1 JOIN big b2 ON b1.customer_id = b2.customer_id + 1 \
                 WHERE b1.total > 1000",
                true,
                false,
            ))
            .await
            .unwrap();
        assert!(find(&root(&cte), "CTE Scan").is_some(), "{}", cte.run.plan);
        write_fixture("pg-cte", &cte);

        // JIT, when the server was built with it.
        session
            .execute("SET jit = on; SET jit_above_cost = 0; SET jit_optimize_above_cost = 0")
            .await
            .unwrap();
        let jit = session
            .explain(&request(
                "SELECT status, sum(amount) FROM app.orders GROUP BY status",
                true,
                false,
            ))
            .await
            .unwrap();
        write_fixture("pg-jit", &jit);
        session.execute("RESET ALL").await.unwrap();

        // Verbose: output columns and schema-qualified relations.
        let verbose = session
            .explain(&request(
                "SELECT o.id, c.region FROM app.orders o JOIN app.customers c ON c.id = o.customer_id \
                 WHERE o.id < 50",
                true,
                true,
            ))
            .await
            .unwrap();
        assert!(verbose.run.options.verbose);
        assert!(root(&verbose)["Output"].is_array(), "{}", verbose.run.plan);
        assert!(
            verbose.run.plan.contains("\"Schema\": \"app\""),
            "{}",
            verbose.run.plan
        );
        write_fixture("pg-verbose", &verbose);

        // Estimates only: no times, and no transaction.
        let estimates = session
            .explain(&request(
                "SELECT * FROM app.orders WHERE status = 'open'",
                false,
                false,
            ))
            .await
            .unwrap();
        assert!(!estimates.run.options.analyze);
        assert!(plan_rows(&estimates)[0].get("Execution Time").is_none());
        assert!(root(&estimates)["Total Cost"].is_number());
        write_fixture("pg-estimates", &estimates);

        // A write with Analyze runs, then rolls back: rows and triggers leave nothing behind.
        let insert = session
            .explain(&request(
                "INSERT INTO app.orders VALUES (300001, 1, 'open', 5), (300002, 2, 'open', 6) RETURNING id",
                true,
                false,
            ))
            .await
            .unwrap();
        assert!(
            insert.run.plan.contains("\"Triggers\""),
            "{}",
            insert.run.plan
        );
        write_fixture("pg-insert-triggers", &insert);
        let delete = session
            .explain(&request(
                "DELETE FROM app.orders WHERE status = 'open'",
                true,
                false,
            ))
            .await
            .unwrap();
        assert!(delete.run.options.analyze);
        assert_eq!(
            session
                .fetch_text("SELECT count(*)::text FROM app.orders")
                .await
                .unwrap(),
            "200000"
        );
        assert_eq!(
            session
                .fetch_text("SELECT count(*)::text FROM app.audit")
                .await
                .unwrap(),
            "0"
        );
        assert!(!session.in_transaction());

        // Errors, Stop and timeouts still roll back, and the next explain works.
        let missing = session
            .explain(&request("SELECT * FROM app.missing", true, false))
            .await
            .unwrap_err();
        assert!(matches!(missing, SessionError::Query(_)), "{missing}");
        session
            .explain(&request("SELECT 1", true, false))
            .await
            .unwrap();

        let cancel = session.cancel_handle();
        let canceler = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            cancel.cancel().await.unwrap();
        });
        let canceled = session
            .explain(&request("SELECT pg_sleep(30)", true, false))
            .await
            .unwrap_err();
        canceler.await.unwrap();
        assert!(matches!(canceled, SessionError::Canceled), "{canceled}");
        session
            .explain(&request("SELECT 2", true, false))
            .await
            .unwrap();
        assert_eq!(
            session
                .fetch_text("SELECT count(*)::text FROM app.orders")
                .await
                .unwrap(),
            "200000"
        );

        // Refused before sending.
        let vacuum = session
            .explain(&request("VACUUM app.orders", true, false))
            .await
            .unwrap_err();
        assert!(vacuum.to_string().contains("can only explain"), "{vacuum}");

        let entries = rw.entries().await;
        let read_entry = &entries[0];
        assert!(
            read_entry
                .sql
                .starts_with("EXPLAIN (ANALYZE, BUFFERS, SETTINGS, FORMAT JSON) SELECT c.region"),
            "{}",
            read_entry.sql
        );
        assert_eq!(read_entry.kind, StatementKind::Read);
        assert_eq!(read_entry.txn_state, TxnState::RolledBack);
        assert_eq!(read_entry.explain_run, Some(read.run.id));
        let estimate_entry = entries
            .iter()
            .find(|e| e.explain_run == Some(estimates.run.id))
            .unwrap();
        assert_eq!(estimate_entry.txn_state, TxnState::AutoCommit);
        let delete_entry = entries
            .iter()
            .find(|e| e.explain_run == Some(delete.run.id))
            .unwrap();
        assert_eq!(delete_entry.kind, StatementKind::Write);
        assert!(
            entries
                .iter()
                .any(|e| e.status == RunStatus::Canceled && e.explain_run.is_some())
        );
        // The BEGIN and ROLLBACK around each explain aren't entries.
        assert!(entries.iter().all(|e| e.sql.starts_with("EXPLAIN")));

        // RO: Analyze of a write falls back to estimates; reads still analyze.
        let ro = fixture(pg_input(port, AccessLevel::Ro)).await;
        let mut ro_session = ro.session(&credentials).await;
        let blocked = ro_session
            .explain(&request("DELETE FROM app.orders", true, false))
            .await
            .unwrap();
        assert_eq!(blocked.analyze_blocked, Some(StatementKind::Write));
        assert!(!blocked.run.options.analyze);
        assert!(plan_rows(&blocked)[0].get("Execution Time").is_none());
        let ro_read = ro_session
            .explain(&request(
                "SELECT count(*)::text FROM app.orders",
                true,
                false,
            ))
            .await
            .unwrap();
        assert!(ro_read.run.options.analyze);

        // RW: DDL like CREATE TABLE AS falls back too.
        let rw_only = fixture(pg_input(port, AccessLevel::Rw)).await;
        let mut rw_session = rw_only.session(&credentials).await;
        let ddl = rw_session
            .explain(&request(
                "CREATE TABLE app.copy AS SELECT * FROM app.orders",
                true,
                false,
            ))
            .await
            .unwrap();
        assert_eq!(ddl.analyze_blocked, Some(StatementKind::Ddl));

        // The query timeout cancels, rolls back, and the session keeps working.
        let mut timed = pg_input(port, AccessLevel::Rw);
        timed.query_timeout_s = Some(1);
        let timed = fixture(timed).await;
        let mut timed_session = timed.session(&credentials).await;
        let timeout = timed_session
            .explain(&request(
                "UPDATE app.orders SET amount = amount + 1 WHERE id = (SELECT 1 FROM pg_sleep(5))",
                true,
                false,
            ))
            .await
            .unwrap_err();
        assert!(
            matches!(timeout, SessionError::QueryTimeout(_)),
            "{timeout}"
        );
        timed_session
            .explain(&request("SELECT 3", true, false))
            .await
            .unwrap();
        assert_eq!(
            timed_session
                .fetch_text("SELECT amount::text FROM app.orders WHERE id = 1")
                .await
                .unwrap(),
            "1"
        );
    }
}
