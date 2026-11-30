//! Diagram exports as text: Mermaid `erDiagram`, DBML, and a SQL DDL sketch, built from the schema
//! cache for the tables on a diagram. Only keys with both ends on the diagram are written.

use serde::Deserialize;

use crate::connections::Engine;
use crate::schema::{ForeignKey, SchemaColumn};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "kebab-case")]
pub enum TextFormat {
    Mermaid,
    Dbml,
    Ddl,
}

impl TextFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Mermaid => "mmd",
            Self::Dbml => "dbml",
            Self::Ddl => "sql",
        }
    }
}

/// A table on the diagram with its cached columns (in order) and its group's position in
/// [`ExportInput::groups`]. Tables missing from the cache have no columns and are left out.
#[derive(Clone, Debug, PartialEq)]
pub struct ExportTable {
    pub schema: String,
    pub name: String,
    pub columns: Vec<SchemaColumn>,
    pub group: Option<usize>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExportInput {
    pub diagram: String,
    pub engine: Engine,
    pub tables: Vec<ExportTable>,
    pub keys: Vec<ForeignKey>,
    pub groups: Vec<String>,
}

pub fn write(format: TextFormat, input: &ExportInput) -> String {
    let input = Prepared::new(input);
    match format {
        TextFormat::Mermaid => mermaid(&input),
        TextFormat::Dbml => dbml(&input),
        TextFormat::Ddl => ddl(&input),
    }
}

/// The input with missing tables and keys that leave the diagram dropped, tables sorted by group
/// (in group order, ungrouped last) and then by name.
struct Prepared<'a> {
    diagram: &'a str,
    engine: Engine,
    tables: Vec<&'a ExportTable>,
    keys: Vec<&'a ForeignKey>,
    groups: &'a [String],
}

impl<'a> Prepared<'a> {
    fn new(input: &'a ExportInput) -> Self {
        let mut tables: Vec<&ExportTable> = input
            .tables
            .iter()
            .filter(|t| !t.columns.is_empty())
            .collect();
        tables.sort_by(|a, b| {
            let group = |t: &ExportTable| t.group.unwrap_or(usize::MAX);
            group(a)
                .cmp(&group(b))
                .then_with(|| a.schema.cmp(&b.schema))
                .then_with(|| a.name.cmp(&b.name))
        });
        let on =
            |schema: &str, name: &str| tables.iter().any(|t| t.schema == schema && t.name == name);
        let keys = input
            .keys
            .iter()
            .filter(|k| on(&k.schema, &k.table) && on(&k.ref_schema, &k.ref_table))
            .collect();
        Self {
            diagram: &input.diagram,
            engine: input.engine,
            tables,
            keys,
            groups: &input.groups,
        }
    }

    fn table(&self, schema: &str, name: &str) -> Option<&'a ExportTable> {
        self.tables
            .iter()
            .find(|t| t.schema == schema && t.name == name)
            .copied()
    }

    /// Whether any of the key's columns may be NULL (the reference is optional).
    fn optional(&self, key: &ForeignKey) -> bool {
        let Some(table) = self.table(&key.schema, &key.table) else {
            return true;
        };
        key.columns.iter().any(|name| {
            table
                .columns
                .iter()
                .find(|c| &c.name == name)
                .is_none_or(|c| c.nullable)
        })
    }

    /// Whether the column is part of a key that stays on the diagram.
    fn is_foreign(&self, table: &ExportTable, column: &str) -> bool {
        self.keys.iter().any(|k| {
            k.schema == table.schema
                && k.table == table.name
                && k.columns.iter().any(|c| c == column)
        })
    }
}

/// Default schemas, left out of names: PostgreSQL's `public`, SQLite's `main`.
fn is_default_schema(schema: &str) -> bool {
    schema == "public" || schema == "main"
}

fn primary_key(table: &ExportTable) -> Vec<&SchemaColumn> {
    let mut pk: Vec<&SchemaColumn> = table
        .columns
        .iter()
        .filter(|c| c.pk_ordinal.is_some())
        .collect();
    pk.sort_by_key(|c| c.pk_ordinal);
    pk
}

// ---- Mermaid ----

/// A Mermaid entity id or attribute word: letters, digits, `_` and `-`, starting with a letter or
/// `_`. Other characters become `_`.
fn mermaid_word(text: &str, extra: &[char]) -> String {
    let mut out: String = text
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' || extra.contains(&c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    if !out.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
        out.insert(0, '_');
    }
    out
}

fn mermaid_entity(table: &ExportTable) -> (String, String) {
    let label = if is_default_schema(&table.schema) {
        table.name.clone()
    } else {
        format!("{}.{}", table.schema, table.name)
    };
    let id = mermaid_word(&label.replace('.', "__"), &[]);
    (id, label)
}

fn mermaid_text(text: &str) -> String {
    text.replace('"', "'")
}

fn mermaid(input: &Prepared) -> String {
    let mut out = format!("%% {}\n", mermaid_text(input.diagram));
    out.push_str("%% Exported by dbrief from its schema cache.\n");
    if !input.groups.is_empty() {
        out.push_str(
            "%% Mermaid ER diagrams have no groups, so the diagram's groups are left out.\n",
        );
    }
    out.push_str("erDiagram\n");

    for table in &input.tables {
        let (id, label) = mermaid_entity(table);
        if id == label {
            out.push_str(&format!("    {id} {{\n"));
        } else {
            out.push_str(&format!("    {id}[\"{}\"] {{\n", mermaid_text(&label)));
        }
        for c in &table.columns {
            let type_name = mermaid_word(&c.type_name.replace(' ', "_"), &['(', ')', '[', ']']);
            let name = mermaid_word(&c.name, &[]);
            let mut keys = Vec::new();
            if c.pk_ordinal.is_some() {
                keys.push("PK");
            }
            if input.is_foreign(table, &c.name) {
                keys.push("FK");
            }
            let mut line = format!("        {type_name} {name}");
            if !keys.is_empty() {
                line.push(' ');
                line.push_str(&keys.join(", "));
            }
            let mut notes = Vec::new();
            if name != c.name {
                notes.push(mermaid_text(&c.name));
            }
            if !c.nullable && c.pk_ordinal.is_none() {
                notes.push("not null".into());
            }
            if !notes.is_empty() {
                line.push_str(&format!(" \"{}\"", notes.join(", ")));
            }
            out.push_str(&line);
            out.push('\n');
        }
        out.push_str("    }\n");
    }

    for key in &input.keys {
        let (Some(child), Some(parent)) = (
            input.table(&key.schema, &key.table),
            input.table(&key.ref_schema, &key.ref_table),
        ) else {
            continue;
        };
        let parent_end = if input.optional(key) { "|o" } else { "||" };
        let child_end = if key.one_to_one { "o|" } else { "o{" };
        out.push_str(&format!(
            "    {} {parent_end}--{child_end} {} : \"{}\"\n",
            mermaid_entity(parent).0,
            mermaid_entity(child).0,
            mermaid_text(&key.columns.join(", "))
        ));
    }
    out
}

// ---- DBML ----

fn is_plain_word(text: &str) -> bool {
    text.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && text.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn dbml_name(text: &str) -> String {
    if is_plain_word(text) {
        text.to_owned()
    } else {
        format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
    }
}

fn dbml_table(schema: &str, name: &str) -> String {
    if is_default_schema(schema) {
        dbml_name(name)
    } else {
        format!("{}.{}", dbml_name(schema), dbml_name(name))
    }
}

fn dbml_type(type_name: &str) -> String {
    if type_name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "_()[],".contains(c))
        && !type_name.is_empty()
    {
        type_name.to_owned()
    } else {
        format!("\"{}\"", type_name.replace('"', "\\\""))
    }
}

fn dbml_rule(rule: &str) -> String {
    rule.to_ascii_lowercase()
}

fn dbml_columns(table: &str, columns: &[String]) -> String {
    if let [one] = columns {
        format!("{table}.{}", dbml_name(one))
    } else {
        let names: Vec<String> = columns.iter().map(|c| dbml_name(c)).collect();
        format!("{table}.({})", names.join(", "))
    }
}

fn dbml(input: &Prepared) -> String {
    let mut out = format!("// {}\n", input.diagram.replace('\n', " "));
    out.push_str("// Exported by dbrief from its schema cache.\n");

    for table in &input.tables {
        out.push_str(&format!(
            "\nTable {} {{\n",
            dbml_table(&table.schema, &table.name)
        ));
        let pk = primary_key(table);
        for c in &table.columns {
            let mut settings = Vec::new();
            if pk.len() == 1 && c.pk_ordinal.is_some() {
                settings.push("pk".to_owned());
            }
            if !c.nullable && c.pk_ordinal.is_none() {
                settings.push("not null".to_owned());
            }
            if let Some(default) = &c.default_value
                && !default.contains('`')
            {
                settings.push(format!("default: `{default}`"));
            }
            let mut line = format!("  {} {}", dbml_name(&c.name), dbml_type(&c.type_name));
            if !settings.is_empty() {
                line.push_str(&format!(" [{}]", settings.join(", ")));
            }
            out.push_str(&line);
            out.push('\n');
        }
        if pk.len() > 1 {
            let names: Vec<String> = pk.iter().map(|c| dbml_name(&c.name)).collect();
            out.push_str(&format!(
                "\n  indexes {{\n    ({}) [pk]\n  }}\n",
                names.join(", ")
            ));
        }
        out.push_str("}\n");
    }

    if !input.keys.is_empty() {
        out.push('\n');
    }
    for key in &input.keys {
        let relation = if key.one_to_one { "-" } else { ">" };
        let mut settings = Vec::new();
        if key.on_delete != "NO ACTION" {
            settings.push(format!("delete: {}", dbml_rule(&key.on_delete)));
        }
        if key.on_update != "NO ACTION" {
            settings.push(format!("update: {}", dbml_rule(&key.on_update)));
        }
        let name = key
            .name
            .as_deref()
            .map(|n| format!(" {}", dbml_name(n)))
            .unwrap_or_default();
        let mut line = format!(
            "Ref{name}: {} {relation} {}",
            dbml_columns(&dbml_table(&key.schema, &key.table), &key.columns),
            dbml_columns(
                &dbml_table(&key.ref_schema, &key.ref_table),
                &key.ref_columns
            )
        );
        if !settings.is_empty() {
            line.push_str(&format!(" [{}]", settings.join(", ")));
        }
        out.push_str(&line);
        out.push('\n');
    }

    for (i, group) in input.groups.iter().enumerate() {
        let members: Vec<&&ExportTable> =
            input.tables.iter().filter(|t| t.group == Some(i)).collect();
        if members.is_empty() {
            continue;
        }
        out.push_str(&format!("\nTableGroup {} {{\n", dbml_name(group)));
        for t in members {
            out.push_str(&format!("  {}\n", dbml_table(&t.schema, &t.name)));
        }
        out.push_str("}\n");
    }
    out
}

// ---- DDL ----

/// Words both engines reserve, which need quotes as names.
const RESERVED: &[&str] = &[
    "all",
    "alter",
    "analyze",
    "and",
    "any",
    "array",
    "as",
    "asc",
    "between",
    "both",
    "by",
    "case",
    "cast",
    "check",
    "collate",
    "column",
    "constraint",
    "create",
    "cross",
    "current_date",
    "current_time",
    "current_timestamp",
    "current_user",
    "default",
    "deferrable",
    "delete",
    "desc",
    "distinct",
    "do",
    "drop",
    "else",
    "end",
    "except",
    "exists",
    "false",
    "fetch",
    "for",
    "foreign",
    "from",
    "full",
    "grant",
    "group",
    "having",
    "in",
    "index",
    "initially",
    "inner",
    "insert",
    "intersect",
    "into",
    "is",
    "join",
    "leading",
    "left",
    "like",
    "limit",
    "natural",
    "not",
    "null",
    "offset",
    "on",
    "only",
    "or",
    "order",
    "outer",
    "primary",
    "references",
    "right",
    "select",
    "session_user",
    "set",
    "some",
    "table",
    "then",
    "to",
    "trailing",
    "true",
    "union",
    "unique",
    "update",
    "user",
    "using",
    "values",
    "when",
    "where",
    "window",
    "with",
];

/// The name as is when it is lowercase letters, digits and `_` and not reserved; else quoted.
fn sql_name(name: &str) -> String {
    let plain = name.starts_with(|c: char| c.is_ascii_lowercase() || c == '_')
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        && !RESERVED.contains(&name);
    if plain {
        name.to_owned()
    } else {
        crate::schema::quote_ident(name)
    }
}

fn sql_table(schema: &str, name: &str) -> String {
    if is_default_schema(schema) {
        sql_name(name)
    } else {
        format!("{}.{}", sql_name(schema), sql_name(name))
    }
}

fn sql_list(names: &[String]) -> String {
    names
        .iter()
        .map(|n| sql_name(n))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Whether `text` mentions `word` as a whole identifier (letters, digits, `_`), ignoring case.
fn mentions(text: &str, word: &str) -> bool {
    let text = text.to_ascii_lowercase();
    let word = word.to_ascii_lowercase();
    let is_ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
    text.match_indices(&word).any(|(at, _)| {
        let before = text[..at].chars().next_back();
        let after = text[at + word.len()..].chars().next();
        !before.is_some_and(is_ident) && !after.is_some_and(is_ident)
    })
}

/// A column's type and default for PostgreSQL. Serial columns' `nextval` defaults become
/// `serial` types (the sequence doesn't exist yet), and defaults that mention a column of the
/// table are generated columns' expressions, which a DEFAULT can't hold: they are left out.
fn postgres_column(table: &ExportTable, c: &SchemaColumn) -> (String, Option<String>) {
    let Some(default) = &c.default_value else {
        return (c.type_name.clone(), None);
    };
    if default.starts_with("nextval(") {
        let serial = match c.type_name.as_str() {
            "integer" => Some("serial"),
            "bigint" => Some("bigserial"),
            "smallint" => Some("smallserial"),
            _ => None,
        };
        return match serial {
            Some(serial) => (serial.to_owned(), None),
            None => (c.type_name.clone(), None),
        };
    }
    if table
        .columns
        .iter()
        .any(|other| mentions(default, &other.name))
    {
        return (c.type_name.clone(), None);
    }
    (c.type_name.clone(), Some(default.clone()))
}

fn ddl(input: &Prepared) -> String {
    let mut out = format!("-- {}\n", input.diagram.replace('\n', " "));
    out.push_str(
        "-- A sketch exported by dbrief from its schema cache: columns, primary keys and foreign\n\
         -- keys only. Indexes, unique and check constraints, and triggers are left out.\n",
    );
    let postgres = input.engine == Engine::Postgres;

    if postgres {
        let mut schemas: Vec<&str> = input
            .tables
            .iter()
            .map(|t| t.schema.as_str())
            .filter(|s| !is_default_schema(s))
            .collect();
        schemas.sort_unstable();
        schemas.dedup();
        if !schemas.is_empty() {
            out.push('\n');
        }
        for schema in schemas {
            out.push_str(&format!(
                "CREATE SCHEMA IF NOT EXISTS {};\n",
                sql_name(schema)
            ));
        }
    }

    let mut current_group: Option<Option<usize>> = None;
    for table in &input.tables {
        if current_group != Some(table.group) {
            current_group = Some(table.group);
            match table.group.and_then(|g| input.groups.get(g)) {
                Some(name) => out.push_str(&format!("\n-- Group: {}\n", name.replace('\n', " "))),
                None if !input.groups.is_empty() => out.push_str("\n-- Not in a group\n"),
                None => {}
            }
        }

        let mut lines: Vec<String> = Vec::new();
        for c in &table.columns {
            let (type_name, default) = if postgres {
                postgres_column(table, c)
            } else {
                (c.type_name.clone(), c.default_value.clone())
            };
            let mut line = format!("    {}", sql_name(&c.name));
            if !type_name.is_empty() {
                line.push(' ');
                line.push_str(&type_name);
            }
            if !c.nullable && c.pk_ordinal.is_none() {
                line.push_str(" NOT NULL");
            }
            if let Some(default) = default {
                line.push_str(&format!(" DEFAULT {default}"));
            }
            lines.push(line);
        }
        let pk = primary_key(table);
        if !pk.is_empty() {
            let names: Vec<String> = pk.iter().map(|c| c.name.clone()).collect();
            lines.push(format!("    PRIMARY KEY ({})", sql_list(&names)));
        }
        // SQLite can't add foreign keys later; they go in the table, where they aren't checked
        // until rows arrive, so table order doesn't matter.
        if !postgres {
            for key in input
                .keys
                .iter()
                .filter(|k| k.schema == table.schema && k.table == table.name)
            {
                lines.push(format!("    {}", foreign_key_clause(key, false)));
            }
        }
        out.push_str(&format!(
            "\nCREATE TABLE {} (\n{}\n);\n",
            sql_table(&table.schema, &table.name),
            lines.join(",\n")
        ));
    }

    if postgres && !input.keys.is_empty() {
        out.push('\n');
        for key in &input.keys {
            let name = key
                .name
                .as_deref()
                .map(|n| format!("CONSTRAINT {} ", sql_name(n)))
                .unwrap_or_default();
            out.push_str(&format!(
                "ALTER TABLE {} ADD {name}{};\n",
                sql_table(&key.schema, &key.table),
                foreign_key_clause(key, true)
            ));
        }
    }
    out
}

/// SQLite's parent table is never schema-qualified: it is always in the child's database.
fn foreign_key_clause(key: &ForeignKey, postgres: bool) -> String {
    let parent = if postgres {
        sql_table(&key.ref_schema, &key.ref_table)
    } else {
        sql_name(&key.ref_table)
    };
    let mut clause = format!(
        "FOREIGN KEY ({}) REFERENCES {parent} ({})",
        sql_list(&key.columns),
        sql_list(&key.ref_columns)
    );
    for (action, rule) in [("DELETE", &key.on_delete), ("UPDATE", &key.on_update)] {
        if rule != "NO ACTION" && !rule.is_empty() {
            clause.push_str(&format!(" ON {action} {rule}"));
        }
    }
    clause
}
