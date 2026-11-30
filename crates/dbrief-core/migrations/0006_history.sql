-- Statements the user ran, with run stats only (never result rows). Kept 90 days.
-- `sql_flags`: 1 truncated, 2 masked. `source_path` is the script path, or "schema.table" for grid
-- commits. `source_entry` is the entry Run again started from (not a foreign key: it may be removed).
-- `fingerprint` is a 64-bit hash of the normalized SQL, for earlier runs of the same statement.
CREATE TABLE history (
    id            INTEGER PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    started_at    TEXT NOT NULL,
    duration_ms   REAL,
    sql           TEXT NOT NULL,
    sql_flags     INTEGER NOT NULL DEFAULT 0,
    fingerprint   INTEGER NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('read', 'write', 'ddl')),
    status        TEXT NOT NULL CHECK (status IN ('ok', 'error', 'canceled', 'blocked')),
    error_code    TEXT,
    error_message TEXT,
    rows          INTEGER,
    rows_more     INTEGER NOT NULL DEFAULT 0,
    source        TEXT NOT NULL CHECK (source IN ('script', 'grid', 'history')),
    source_path   TEXT,
    source_line   INTEGER,
    source_entry  INTEGER,
    txn_id        TEXT,
    txn_state     TEXT NOT NULL CHECK (txn_state IN ('auto-commit', 'open', 'committed', 'rolled-back', 'lost'))
);

CREATE INDEX history_started ON history (started_at, id);
CREATE INDEX history_connection ON history (connection_id, started_at);
CREATE INDEX history_fingerprint ON history (fingerprint, started_at);
CREATE INDEX history_source ON history (source, source_path, started_at);
CREATE INDEX history_txn ON history (txn_id) WHERE txn_id IS NOT NULL;
