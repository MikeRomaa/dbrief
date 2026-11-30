# 8. Milestone 6: History

Roadmap: milestone 6 of 9 (`2-roadmap.md`). Builds on milestones 3 to 5 (`5-script-editor.md`, `6-explorer.md`, `7-grid-editing.md`).

## Goal

Every statement the user runs is recorded with its run stats, never its result rows. The History side panel lists entries grouped by day, with search and filters. Selecting an entry opens a preview tab with the full SQL, the run details and earlier runs of the same statement. From there the statement can run again in the tab, open in a new script, be copied or be removed. The bottom panel's History tab shows the active tab's own runs. Entries older than 90 days are deleted.

## Done when

- [ ] Statements run from script tabs, the Scratchpad and history tabs are recorded, on success, failure, cancel and when blocked by the access level. Each grid commit or apply is recorded as one entry. The app's own SQL (page loads, counts, schema loading, the implicit `BEGIN`) is not recorded.
- [ ] The History side panel lists entries newest first, grouped by day (Today, Yesterday, then dates), and loads more on scroll.
- [ ] Filters: text search, All / Reads / Writes / Errors, and connection. They combine.
- [ ] Each entry shows its time, a one-line SQL preview, a status, the connection (with its color tag), rows and duration, and tags (Grid commit, DDL, Rolled back, Blocked).
- [ ] Single-click opens a preview tab, double-click or Enter pins it. The tab shows the full SQL (highlighted, read-only), its run details and earlier runs of the same statement.
- [ ] Run details: status (with the error code and message), connection, folder, start time, duration, rows, transaction (auto-commit, open, committed, rolled back, lost) and source (script file:line, table for grid commits).
- [ ] Run again runs the statement in the history tab's own session and shows the result below. Writes and DDL ask first, naming the connection and its access level. The tab follows the connection's transaction mode, with Commit / Roll back and the close prompt as in script tabs.
- [ ] Open in new script, Copy SQL and Remove from history work from the tab, the panel's context menu and the keyboard.
- [ ] The bottom panel's History tab lists the active script or table tab's runs.
- [ ] The connection inspector's Recent queries lists the connection's last 5 entries, and the remove dialog counts history entries.
- [ ] Entries older than 90 days are deleted at launch and once a day while the app runs.
- [ ] Passwords in `CREATE` / `ALTER ROLE` / `USER` statements are stored masked.
- [ ] `cargo test`, `npm test` and `npm run lint` pass.

## Out of scope

- Clearing all history, or a connection's history, at once (removing a connection still deletes its history)
- A setting for how long history is kept (fixed at 90 days, as in the spec)
- History tags for Explain runs (milestone 8 adds them through the same recorder)
- Running a grid commit again (its statements depend on the rows loaded at the time; Open in new script works)
- Selecting and removing many entries at once
- Full-text search indexes (`LIKE` is enough for 90 days)

## Design decisions

- **Recording lives in Rust** (`dbrief-core::history`), next to the statements, so no frontend path can skip it.
  - `HistoryRepo` reads and writes the `history` table in the app database.
  - `HistoryRecorder` is a cheap clone of a channel sender. A writer task inserts entries in order and calls back once each is written; the Tauri layer uses the callback to emit `HistoryChanged`. Writing never blocks or fails a statement. A failed write goes to the app's log file through `tracing`.
  - Tab sessions get the recorder when they open. Background sessions never do.
- **What gets recorded.** `Session::run` gains an `origin: Option<Origin>` argument. `None` (table pages, counts, the grid's own statements) records nothing. `Origin` is one of:
  - `Script { path, line }`: path relative to the scripts folder, or the Scratchpad. The line is the statement's first line, from the statement splitter.
  - `History { entry }`: Run again from that entry.

  `apply_changes` records the batch itself as one entry with source `Grid { schema, table }`: its SQL is the batch's statements joined with `;\n`, its rows are their total, and it fails as a whole. A rolled-back batch in auto mode records status error. A batch awaiting confirm records when `finish_changes` commits or rolls back.

  User-typed `BEGIN`, `COMMIT` and `ROLLBACK` are statements and are recorded. The `BEGIN` that manual mode sends for the user is not. The toolbar's Commit / Roll back are not entries either; they set the transaction state (below).
- **Status.** `ok`, `error` (with code and message), `canceled` (including the query timeout) or `blocked` (refused by the access level before sending; no duration). A lost connection is an error.
- **Rows.** Rows affected for writes and DDL. For reads, the rows fetched, with a "more" flag when Load more had rows left (shown as `50+`). When the read is fetched to its end, the session updates the entry with the full count.
- **Kind** comes from the statement classifier: read, write or DDL. The Writes filter includes DDL. Unparseable SQL counts as DDL, as in the classifier.
- **Transaction state.** A session gets a new transaction id each time a transaction opens. Entries run inside it store the id with state `open`. Commit, rollback or a lost connection updates every entry with that id to `committed`, `rolled-back` or `lost`, through the recorder so the order holds. Entries outside a transaction are `auto-commit`. At launch, entries still `open` are set to `rolled-back`: the app exited and the database rolled them back. Rolled-back entries get the Rolled back tag.
- **Stored SQL** is the SQL as sent, with query parameters already filled in. Entries over 64 kB keep the first 64 kB and are marked truncated: they show a notice, and Run again and Open in new script are off (Copy SQL copies what's kept).
- **Password masking.** Before storing, a small scanner over `CREATE` / `ALTER` `ROLE` / `USER` statements replaces the string after `PASSWORD` with `'••••••'` and marks the entry masked. Masked entries can't run again. Unparseable statements are left as they are.
- **Earlier runs.** Each entry stores a fingerprint: a stable 64-bit FNV-1a hash of the SQL with comments removed, whitespace collapsed outside strings and quoted names, and trailing semicolons dropped. Earlier runs lists the 50 latest other entries with the same fingerprint across all connections, with their connection, status, rows and duration. Clicking one opens it in the preview tab.
- **Listing and filters.** `list_history(filter, before)` returns 200 entries at a time, newest first, by `(started_at, id)` keyset paging. Search is `sql LIKE '%…%' ESCAPE '\'`, case-insensitive for ASCII. The frontend groups by local day. `HistoryChanged` makes the panel reload its first page, debounced to 300 ms, keeping the scroll position when the user has scrolled down.
- **Retention.** `prune_history` deletes entries older than 90 days at launch and every 24 hours after. Removing a connection deletes its entries by `ON DELETE CASCADE`, and `DeleteCounts` gains `history`.
- **History tabs.** The tab key is `/history/<id>` (like `/table/…`, no script path can take it). Restored tabs whose entry is gone show "This entry is no longer in history". Removing an entry closes its tab.
  - The tab opens no session until Run again. Then it connects through the connect flow (credentials if needed), runs with origin `History`, and shows the result with `ResultBlock`. The tab reports `inTransaction` through `TabRuntime`, so close and disconnect prompts work as in script tabs.
  - A write or DDL first asks "Run this UPDATE again on billing (RW)?". The access level check still applies after that.
  - A Run again creates a new entry. The tab stays on the entry it opened, and the new run shows at the top of its Earlier runs.
- **Open in new script** creates `history-<yyyy-mm-dd>.sql` (numbered if taken) at the root of the scripts folder with the entry's SQL, binds it to the entry's connection, and opens it pinned.
- **Bottom panel History tab.** It lists entries whose source matches the active tab: the script path, the Scratchpad, or the table for grid commits. Same rows as the side panel, without filters. Other tabs show a hint.
- **Display and keyboard.**
  - The panel list is a `listbox` with roving focus and day headers as `group`s with labels. Enter pins, Space previews, Delete removes (announced, no confirm), ⌘C copies SQL, and the context menu has every action.
  - Status uses an icon plus text, never color alone. Error rows show the error message as their second line.
  - The SQL preview in the list is one line, with whitespace collapsed and up to 200 characters.

## Data model

Migration `0006_history.sql`:

```sql
-- Statements the user ran, with run stats only (never result rows). Kept 90 days.
CREATE TABLE history (
    id            INTEGER PRIMARY KEY,
    connection_id TEXT NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    started_at    TEXT NOT NULL,
    duration_ms   REAL,
    sql           TEXT NOT NULL,
    sql_flags     INTEGER NOT NULL DEFAULT 0, -- 1 truncated, 2 masked
    fingerprint   INTEGER NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('read', 'write', 'ddl')),
    status        TEXT NOT NULL CHECK (status IN ('ok', 'error', 'canceled', 'blocked')),
    error_code    TEXT,
    error_message TEXT,
    rows          INTEGER,
    rows_more     INTEGER NOT NULL DEFAULT 0,
    source        TEXT NOT NULL CHECK (source IN ('script', 'grid', 'history')),
    source_path   TEXT,    -- script path, or "schema.table" for grid commits
    source_line   INTEGER,
    source_entry  INTEGER, -- the entry Run again started from (not a foreign key: it may be removed)
    txn_id        TEXT,
    txn_state     TEXT NOT NULL CHECK (txn_state IN ('auto-commit', 'open', 'committed', 'rolled-back', 'lost'))
);

CREATE INDEX history_started ON history (started_at, id);
CREATE INDEX history_connection ON history (connection_id, started_at);
CREATE INDEX history_fingerprint ON history (fingerprint, started_at);
CREATE INDEX history_source ON history (source, source_path, started_at);
CREATE INDEX history_txn ON history (txn_id) WHERE txn_id IS NOT NULL;
```

Connection name, color and folder are joined live, not copied. No settings change.

## Steps

1. **Repo and migration** (`dbrief-core::history`)
   - Migration, `HistoryRepo`: insert, list with filters and keyset paging, get, earlier runs, by source, recent per connection, remove, prune, end transaction, launch sweep of `open` entries, count per connection.
   - Fingerprint and password masking helpers.
   - cargo tests: each filter alone and combined, paging across equal timestamps, `LIKE` escaping (`%`, `_`, `\`), prune boundaries, cascade on connection delete, fingerprint equality (whitespace, comments, semicolons, strings that differ), masking (`PASSWORD 'x'`, `ENCRYPTED PASSWORD`, quotes inside, statements without passwords left alone), truncation.

2. **Recorder**
   - Writer task, ordered inserts and transaction updates, the written callback, and `tracing` on failure.
   - cargo tests: order holds under concurrent sessions; a closed database doesn't fail the statement.

3. **Session recording**
   - `Origin` on `Session::run`, transaction ids, rows updated when a read finishes, status for errors, cancels, timeouts and blocked statements.
   - Grid batch entries in `apply_changes` and `finish_changes`.
   - cargo tests on both engines (PostgreSQL through testcontainers):
     - a read, a write, a DDL statement, each status
     - auto-commit and manual mode, then commit, rollback and a lost connection
     - user-typed `BEGIN` / `COMMIT`; the implicit `BEGIN` not recorded
     - a grid batch in each mode, a failing batch, confirm then rollback
     - table page loads and background sessions not recorded
     - Load more to the end updating rows

4. **Commands and events**
   - `run_statement` takes an origin. New commands: `list_history`, `get_history`, `earlier_runs`, `history_for_source`, `recent_history`, `remove_history`. `HistoryChanged` event. Prune at launch and on a 24-hour timer; launch sweep. `delete_counts` includes history.
   - Bindings regenerated with `tauri-specta`.

5. **Frontend model** (`src/lib/history/`)
   - Day grouping in local time, the one-line preview, tags from an entry, filter state, the `/history/<id>` tab key, and the new script name.
   - vitest for each, including day boundaries around midnight and DST changes.

6. **History side panel**
   - Search, the Reads / Writes / Errors segmented control, the connection select, the grouped list with load more, live reload, context menu, keyboard and ARIA as decided.

7. **History tab**
   - Tab registration with preview and pin, restore and the missing-entry state.
   - Read-only SQL with highlighting, run details, earlier runs, and the truncated / masked notices.
   - Actions: Copy SQL, Remove, Open in new script.
   - Run again: session on demand, the confirm for writes and DDL, the result, the transaction controls, `TabRuntime`.

8. **Script tabs**
   - Pass `Origin::Script` with the statement's first line on each run, including Run all and the Scratchpad.

9. **Bottom panel, inspector and remove dialog**
   - The bottom History tab for the active tab.
   - Recent queries in the connection inspector.
   - History count in the remove dialog for connections and folders.

10. **Verify**
    - Run through the "Done when" list in both themes, on PostgreSQL and SQLite, with:
      - a script with several statements, including a failing one and a canceled one
      - a manual-mode transaction committed, and another rolled back
      - a grid commit in each mode
      - an RO connection blocking a write
      - several hundred entries for paging and search
    - Check keyboard-only use of the panel and tab, and a screen reader pass over the list and details.
    - Update `1-specification.md` (Run again in the tab, one entry per grid batch, the bottom History tab, masking, recent queries) and `2-roadmap.md`: milestone 6 done.

## Testing

- PostgreSQL tests use testcontainers as before and are skipped without Docker.
- Rust covers the repo, recorder, fingerprint, masking and session recording on both engines, including failure and transaction paths.
- vitest covers day grouping, previews, tags, filters, tab keys and script naming.

## Open questions

- None.
