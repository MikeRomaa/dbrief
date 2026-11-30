//! The `diagrams`, `diagram_tables` and `diagram_groups` tables. Diagrams go away with their
//! connection, and tables and groups with their diagram (foreign key cascade). Deleting a group
//! keeps its tables (`ON DELETE SET NULL`).

use sqlx::{Sqlite, SqlitePool, Transaction};
use uuid::Uuid;

use super::{
    Diagram, DiagramDetail, DiagramError, DiagramGroup, DiagramTable, TableGroupChange, TableName,
    TablePosition,
};

type Result<T> = std::result::Result<T, DiagramError>;

#[derive(Clone, Debug)]
pub struct DiagramRepo {
    pool: SqlitePool,
}

fn parse_id(text: &str) -> Result<Uuid> {
    Uuid::parse_str(text).map_err(|e| DiagramError::Invalid(format!("stored id {text:?}: {e}")))
}

fn check_name(name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(DiagramError::Invalid("A name is required.".into()));
    }
    Ok(name.to_owned())
}

/// Marks the diagram changed; fails with `NotFound` when it doesn't exist.
async fn touch(tx: &mut Transaction<'_, Sqlite>, id: &str) -> Result<()> {
    let result = sqlx::query!(
        r#"
        UPDATE
            diagrams
        SET
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE
            id = ?
        "#,
        id
    )
    .execute(&mut **tx)
    .await?;
    if result.rows_affected() == 0 {
        return Err(DiagramError::NotFound);
    }
    Ok(())
}

/// The group's diagram must be `diagram`.
async fn check_group(tx: &mut Transaction<'_, Sqlite>, diagram: &str, group: &str) -> Result<()> {
    let found = sqlx::query_scalar!(
        r#"
        SELECT
            COUNT(*) AS "count!: i64"
        FROM
            diagram_groups
        WHERE
            id = ?
            AND diagram_id = ?
        "#,
        group,
        diagram
    )
    .fetch_one(&mut **tx)
    .await?;
    if found == 0 {
        return Err(DiagramError::GroupNotFound);
    }
    Ok(())
}

impl DiagramRepo {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// Every diagram, by connection and name.
    pub async fn list(&self) -> Result<Vec<Diagram>> {
        let rows = sqlx::query!(
            r#"
            SELECT
                d.id AS "id!",
                d.connection_id,
                d.name,
                d.options,
                d.viewport,
                d.created_at,
                d.updated_at,
                (
                    SELECT
                        COUNT(*)
                    FROM
                        diagram_tables t
                    WHERE
                        t.diagram_id = d.id
                ) AS "table_count!: i64"
            FROM
                diagrams d
            ORDER BY
                d.connection_id,
                d.name COLLATE NOCASE,
                d.created_at
            "#
        )
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|r| {
                Ok(Diagram {
                    id: parse_id(&r.id)?,
                    connection_id: parse_id(&r.connection_id)?,
                    name: r.name,
                    options: r.options,
                    viewport: r.viewport,
                    created_at: r.created_at,
                    updated_at: r.updated_at,
                    table_count: r.table_count as u32,
                })
            })
            .collect()
    }

    /// The diagram with its tables and groups, or `None` once deleted.
    pub async fn get(&self, id: Uuid) -> Result<Option<DiagramDetail>> {
        let id_text = id.to_string();
        let Some(r) = sqlx::query!(
            r#"
            SELECT
                id,
                connection_id,
                name,
                options,
                viewport,
                created_at,
                updated_at
            FROM
                diagrams
            WHERE
                id = ?
            "#,
            id_text
        )
        .fetch_optional(&self.pool)
        .await?
        else {
            return Ok(None);
        };

        let tables = sqlx::query!(
            r#"
            SELECT
                schema,
                table_name,
                x,
                y,
                group_id
            FROM
                diagram_tables
            WHERE
                diagram_id = ?
            ORDER BY
                schema,
                table_name
            "#,
            id_text
        )
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(|t| {
            Ok(DiagramTable {
                schema: t.schema,
                table: t.table_name,
                x: t.x,
                y: t.y,
                group_id: t.group_id.as_deref().map(parse_id).transpose()?,
            })
        })
        .collect::<Result<Vec<_>>>()?;

        let groups = sqlx::query!(
            r#"
            SELECT
                id AS "id!",
                name,
                color
            FROM
                diagram_groups
            WHERE
                diagram_id = ?
            ORDER BY
                created_at,
                rowid
            "#,
            id_text
        )
        .fetch_all(&self.pool)
        .await?
        .into_iter()
        .map(|g| {
            Ok(DiagramGroup {
                id: parse_id(&g.id)?,
                name: g.name,
                color: g.color,
            })
        })
        .collect::<Result<Vec<_>>>()?;

        Ok(Some(DiagramDetail {
            diagram: Diagram {
                id,
                connection_id: parse_id(&r.connection_id)?,
                name: r.name,
                options: r.options,
                viewport: r.viewport,
                created_at: r.created_at,
                updated_at: r.updated_at,
                table_count: tables.len() as u32,
            },
            tables,
            groups,
        }))
    }

    /// Creates a diagram with `tables` on it (not placed yet). Returns its id.
    pub async fn create(
        &self,
        connection_id: Uuid,
        name: &str,
        tables: &[TableName],
    ) -> Result<Uuid> {
        let name = check_name(name)?;
        let id = Uuid::new_v4();
        let id_text = id.to_string();
        let connection = connection_id.to_string();
        let mut tx = self.pool.begin().await?;
        sqlx::query!(
            r#"
            INSERT INTO
                diagrams (id, connection_id, name, created_at, updated_at)
            VALUES
                (
                    ?,
                    ?,
                    ?,
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                )
            "#,
            id_text,
            connection,
            name
        )
        .execute(&mut *tx)
        .await?;
        for t in tables {
            sqlx::query!(
                r#"
                INSERT OR IGNORE INTO
                    diagram_tables (diagram_id, schema, table_name)
                VALUES
                    (?, ?, ?)
                "#,
                id_text,
                t.schema,
                t.table
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(id)
    }

    pub async fn rename(&self, id: Uuid, name: &str) -> Result<()> {
        let name = check_name(name)?;
        let id = id.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &id).await?;
        sqlx::query!(
            r#"
            UPDATE
                diagrams
            SET
                name = ?
            WHERE
                id = ?
            "#,
            name,
            id
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Copies the diagram as `name`: options, viewport, tables with their positions, and groups
    /// (with new ids). Returns the copy's id.
    pub async fn duplicate(&self, id: Uuid, name: &str) -> Result<Uuid> {
        let name = check_name(name)?;
        let source = self.get(id).await?.ok_or(DiagramError::NotFound)?;
        let copy = Uuid::new_v4();
        let copy_text = copy.to_string();
        let connection = source.diagram.connection_id.to_string();
        let mut tx = self.pool.begin().await?;
        sqlx::query!(
            r#"
            INSERT INTO
                diagrams (id, connection_id, name, options, viewport, created_at, updated_at)
            VALUES
                (
                    ?,
                    ?,
                    ?,
                    ?,
                    ?,
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
                    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                )
            "#,
            copy_text,
            connection,
            name,
            source.diagram.options,
            source.diagram.viewport
        )
        .execute(&mut *tx)
        .await?;

        let mut groups = std::collections::HashMap::new();
        for g in &source.groups {
            let new_id = Uuid::new_v4();
            let new_text = new_id.to_string();
            groups.insert(g.id, new_text.clone());
            sqlx::query!(
                r#"
                INSERT INTO
                    diagram_groups (id, diagram_id, name, color, created_at)
                VALUES
                    (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                "#,
                new_text,
                copy_text,
                g.name,
                g.color
            )
            .execute(&mut *tx)
            .await?;
        }
        for t in &source.tables {
            let group = t.group_id.and_then(|g| groups.get(&g).cloned());
            sqlx::query!(
                r#"
                INSERT INTO
                    diagram_tables (diagram_id, schema, table_name, x, y, group_id)
                VALUES
                    (?, ?, ?, ?, ?, ?)
                "#,
                copy_text,
                t.schema,
                t.table,
                t.x,
                t.y,
                group
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(copy)
    }

    pub async fn delete(&self, id: Uuid) -> Result<()> {
        let id = id.to_string();
        let result = sqlx::query!(
            r#"
            DELETE FROM
                diagrams
            WHERE
                id = ?
            "#,
            id
        )
        .execute(&self.pool)
        .await?;
        if result.rows_affected() == 0 {
            return Err(DiagramError::NotFound);
        }
        Ok(())
    }

    /// Adds tables (unplaced, or at a position). Tables already on the diagram keep theirs.
    pub async fn add_tables(&self, id: Uuid, tables: &[TableName]) -> Result<()> {
        let id = id.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &id).await?;
        for t in tables {
            sqlx::query!(
                r#"
                INSERT OR IGNORE INTO
                    diagram_tables (diagram_id, schema, table_name)
                VALUES
                    (?, ?, ?)
                "#,
                id,
                t.schema,
                t.table
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn remove_tables(&self, id: Uuid, tables: &[TableName]) -> Result<()> {
        let id = id.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &id).await?;
        for t in tables {
            sqlx::query!(
                r#"
                DELETE FROM
                    diagram_tables
                WHERE
                    diagram_id = ?
                    AND schema = ?
                    AND table_name = ?
                "#,
                id,
                t.schema,
                t.table
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Saves table positions. Tables not on the diagram are ignored.
    pub async fn save_positions(&self, id: Uuid, positions: &[TablePosition]) -> Result<()> {
        let id = id.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &id).await?;
        for p in positions {
            sqlx::query!(
                r#"
                UPDATE
                    diagram_tables
                SET
                    x = ?,
                    y = ?
                WHERE
                    diagram_id = ?
                    AND schema = ?
                    AND table_name = ?
                "#,
                p.x,
                p.y,
                id,
                p.schema,
                p.table
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Saves the frontend's options and viewport JSON.
    pub async fn save_options(
        &self,
        id: Uuid,
        options: &str,
        viewport: Option<&str>,
    ) -> Result<()> {
        let id = id.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &id).await?;
        sqlx::query!(
            r#"
            UPDATE
                diagrams
            SET
                options = ?,
                viewport = ?
            WHERE
                id = ?
            "#,
            options,
            viewport,
            id
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Creates a group and moves `tables` into it (out of any group they were in). Returns its id.
    pub async fn create_group(
        &self,
        id: Uuid,
        name: &str,
        color: &str,
        tables: &[TableName],
    ) -> Result<Uuid> {
        let name = check_name(name)?;
        let diagram = id.to_string();
        let group = Uuid::new_v4();
        let group_text = group.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &diagram).await?;
        sqlx::query!(
            r#"
            INSERT INTO
                diagram_groups (id, diagram_id, name, color, created_at)
            VALUES
                (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
            "#,
            group_text,
            diagram,
            name,
            color
        )
        .execute(&mut *tx)
        .await?;
        for t in tables {
            sqlx::query!(
                r#"
                UPDATE
                    diagram_tables
                SET
                    group_id = ?
                WHERE
                    diagram_id = ?
                    AND schema = ?
                    AND table_name = ?
                "#,
                group_text,
                diagram,
                t.schema,
                t.table
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(group)
    }

    pub async fn update_group(&self, id: Uuid, group: Uuid, name: &str, color: &str) -> Result<()> {
        let name = check_name(name)?;
        let diagram = id.to_string();
        let group = group.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &diagram).await?;
        check_group(&mut tx, &diagram, &group).await?;
        sqlx::query!(
            r#"
            UPDATE
                diagram_groups
            SET
                name = ?,
                color = ?
            WHERE
                id = ?
            "#,
            name,
            color,
            group
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Ungroups: deletes the group and keeps its tables where they are.
    pub async fn delete_group(&self, id: Uuid, group: Uuid) -> Result<()> {
        let diagram = id.to_string();
        let group = group.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &diagram).await?;
        check_group(&mut tx, &diagram, &group).await?;
        sqlx::query!(
            r#"
            DELETE FROM
                diagram_groups
            WHERE
                id = ?
            "#,
            group
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Moves tables into groups or out of them. Every group must be on this diagram.
    pub async fn set_table_groups(&self, id: Uuid, changes: &[TableGroupChange]) -> Result<()> {
        let diagram = id.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &diagram).await?;
        for c in changes {
            let group = c.group_id.map(|g| g.to_string());
            if let Some(group) = &group {
                check_group(&mut tx, &diagram, group).await?;
            }
            sqlx::query!(
                r#"
                UPDATE
                    diagram_tables
                SET
                    group_id = ?
                WHERE
                    diagram_id = ?
                    AND schema = ?
                    AND table_name = ?
                "#,
                group,
                diagram,
                c.schema,
                c.table
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Replaces every group with one per schema on the diagram, named after it, taking `colors` in
    /// turn.
    pub async fn group_by_schema(&self, id: Uuid, colors: &[String]) -> Result<()> {
        if colors.is_empty() {
            return Err(DiagramError::Invalid("No group colors were given.".into()));
        }
        let diagram = id.to_string();
        let mut tx = self.pool.begin().await?;
        touch(&mut tx, &diagram).await?;
        sqlx::query!(
            r#"
            DELETE FROM
                diagram_groups
            WHERE
                diagram_id = ?
            "#,
            diagram
        )
        .execute(&mut *tx)
        .await?;
        let schemas = sqlx::query_scalar!(
            r#"
            SELECT DISTINCT
                schema
            FROM
                diagram_tables
            WHERE
                diagram_id = ?
            ORDER BY
                schema
            "#,
            diagram
        )
        .fetch_all(&mut *tx)
        .await?;
        for (i, schema) in schemas.iter().enumerate() {
            let group = Uuid::new_v4().to_string();
            let color = &colors[i % colors.len()];
            // `rowid` keeps creation order when several groups share a timestamp.
            sqlx::query!(
                r#"
                INSERT INTO
                    diagram_groups (id, diagram_id, name, color, created_at)
                VALUES
                    (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                "#,
                group,
                diagram,
                schema,
                color
            )
            .execute(&mut *tx)
            .await?;
            sqlx::query!(
                r#"
                UPDATE
                    diagram_tables
                SET
                    group_id = ?
                WHERE
                    diagram_id = ?
                    AND schema = ?
                "#,
                group,
                diagram,
                schema
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
