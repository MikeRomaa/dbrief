//! Diagram storage and text exports. The DDL export runs on SQLite always, and on PostgreSQL with
//! Docker.

use uuid::Uuid;

use super::export::{ExportInput, ExportTable, TextFormat, write};
use super::*;
use crate::connections::{AccessLevel, ConnectionInput, ConnectionRepo, Engine, ItemRef};
use crate::schema::{ForeignKey, SchemaColumn};
use crate::storage::Storage;

async fn repo() -> (tempfile::TempDir, DiagramRepo, ConnectionRepo, Uuid) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open(dir.path()).await.unwrap();
    let connections = ConnectionRepo::new(storage.pool().clone());
    let mut input = ConnectionInput::new("shop", Engine::Sqlite, AccessLevel::Rw);
    input.file_path = Some("/tmp/shop.db".into());
    let id = connections.create_connection(input).await.unwrap().id;
    (
        dir,
        DiagramRepo::new(storage.pool().clone()),
        connections,
        id,
    )
}

fn name(schema: &str, table: &str) -> TableName {
    TableName {
        schema: schema.into(),
        table: table.into(),
    }
}

fn position(schema: &str, table: &str, x: f64, y: f64) -> TablePosition {
    TablePosition {
        schema: schema.into(),
        table: table.into(),
        x,
        y,
    }
}

fn table_of<'a>(detail: &'a DiagramDetail, table: &str) -> &'a DiagramTable {
    detail
        .tables
        .iter()
        .find(|t| t.table == table)
        .unwrap_or_else(|| panic!("{table} missing from {:#?}", detail.tables))
}

#[tokio::test]
async fn diagrams_are_created_listed_and_changed() {
    let (_dir, repo, _connections, connection) = repo().await;
    assert!(repo.list().await.unwrap().is_empty());

    let id = repo
        .create(
            connection,
            "  Shop  ",
            &[name("main", "orders"), name("main", "customers")],
        )
        .await
        .unwrap();
    assert!(matches!(
        repo.create(connection, " ", &[]).await,
        Err(DiagramError::Invalid(_))
    ));

    let list = repo.list().await.unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].name, "Shop");
    assert_eq!(list[0].table_count, 2);
    assert_eq!(list[0].options, "{}");

    // Tables start unplaced, sorted by schema and name. Adding one twice keeps the first.
    repo.save_positions(
        id,
        &[
            position("main", "orders", 40.0, 60.0),
            position("main", "nope", 1.0, 1.0),
        ],
    )
    .await
    .unwrap();
    repo.add_tables(id, &[name("main", "orders"), name("main", "lines")])
        .await
        .unwrap();
    let detail = repo.get(id).await.unwrap().unwrap();
    let names: Vec<&str> = detail.tables.iter().map(|t| t.table.as_str()).collect();
    assert_eq!(names, ["customers", "lines", "orders"]);
    assert_eq!(table_of(&detail, "orders").x, Some(40.0));
    assert_eq!(table_of(&detail, "orders").y, Some(60.0));
    assert_eq!(table_of(&detail, "lines").x, None);

    // Tables are kept by name, whether or not the schema cache still has them.
    repo.remove_tables(id, &[name("main", "lines")])
        .await
        .unwrap();
    assert_eq!(repo.get(id).await.unwrap().unwrap().tables.len(), 2);

    repo.rename(id, "Orders").await.unwrap();
    repo.save_options(id, "{\"columns\":\"keys\"}", Some("{\"zoom\":2}"))
        .await
        .unwrap();
    let detail = repo.get(id).await.unwrap().unwrap();
    assert_eq!(detail.diagram.name, "Orders");
    assert_eq!(detail.diagram.options, "{\"columns\":\"keys\"}");
    assert_eq!(detail.diagram.viewport.as_deref(), Some("{\"zoom\":2}"));

    let missing = Uuid::new_v4();
    assert!(repo.get(missing).await.unwrap().is_none());
    assert!(matches!(
        repo.rename(missing, "x").await,
        Err(DiagramError::NotFound)
    ));
    assert!(matches!(
        repo.add_tables(missing, &[]).await,
        Err(DiagramError::NotFound)
    ));

    repo.delete(id).await.unwrap();
    assert!(repo.get(id).await.unwrap().is_none());
    assert!(matches!(repo.delete(id).await, Err(DiagramError::NotFound)));
}

#[tokio::test]
async fn groups_hold_tables() {
    let (_dir, repo, _connections, connection) = repo().await;
    let id = repo
        .create(
            connection,
            "Shop",
            &[
                name("main", "orders"),
                name("main", "lines"),
                name("archive", "old_orders"),
            ],
        )
        .await
        .unwrap();

    let billing = repo
        .create_group(
            id,
            "Billing",
            "blue",
            &[name("main", "orders"), name("main", "lines")],
        )
        .await
        .unwrap();
    let other = repo
        .create_group(id, "Other", "green", &[name("main", "lines")])
        .await
        .unwrap();
    let detail = repo.get(id).await.unwrap().unwrap();
    assert_eq!(
        detail
            .groups
            .iter()
            .map(|g| g.name.as_str())
            .collect::<Vec<_>>(),
        ["Billing", "Other"],
        "oldest first"
    );
    // A table is in one group at most: the newer group took `lines`.
    assert_eq!(table_of(&detail, "orders").group_id, Some(billing));
    assert_eq!(table_of(&detail, "lines").group_id, Some(other));
    assert_eq!(table_of(&detail, "old_orders").group_id, None);

    repo.set_table_groups(
        id,
        &[
            TableGroupChange {
                schema: "main".into(),
                table: "lines".into(),
                group_id: Some(billing),
            },
            TableGroupChange {
                schema: "main".into(),
                table: "orders".into(),
                group_id: None,
            },
        ],
    )
    .await
    .unwrap();
    let detail = repo.get(id).await.unwrap().unwrap();
    assert_eq!(table_of(&detail, "lines").group_id, Some(billing));
    assert_eq!(table_of(&detail, "orders").group_id, None);

    repo.update_group(id, billing, "Money", "purple")
        .await
        .unwrap();
    let detail = repo.get(id).await.unwrap().unwrap();
    assert_eq!(detail.groups[0].name, "Money");
    assert_eq!(detail.groups[0].color, "purple");

    // Ungrouping keeps the tables and their positions.
    repo.save_positions(id, &[position("main", "lines", 20.0, 40.0)])
        .await
        .unwrap();
    repo.delete_group(id, billing).await.unwrap();
    let detail = repo.get(id).await.unwrap().unwrap();
    assert_eq!(detail.tables.len(), 3);
    assert_eq!(table_of(&detail, "lines").group_id, None);
    assert_eq!(table_of(&detail, "lines").x, Some(20.0));
    // An empty group stays.
    assert_eq!(detail.groups.len(), 1);
    assert_eq!(detail.groups[0].id, other);

    // Groups belong to one diagram.
    let elsewhere = repo.create(connection, "Else", &[]).await.unwrap();
    assert!(matches!(
        repo.update_group(elsewhere, other, "x", "red").await,
        Err(DiagramError::GroupNotFound)
    ));
    assert!(matches!(
        repo.set_table_groups(
            elsewhere,
            &[TableGroupChange {
                schema: "main".into(),
                table: "orders".into(),
                group_id: Some(other),
            }]
        )
        .await,
        Err(DiagramError::GroupNotFound)
    ));

    // One group per schema, replacing the others, colors in turn.
    repo.group_by_schema(id, &["red".into(), "blue".into()])
        .await
        .unwrap();
    let detail = repo.get(id).await.unwrap().unwrap();
    let groups: Vec<(&str, &str)> = detail
        .groups
        .iter()
        .map(|g| (g.name.as_str(), g.color.as_str()))
        .collect();
    assert_eq!(groups, [("archive", "red"), ("main", "blue")]);
    assert_eq!(
        table_of(&detail, "old_orders").group_id,
        Some(detail.groups[0].id)
    );
    assert_eq!(
        table_of(&detail, "orders").group_id,
        Some(detail.groups[1].id)
    );
}

#[tokio::test]
async fn duplicates_copy_everything_with_new_group_ids() {
    let (_dir, repo, _connections, connection) = repo().await;
    let id = repo
        .create(
            connection,
            "Shop",
            &[name("main", "orders"), name("main", "lines")],
        )
        .await
        .unwrap();
    repo.save_positions(id, &[position("main", "orders", 100.0, 200.0)])
        .await
        .unwrap();
    repo.save_options(id, "{\"snap\":false}", Some("{\"zoom\":1}"))
        .await
        .unwrap();
    let group = repo
        .create_group(id, "Billing", "blue", &[name("main", "orders")])
        .await
        .unwrap();

    let copy = repo.duplicate(id, "Shop copy").await.unwrap();
    let detail = repo.get(copy).await.unwrap().unwrap();
    assert_eq!(detail.diagram.name, "Shop copy");
    assert_eq!(detail.diagram.connection_id, connection);
    assert_eq!(detail.diagram.options, "{\"snap\":false}");
    assert_eq!(detail.diagram.viewport.as_deref(), Some("{\"zoom\":1}"));
    assert_eq!(detail.groups.len(), 1);
    assert_ne!(detail.groups[0].id, group);
    assert_eq!(detail.groups[0].name, "Billing");
    let orders = table_of(&detail, "orders");
    assert_eq!((orders.x, orders.y), (Some(100.0), Some(200.0)));
    assert_eq!(orders.group_id, Some(detail.groups[0].id));
    assert_eq!(table_of(&detail, "lines").group_id, None);

    // Deleting the original leaves the copy alone.
    repo.delete(id).await.unwrap();
    assert_eq!(repo.get(copy).await.unwrap().unwrap().tables.len(), 2);
}

#[tokio::test]
async fn removing_the_connection_removes_its_diagrams() {
    let (_dir, repo, connections, connection) = repo().await;
    let id = repo
        .create(connection, "Shop", &[name("main", "orders")])
        .await
        .unwrap();
    repo.create_group(id, "Billing", "blue", &[name("main", "orders")])
        .await
        .unwrap();
    repo.create(connection, "Other", &[]).await.unwrap();

    let counts = connections
        .delete_counts(ItemRef::Connection(connection))
        .await
        .unwrap();
    assert_eq!(counts.diagrams, 2);

    connections
        .delete(ItemRef::Connection(connection))
        .await
        .unwrap();
    assert!(repo.list().await.unwrap().is_empty());
    assert!(repo.get(id).await.unwrap().is_none());
}

// ---- Exports ----

fn column(
    (schema, table): (&str, &str),
    ordinal: u32,
    name: &str,
    type_name: &str,
    nullable: bool,
    default: Option<&str>,
    pk: Option<u32>,
) -> SchemaColumn {
    SchemaColumn {
        schema: schema.into(),
        table_name: table.into(),
        ordinal,
        name: name.into(),
        type_name: type_name.into(),
        nullable,
        default_value: default.map(Into::into),
        pk_ordinal: pk,
    }
}

fn foreign_key(
    (schema, table): (&str, &str),
    columns: &[&str],
    (ref_schema, ref_table): (&str, &str),
    ref_columns: &[&str],
    on_delete: &str,
    one_to_one: bool,
) -> ForeignKey {
    ForeignKey {
        schema: schema.into(),
        table: table.into(),
        name: None,
        columns: columns.iter().map(|c| (*c).into()).collect(),
        ref_schema: ref_schema.into(),
        ref_table: ref_table.into(),
        ref_columns: ref_columns.iter().map(|c| (*c).into()).collect(),
        on_delete: on_delete.into(),
        on_update: "NO ACTION".into(),
        one_to_one,
    }
}

/// A small schema in `schema` (the engine's default schema, or another one): customers, orders
/// with a composite primary key, order lines referencing orders by both columns, a self-reference,
/// a 1-to-1 profile, a table whose name needs quotes, and a key to a table left off the diagram.
fn sample(engine: Engine, schema: &str, groups: bool) -> ExportInput {
    let s = schema;
    let (int, text, money) = match engine {
        Engine::Postgres => ("integer", "text", "numeric(10,2)"),
        Engine::Sqlite => ("INTEGER", "TEXT", "NUMERIC(10,2)"),
    };
    let customers = ExportTable {
        schema: s.into(),
        name: "customers".into(),
        columns: vec![
            column((s, "customers"), 1, "id", int, false, None, Some(1)),
            column(
                (s, "customers"),
                2,
                "name",
                text,
                false,
                Some("'anon'"),
                None,
            ),
            column((s, "customers"), 3, "referrer_id", int, true, None, None),
        ],
        group: groups.then_some(0),
    };
    let orders = ExportTable {
        schema: s.into(),
        name: "orders".into(),
        columns: vec![
            column((s, "orders"), 1, "region", text, false, None, Some(1)),
            column((s, "orders"), 2, "number", int, false, None, Some(2)),
            column((s, "orders"), 3, "customer_id", int, false, None, None),
            column((s, "orders"), 4, "total", money, true, Some("0"), None),
        ],
        group: groups.then_some(0),
    };
    let lines = ExportTable {
        schema: s.into(),
        name: "Order Lines".into(),
        columns: vec![
            column((s, "Order Lines"), 1, "region", text, false, None, Some(1)),
            column((s, "Order Lines"), 2, "number", int, false, None, Some(2)),
            column((s, "Order Lines"), 3, "line", int, false, None, Some(3)),
            column((s, "Order Lines"), 4, "order", text, true, None, None),
        ],
        group: groups.then_some(1),
    };
    let profiles = ExportTable {
        schema: s.into(),
        name: "profiles".into(),
        columns: vec![
            column((s, "profiles"), 1, "customer_id", int, false, None, Some(1)),
            column((s, "profiles"), 2, "bio", text, true, None, None),
        ],
        group: None,
    };
    let missing = ExportTable {
        schema: s.into(),
        name: "dropped".into(),
        columns: Vec::new(),
        group: None,
    };
    ExportInput {
        diagram: "Shop \"orders\"".into(),
        engine,
        tables: vec![lines, profiles, orders, missing, customers],
        keys: vec![
            foreign_key(
                (s, "orders"),
                &["customer_id"],
                (s, "customers"),
                &["id"],
                "CASCADE",
                false,
            ),
            foreign_key(
                (s, "Order Lines"),
                &["region", "number"],
                (s, "orders"),
                &["region", "number"],
                "CASCADE",
                false,
            ),
            foreign_key(
                (s, "customers"),
                &["referrer_id"],
                (s, "customers"),
                &["id"],
                "SET NULL",
                false,
            ),
            foreign_key(
                (s, "profiles"),
                &["customer_id"],
                (s, "customers"),
                &["id"],
                "NO ACTION",
                true,
            ),
            foreign_key(
                (s, "orders"),
                &["customer_id"],
                (s, "elsewhere"),
                &["id"],
                "NO ACTION",
                false,
            ),
        ],
        groups: if groups {
            vec!["Sales".into(), "Line items".into()]
        } else {
            Vec::new()
        },
    }
}

#[test]
fn mermaid_export() {
    let text = write(
        TextFormat::Mermaid,
        &sample(Engine::Postgres, "public", true),
    );
    assert_eq!(
        text,
        r#"%% Shop 'orders'
%% Exported by dbrief from its schema cache.
%% Mermaid ER diagrams have no groups, so the diagram's groups are left out.
erDiagram
    customers {
        integer id PK
        text name "not null"
        integer referrer_id FK
    }
    orders {
        text region PK
        integer number PK
        integer customer_id FK "not null"
        numeric(10_2) total
    }
    Order_Lines["Order Lines"] {
        text region PK, FK
        integer number PK, FK
        integer line PK
        text order
    }
    profiles {
        integer customer_id PK, FK
        text bio
    }
    customers ||--o{ orders : "customer_id"
    orders ||--o{ Order_Lines : "region, number"
    customers |o--o{ customers : "referrer_id"
    customers ||--o| profiles : "customer_id"
"#
    );

    // Other schemas are part of the name.
    let text = write(
        TextFormat::Mermaid,
        &sample(Engine::Postgres, "shop", false),
    );
    assert!(
        text.contains("    shop__customers[\"shop.customers\"] {\n"),
        "{text}"
    );
    assert!(
        text.contains("    shop__customers ||--o{ shop__orders : \"customer_id\"\n"),
        "{text}"
    );
    assert!(!text.contains("groups"), "{text}");
}

#[test]
fn dbml_export() {
    let text = write(TextFormat::Dbml, &sample(Engine::Postgres, "shop", true));
    assert_eq!(
        text,
        r#"// Shop "orders"
// Exported by dbrief from its schema cache.

Table shop.customers {
  id integer [pk]
  name text [not null, default: `'anon'`]
  referrer_id integer
}

Table shop.orders {
  region text
  number integer
  customer_id integer [not null]
  total numeric(10,2) [default: `0`]

  indexes {
    (region, number) [pk]
  }
}

Table shop."Order Lines" {
  region text
  number integer
  line integer
  order text

  indexes {
    (region, number, line) [pk]
  }
}

Table shop.profiles {
  customer_id integer [pk]
  bio text
}

Ref: shop.orders.customer_id > shop.customers.id [delete: cascade]
Ref: shop."Order Lines".(region, number) > shop.orders.(region, number) [delete: cascade]
Ref: shop.customers.referrer_id > shop.customers.id [delete: set null]
Ref: shop.profiles.customer_id - shop.customers.id

TableGroup Sales {
  shop.customers
  shop.orders
}

TableGroup "Line items" {
  shop."Order Lines"
}
"#
    );

    let text = write(TextFormat::Dbml, &sample(Engine::Sqlite, "main", false));
    assert!(text.contains("\nTable customers {\n"), "{text}");
    assert!(
        text.contains("  total NUMERIC(10,2) [default: `0`]\n"),
        "{text}"
    );
    assert!(text.contains("\nTable \"Order Lines\" {\n"), "{text}");
}

#[test]
fn ddl_export() {
    let text = write(TextFormat::Ddl, &sample(Engine::Postgres, "shop", true));
    assert_eq!(
        text,
        r#"-- Shop "orders"
-- A sketch exported by dbrief from its schema cache: columns, primary keys and foreign
-- keys only. Indexes, unique and check constraints, and triggers are left out.

CREATE SCHEMA IF NOT EXISTS shop;

-- Group: Sales

CREATE TABLE shop.customers (
    id integer,
    name text NOT NULL DEFAULT 'anon',
    referrer_id integer,
    PRIMARY KEY (id)
);

CREATE TABLE shop.orders (
    region text,
    number integer,
    customer_id integer NOT NULL,
    total numeric(10,2) DEFAULT 0,
    PRIMARY KEY (region, number)
);

-- Group: Line items

CREATE TABLE shop."Order Lines" (
    region text,
    number integer,
    line integer,
    "order" text,
    PRIMARY KEY (region, number, line)
);

-- Not in a group

CREATE TABLE shop.profiles (
    customer_id integer,
    bio text,
    PRIMARY KEY (customer_id)
);

ALTER TABLE shop.orders ADD FOREIGN KEY (customer_id) REFERENCES shop.customers (id) ON DELETE CASCADE;
ALTER TABLE shop."Order Lines" ADD FOREIGN KEY (region, number) REFERENCES shop.orders (region, number) ON DELETE CASCADE;
ALTER TABLE shop.customers ADD FOREIGN KEY (referrer_id) REFERENCES shop.customers (id) ON DELETE SET NULL;
ALTER TABLE shop.profiles ADD FOREIGN KEY (customer_id) REFERENCES shop.customers (id);
"#
    );

    let text = write(TextFormat::Ddl, &sample(Engine::Sqlite, "main", false));
    assert!(!text.contains("CREATE SCHEMA"), "{text}");
    assert!(!text.contains("ALTER TABLE"), "{text}");
    assert!(
        text.contains("    FOREIGN KEY (region, number) REFERENCES orders (region, number) ON DELETE CASCADE\n"),
        "{text}"
    );
}

#[test]
fn ddl_export_turns_serials_into_types_and_leaves_out_generated_expressions() {
    let input = ExportInput {
        diagram: "d".into(),
        engine: Engine::Postgres,
        tables: vec![ExportTable {
            schema: "public".into(),
            name: "t".into(),
            columns: vec![
                column(
                    ("public", "t"),
                    1,
                    "id",
                    "integer",
                    false,
                    Some("nextval('t_id_seq'::regclass)"),
                    Some(1),
                ),
                column(
                    ("public", "t"),
                    2,
                    "big",
                    "bigint",
                    false,
                    Some("nextval('t_big_seq'::regclass)"),
                    None,
                ),
                column(("public", "t"), 3, "price", "numeric", true, None, None),
                column(
                    ("public", "t"),
                    4,
                    "doubled",
                    "numeric",
                    true,
                    Some("(price * (2)::numeric)"),
                    None,
                ),
                column(
                    ("public", "t"),
                    5,
                    "at",
                    "timestamp with time zone",
                    false,
                    Some("now()"),
                    None,
                ),
            ],
            group: None,
        }],
        keys: Vec::new(),
        groups: Vec::new(),
    };
    let text = write(TextFormat::Ddl, &input);
    assert!(text.contains("    id serial,\n"), "{text}");
    assert!(text.contains("    big bigserial NOT NULL,\n"), "{text}");
    assert!(text.contains("    doubled numeric,\n"), "{text}");
    assert!(
        text.contains("    at timestamp with time zone NOT NULL DEFAULT now(),\n"),
        "{text}"
    );
}

/// The SQLite DDL runs on an empty database and recreates the keys.
#[tokio::test]
async fn sqlite_ddl_runs() {
    use sqlx::Connection as _;

    let text = write(TextFormat::Ddl, &sample(Engine::Sqlite, "main", true));
    let mut conn = sqlx::SqliteConnection::connect("sqlite::memory:")
        .await
        .unwrap();
    sqlx::raw_sql(sqlx::AssertSqlSafe(text.clone()))
        .execute(&mut conn)
        .await
        .unwrap_or_else(|e| panic!("{e}\n{text}"));
    let keys: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM sqlite_master m, pragma_foreign_key_list(m.name) WHERE m.type = 'table'",
    )
    .fetch_one(&mut conn)
    .await
    .unwrap();
    // Order Lines' two-column key counts once per column.
    assert_eq!(keys, 5);
}

mod postgres {
    use std::path::Path;

    use testcontainers::ImageExt;
    use testcontainers::runners::AsyncRunner;
    use testcontainers_modules::postgres::Postgres;

    use super::*;
    use crate::session::{ConnectTarget, Credentials, Session};
    use crate::ssh::SshEnv;

    /// The PostgreSQL DDL runs on an empty database, and loading that database gives back the keys.
    #[tokio::test]
    async fn postgres_ddl_runs() {
        let container = match Postgres::default().with_tag("17-alpine").start().await {
            Ok(container) => container,
            Err(e) => {
                eprintln!("skipping PostgreSQL diagram tests: Docker is not available ({e})");
                return;
            }
        };
        let port = container.get_host_port_ipv4(5432).await.unwrap();
        let mut input = ConnectionInput::new("pg", Engine::Postgres, AccessLevel::Ddl);
        input.host = Some("127.0.0.1".into());
        input.port = Some(port);
        input.username = Some("postgres".into());
        input.database = Some("postgres".into());
        let target = ConnectTarget::new(
            Uuid::new_v4(),
            &input,
            &Credentials::password("postgres"),
            &SshEnv::new(Path::new("unused")),
        )
        .unwrap();
        let mut session = Session::open(target).await.unwrap();

        let text = write(TextFormat::Ddl, &sample(Engine::Postgres, "shop", true));
        session
            .execute(&text)
            .await
            .unwrap_or_else(|e| panic!("{e}\n{text}"));
        let snapshot = crate::schema::load(&mut session).await.unwrap();
        let mut keys: Vec<(String, String, bool)> = snapshot
            .foreign_keys
            .iter()
            .map(|k| (k.table.clone(), k.ref_table.clone(), k.one_to_one))
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            [
                ("Order Lines".into(), "orders".into(), false),
                ("customers".into(), "customers".into(), false),
                ("orders".into(), "customers".into(), false),
                ("profiles".into(), "customers".into(), true),
            ]
        );
    }
}
