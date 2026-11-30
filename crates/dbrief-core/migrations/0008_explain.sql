-- Saved explain runs, so explain tabs restore and runs of one statement can be compared. Pruned
-- with history (90 days).
CREATE TABLE explain_runs (
    id             TEXT PRIMARY KEY,
    connection_id  TEXT NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    started_at     TEXT NOT NULL,
    duration_ms    REAL NOT NULL,
    sql            TEXT NOT NULL,    -- the explained statement, parameters filled in, without EXPLAIN
    fingerprint    INTEGER NOT NULL, -- history's fingerprint of `sql`
    schema         TEXT,             -- the search_path schema it ran with (PostgreSQL)
    analyzed       INTEGER NOT NULL,
    verbose        INTEGER NOT NULL,
    engine         TEXT NOT NULL CHECK (engine IN ('postgres', 'sqlite')),
    server_version TEXT NOT NULL,
    plan           TEXT NOT NULL,    -- PostgreSQL: the EXPLAIN JSON as returned; SQLite: JSON array of rows
    planning_ms    REAL,
    execution_ms   REAL,
    rows           INTEGER,
    source         TEXT NOT NULL CHECK (source IN ('script', 'history')),
    source_path    TEXT,
    source_line    INTEGER,
    source_entry   INTEGER
);

CREATE INDEX explain_runs_fingerprint ON explain_runs (fingerprint, started_at);
CREATE INDEX explain_runs_started ON explain_runs (started_at);
CREATE INDEX explain_runs_connection ON explain_runs (connection_id);

-- The saved run an Explain entry produced (not a foreign key: runs are pruned and removed on their own).
ALTER TABLE history ADD COLUMN explain_run TEXT;
