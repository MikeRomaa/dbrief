-- Foreign keys of each connection's schema, refreshed with schema_objects. `columns` and
-- `ref_columns` are JSON arrays of names, in key order. `ordinal` is the key's position among its
-- table's keys. `one_to_one`: the key's columns are exactly the table's primary key or a unique key.
CREATE TABLE schema_foreign_keys (
    connection_id TEXT NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    schema        TEXT NOT NULL,
    table_name    TEXT NOT NULL,
    ordinal       INTEGER NOT NULL,
    name          TEXT,
    columns       TEXT NOT NULL,
    ref_schema    TEXT NOT NULL,
    ref_table     TEXT NOT NULL,
    ref_columns   TEXT NOT NULL,
    on_delete     TEXT NOT NULL,
    on_update     TEXT NOT NULL,
    one_to_one    INTEGER NOT NULL,
    PRIMARY KEY (connection_id, schema, table_name, ordinal)
);

CREATE INDEX schema_foreign_keys_ref ON schema_foreign_keys (connection_id, ref_schema, ref_table);

-- Saved ER diagrams. `options` (columns mode, snap, row counts) and `viewport` are JSON owned by the
-- frontend.
CREATE TABLE diagrams (
    id            TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    options       TEXT NOT NULL DEFAULT '{}',
    viewport      TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);

CREATE INDEX diagrams_connection ON diagrams (connection_id, name);

-- Named, colored groups of tables on a diagram. `color` is a palette name. Bounds are computed from
-- the member tables, so they aren't stored.
CREATE TABLE diagram_groups (
    id         TEXT PRIMARY KEY,
    diagram_id TEXT NOT NULL REFERENCES diagrams (id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    color      TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX diagram_groups_diagram ON diagram_groups (diagram_id);

-- The tables on a diagram. x and y are NULL until the table is placed.
CREATE TABLE diagram_tables (
    diagram_id TEXT NOT NULL REFERENCES diagrams (id) ON DELETE CASCADE,
    schema     TEXT NOT NULL,
    table_name TEXT NOT NULL,
    x          REAL,
    y          REAL,
    group_id   TEXT REFERENCES diagram_groups (id) ON DELETE SET NULL,
    PRIMARY KEY (diagram_id, schema, table_name)
);

CREATE INDEX diagram_tables_group ON diagram_tables (group_id);
