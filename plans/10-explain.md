# 10. Milestone 8: Explain

Roadmap: milestone 8 of 9 (`2-roadmap.md`). Builds on milestone 3 (`5-script-editor.md`) for running statements and milestone 6 (`8-history.md`) for recording them.

## Goal

The script toolbar's Explain button explains the statement under the cursor (or the selection) in its own tab. On PostgreSQL it runs `EXPLAIN ANALYZE` inside a transaction that is always rolled back, and shows the plan as a node tree, a graph, a table or the raw JSON. Verbose adds output columns and schema-qualified names. Nodes can be highlighted by duration, rows, cost or buffers, and each node shows its exclusive time, % of total, cost, rows and row misestimates. The inspector shows the selected node's details. The summary shows planning time, execution time and rows, with Re-run, Compare and Export. On SQLite the tab shows a simple tree from `EXPLAIN QUERY PLAN`, with no timings or cost bars. Plans are saved, so explain tabs restore on relaunch and runs of the same statement can be compared.

## Done when

- [ ] Explain (⇧⌘E) in script tabs and the Scratchpad explains the statement under the cursor, or the selection, after asking for query parameters like Run does. It opens a preview tab next to the script, which Re-run, Compare or a double-click pins.
- [ ] The History tab has Explain for its entry.
- [ ] PostgreSQL runs `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` (plus `SETTINGS` on 12 and later) between `BEGIN` and `ROLLBACK`. The rollback happens after errors and Stop too. The tab's own session runs it, using the script's schema.
- [ ] Analyze and Verbose are toolbar toggles, Analyze on and Verbose off by default. With Analyze off, the plan shows estimates only. Verbose adds `VERBOSE`: output columns, schema-qualified names and per-worker details, shown in the node labels and the inspector.
- [ ] Explain analyze on a write or DDL statement first asks for confirmation, naming the statement and the connection, and says what a rollback doesn't undo. When the access level doesn't allow the statement, the tab shows estimates only and says why.
- [ ] Statements PostgreSQL can't explain, several statements at once, and statements that already start with `EXPLAIN` are refused with a message, before anything is sent.
- [ ] Plan view: a collapsible tree of nodes. Each node shows its type and target, a bar for the highlight metric, exclusive time and % of total, cost, actual and planned rows with a misestimate (`×12 under`), loops, and "never executed" when it didn't run.
- [ ] Graph view: the plan drawn as boxes and arrows, root at the top. Each box shows the node label, exclusive time and % (or cost when estimates only), rows and misestimate, tinted by the highlight metric. Arrow widths follow the rows passed up. Pan, zoom and fit work as in diagrams, and the arrow keys move between nodes.
- [ ] Highlight by Duration, Rows, Cost or Buffers. Duration and Buffers are off for estimates-only plans.
- [ ] Table view: one row per node, sortable by every column. Raw view: the JSON as returned, read-only, with Copy.
- [ ] The summary shows planning time, execution time, rows returned, total shared buffers, triggers and JIT when present, and a "rolled back" note when the statement ran.
- [ ] Selecting a node in any view selects it in the others. The inspector shows its timings, loops, actual vs planned rows, filters and conditions, rows removed, shared buffers (hit, read, dirtied, written), workers, and sort and hash details.
- [ ] Re-run runs the same statement again with the same options, and the tab shows the new run.
- [ ] Compare picks another saved run of the same statement (any connection) and shows the two summaries with differences, and the two trees side by side. When the trees have the same shape, their rows line up and show time and row differences. In the Graph view, plans with the same shape are drawn as one graph with both runs' values and the change on each box, or as two linked graphs side by side. Plans with different shapes are drawn side by side, and selecting a node selects its match in the other plan.
- [ ] Export writes the plan as JSON (the format explain.dalibo.com and explain.depesz.com read) or as text in PostgreSQL's indented style. From the Graph view it also writes PNG at 2x and SVG, and Copy as image puts the PNG on the clipboard. These follow the current theme, highlight and hidden subtrees, and in Compare they show the comparison.
- [ ] SQLite: the tree and graph from `EXPLAIN QUERY PLAN`, full scans marked, a Raw view of the rows, and text and image export. There are no timings, costs, highlight control or Verbose.
- [ ] Explain runs are recorded in history with an Explain tag. An Explain entry's History tab has Open plan, and Run again explains it again in an explain tab.
- [ ] Restored explain tabs show their saved plan without connecting. Plans are deleted with their connection and after 90 days, like history. The remove dialog counts them.
- [ ] The Plan view tree, the graph, the table and the inspector work by keyboard and have ARIA labels. Metrics are always shown as text, never by color or bar length alone.
- [ ] `cargo test`, `npm test` and `npm run lint` pass.

## Out of scope

- Explain suggestions (the spec's future work: "Run ANALYZE", "Draft CREATE INDEX")
- More PostgreSQL options: `WAL`, `GENERIC_PLAN`, `MEMORY`, `SERIALIZE`
- SQLite's bytecode `EXPLAIN` and `sqlite3_stmt_scanstatus` timings
- Explaining a table tab's page query, or a grid commit
- Showing a plan for an `EXPLAIN … FORMAT JSON` statement typed into a script and run with Run (it shows as a normal result)
- A bottom panel Explain tab (the spec lists one; the editor tab covers it, and the spec is updated)
- `auto_explain` and `pg_stat_statements`

## Design decisions

- **Running in Rust** (`dbrief-core::explain`), next to the sessions and the recorder.
  - `ExplainOptions { analyze: bool, verbose: bool }`. Buffers is always on with Analyze. Verbose is PostgreSQL only. Settings is added on PostgreSQL 12 and later, from the session's server version.
  - `Session::explain(sql, options, origin) -> Result<ExplainRun, SessionError>`.
  - PostgreSQL with Analyze: `BEGIN`, the `EXPLAIN`, then `ROLLBACK`, which is sent after errors, cancels and timeouts too. Without Analyze nothing is executed, so no transaction is opened. The single JSON cell is read with `fetch_text`.
  - SQLite: `EXPLAIN QUERY PLAN` never runs the statement, so no transaction is needed. Its rows `(id, parent, notused, detail)` are stored as a JSON array.
  - Cancel and the query timeout work through the session's existing `CancelHandle`. A connection lost mid-explain is an error. Nothing was committed, so the next run reconnects without the lost-transaction prompt.
- **Explain tabs have their own session**, like every tab. The session opens on the first run (through the connect flow) and closes with the tab. It takes the source tab's schema, which is stored with the run, so Re-run after a relaunch uses the same `search_path`. The tab's session never runs anything else, so `Session::explain` refuses to run while a transaction is open rather than nesting one.
- **What can be explained.** `explainable(sql, engine)` parses with sqlparser.
  - PostgreSQL: `SELECT` / `VALUES` / `WITH` queries, `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `EXECUTE`, `DECLARE`, `CREATE TABLE … AS` and `CREATE MATERIALIZED VIEW`.
  - SQLite: any single statement.
  - Refused before sending: several statements, a statement that already starts with `EXPLAIN`, and other kinds (with "PostgreSQL can only explain …"). SQL that doesn't parse is sent anyway and the database's error shows.
- **Access levels and safety.**
  - With Analyze, the statement's own kind (from the classifier) must be allowed by the session's access level. If it isn't, the tab runs without Analyze and says "Showing estimates: explain analyze would run this DELETE, which RO doesn't allow." A plain `EXPLAIN` is a read, so it works at every level. RO sessions are also read-only on the database side, so this holds even if the classifier is wrong.
  - Explain analyze on a write or DDL statement asks first: "Run this DELETE on billing (RW) and roll it back? Sequence values and anything sent outside the database (e.g. by triggers) aren't rolled back." Buttons: Run and roll back, Estimates only, Cancel.
- **Saved runs.** Each completed explain is saved as a row in `explain_runs` (data model below) with its plan, so tabs restore and Compare has something to compare against. Failed runs aren't saved: the tab shows the error, above the previous plan if there was one.
  - Rust pulls the summary out of the JSON (`serde_json::Value`) for listings: planning time, execution time and the root's rows.
  - Runs are pruned with history (90 days, at launch and daily) and deleted with their connection (`ON DELETE CASCADE`). `DeleteCounts` gains `plans`.
  - The fingerprint is history's fingerprint of the explained statement, so Compare finds runs of the same statement however they were formatted.
- **History.** The run is recorded through the same recorder.
  - The SQL is the statement as sent (`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) …`), following the spec's "as sent". Its kind comes from the classifier, so explain analyze of a write counts as a write.
  - Analyzed PostgreSQL runs have transaction state `rolled-back`, so they get the Rolled back tag.
  - A new `explain_run` column links the entry to its saved run. Entries with it get an Explain tag. The History tab shows Open plan when the run still exists. Run again opens a new explain tab with the run's statement, options and schema, instead of showing the JSON as a result.
  - The `BEGIN` and `ROLLBACK` around the explain are the app's own, so they aren't recorded. The Log tab shows them as transaction events.
- **Tabs.**
  - The key is `/explain/<run id>`. The frontend makes the id when the tab opens, so the tab exists while the first run is still going. The backend saves the run under that id.
  - Re-run makes a new id and renames the tab (the existing `renamed` tab action). The tab always shows its latest run.
  - The title is "Explain · report.sql:12" (the source file and line), or "Explain · entry 412" from history.
  - A restored tab whose run is gone (pruned, connection removed, or never finished) shows "This plan is no longer saved".
  - Explain from a script opens a preview tab next to it, so explaining again replaces it. Re-run, Compare or a double-click on the tab pins it.
- **Plan model in TypeScript** (`src/lib/explain/`). The JSON is parsed with zod, which keeps unknown keys so the inspector can show them. Each node gets its pre-order index as its id. Rules:
  - **Inclusive time** is `Actual Total Time × Actual Loops`. Under a `Gather` or `Gather Merge`, it is divided by the number of processes (`Workers Launched` + 1 for the leader), so parallel nodes show wall time, not total worker time.
  - **Exclusive time** is the node's inclusive time minus its children's, including InitPlan and SubPlan children (PostgreSQL counts their time in the parent). It is never below 0. CTE Scans whose CTE is evaluated under another node can make the numbers overlap. Clamping at 0 hides the overlap, and the inspector shows the raw values.
  - **% of total** is exclusive time divided by execution time.
  - **Misestimate** compares `Plan Rows` with `Actual Rows`, both per loop, with 0 counted as 1. "under" means more rows than planned. It is shown from ×2, and emphasized from ×10.
  - **Exclusive cost and buffers** are the node's values minus its children's (PostgreSQL reports both as running totals), never below 0. The Buffers metric is shared hit + read.
  - **Highlight bars** are scaled to the largest value among the plan's nodes. Duration uses exclusive time, Rows uses actual rows × loops, Cost uses exclusive cost, and Buffers uses exclusive shared hit + read. Each bar has its value next to it as text.
  - **Node labels** follow PostgreSQL's text format: `Index Scan using orders_pkey on orders o`, `Hash Join (Inner)`, `Aggregate (Partial HashAggregate)`. With Verbose, relations are schema-qualified (`on app.orders o`), as PostgreSQL's own output does.
  - **Text export** writes the tree in PostgreSQL's text style (`->`, cost, actual time, rows, loops, then the node's conditions and buffers), rebuilt from the JSON.
  - **SQLite** rows are built into a tree by `parent`. A detail starting with `SCAN` (other than over a covering index or a constant row) is marked as a full scan. `USE TEMP B-TREE` lines get a note.
- **Compare.**
  - The picker lists the other saved runs with the same fingerprint, newest first, from any connection (comparing staging with production is a main use), with their connection, time and execution time.
  - The tab splits: summaries with differences on top, both trees below.
  - Trees "have the same shape" when their pre-order lists of node types and parent indexes match. Then rows line up and each node shows the change in exclusive time and actual rows. Otherwise the trees are shown side by side, not lined up, and a note says the plans differ.
  - **Matching nodes** between plans of different shapes: a node matches the first node in the other plan, in pre-order and not matched yet, with the same node type, relation, index and alias. Selecting a node in either plan selects its match in the other, in the Plan and Graph views. Nodes with no match are marked "only in this run".
  - **Graph view in Compare**, when the plans have the same shape:
    - **Overlay** (the default): one graph, laid out from the current run. Each box shows both values with the change, like `312 → 120 ms (−62%)` and `1,204 → 980 rows`. The box's strip shows the change in the highlight metric instead of its size: the theme's danger tint for worse and success tint for better, scaled by how big the change is, with ▲ / ▼ and the signed value as text. Arrows take the current run's rows.
    - **Side by side**: two graphs with the same layout, and pan and zoom linked.
  - **Graph view in Compare**, when the shapes differ: side by side only, each laid out on its own, with pan and zoom separate. Unmatched boxes have a dashed outline as well as the text mark.
  - Each side is labeled with its run's connection, time and execution time.
  - The inspector in Compare shows the selected node's fields for both runs in two columns, with the changes.
  - Closing Compare returns to the single plan. The compared run isn't remembered on relaunch.
- **Views and layout.**
  - Toolbar: connection badge, Analyze and Verbose toggles, Re-run (⌘⏎), Stop, Plan / Graph / Table / Raw, Highlight (Duration / Rows / Cost / Buffers), Compare, Export menu.
  - Below the toolbar is the statement, one line, which expands to show the full SQL highlighted. Then the summary strip, then the view.
  - Plan view: a `treegrid` with the node label in the first column and the metrics in fixed columns, so they line up down the tree. Nodes are open by default. Arrow keys move and Left / Right collapse and expand, as in the Explorer. Selecting a row shows that node in the inspector.
  - Graph view: see **Graph** below.
  - Table view: a sortable table of the same nodes, with the parent node named in each row. It is sorted by exclusive time by default.
  - Raw view: read-only CodeMirror with JSON highlighting (the JSON editor setup from the grid inspector). For SQLite, a table of the rows.
  - The selected node and the view are kept per tab while it is open.
- **Graph.**
  - Our own SVG in React, like the diagram canvas, and reusing its viewport math (zoom about a point, fit to bounds) and pan and zoom input from `src/lib/diagrams/geometry.ts`.
  - Layout with `@dagrejs/dagre` (already a dependency), top to bottom with the root at the top, so the graph reads like the tree. Children keep the plan's order from left to right. The layout runs once per run and isn't saved. A new run opens fitted to the view.
  - A box shows the node label (cut with … at a fixed width, full label in the tooltip and inspector), then exclusive time and % of total, then actual rows with the misestimate, then loops when more than 1. Estimates-only plans show cost and planned rows instead. Never-executed nodes are dimmed and say so.
  - The box's left strip is tinted by the highlight metric, on a scale of the theme's accent from faint to full, with the value as text in the box too. InitPlan and SubPlan children hang off a dashed arrow labeled with the subplan name. CTE Scans link to their CTE's subtree with a dashed arrow.
  - Arrows run from child to parent, with a width from 1 to 8 px on a log scale of actual rows × loops (planned rows when estimates only). The rows are written on the arrow.
  - Selection is shared with the other views. Clicking a box selects it, and selecting a node in another view centers it here. Collapsing a node in the Plan view doesn't collapse it in the graph. Instead, double-clicking a box hides or shows its subtree, with a `+N` badge for the hidden nodes.
  - Keyboard: the canvas is a focusable `role="application"` region labeled with the plan's node count. Up moves to the parent, Down to the first child, Left and Right to siblings, Enter or Space shows the node in the inspector, and ⌘+ / ⌘− / ⌘0 zoom and fit. Each box has an ARIA label like "Hash Join, 312 ms, 41% of total, 1,204 rows, 12 times more than planned".
  - SQLite plans use the same graph, with the detail text as the label and the full-scan mark. Nothing is tinted.
- **Image export** (Graph view only; the menu's PNG, SVG and Copy as image items are disabled elsewhere, with a tooltip saying so).
  - Reuses the diagram export pipeline: the SVG document with the canvas font embedded, theme colors inlined, PNG at a fixed 2x drawn in tiles, and Copy as image through `tauri-plugin-clipboard-manager`. The shared parts move from `src/lib/diagrams/image.ts` to `src/lib/image.ts`, and both features use them.
  - The image is the whole graph, cropped to its bounds plus 24px, whatever the current zoom. Selection and focus rings are left out. Hidden subtrees stay hidden, with their `+N` badges.
  - A header strip at the top names the statement's first line, the connection, the run's time, and planning and execution time. In Compare it names both runs. Side by side puts both graphs in one image, next to each other.
  - Files are written by Rust as for diagrams. Default names are `explain-<source>-<yyyy-mm-dd>.<ext>`, with `-compare` added in Compare.
- **Node inspector.** The inspector's Explain view groups the node's fields:
  - Timing: startup and total time per loop, loops, inclusive and exclusive time.
  - Rows: actual and planned, the misestimate, rows removed by filter or join filter.
  - Conditions: filter, index cond, recheck cond, hash cond, join filter, sort key, group key.
  - Buffers: shared hit, read, dirtied, written; local and temp when present; I/O timings when present.
  - Output: the output columns (Verbose only).
  - Workers: planned and launched, and each worker's numbers (Verbose adds them per worker).
  - Node-specific: sort method and memory, hash buckets, batches and memory, heap fetches, cache hits and misses for Memoize.
  - Other fields: any keys not shown above, by their PostgreSQL names.
  - For SQLite, the node's detail text and the full-scan note.
- **Shortcut.** Explain is ⇧⌘E, in the editor keymap next to Run. It is listed in the toolbar tooltip. The button stays enabled for both engines.

## Data model

Migration `0008_explain.sql`:

```sql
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
    analyze        INTEGER NOT NULL,
    verbose        INTEGER NOT NULL,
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

-- The saved run an Explain entry produced (not a foreign key: runs are pruned and removed on their own).
ALTER TABLE history ADD COLUMN explain_run TEXT;
```

No settings change.

## Steps

1. **Explain in the core** (`dbrief-core::explain`)
   - `ExplainOptions`, `explainable`, the SQL builder per engine and server version, and `Session::explain` with the rollback on every path. Summary extraction from the JSON.
   - cargo tests on both engines (PostgreSQL through testcontainers):
     - a read and a write with Analyze: the write's rows are unchanged afterwards
     - errors, Stop and the query timeout still roll back, and the session runs the next explain
     - estimates only opens no transaction
     - the access-level fallback on RO and RW
     - refused statements: several statements, `EXPLAIN …`, `VACUUM`
     - `SETTINGS` only on 12 and later, and `VERBOSE` only when asked and only on PostgreSQL (builder unit tests)
     - a Verbose run returns output columns and schema-qualified relations
     - SQLite: a join, a subquery, a compound select and an empty plan

2. **Saved runs and history**
   - Migration, `ExplainRepo` (save, get, same-fingerprint list, prune with history, count per connection), `DeleteCounts.plans`.
   - History: `explain_run` on entries, the Explain tag source, and the rolled-back transaction state.
   - cargo tests: save and get, the list across connections, prune boundaries, cascade on connection delete, an explain recorded once with its link, failed runs recorded but not saved.

3. **Commands and events**
   - `explain_statement(session_id, run_id, sql, options, schema, origin)`, `get_explain_run`, `explain_runs_like(run_id)`, `export_explain(run_id, format, path)`. The existing `cancel_statement` stops an explain.
   - Prune with history. `delete_counts` includes plans.
   - Bindings regenerated with `tauri-specta`.

4. **Plan model** (`src/lib/explain/`)
   - The zod schema, the tree with ids, inclusive and exclusive time with the Gather rule, % of total, misestimates, exclusive cost and buffers, highlight scaling, node labels, the text export, the SQLite tree and full-scan marks, the compare shape match, differences and node matching, the overlay's change values and tints, the export header, the graph's layout input, box contents, arrow widths and keyboard moves, and the `/explain/<id>` tab key and title.
   - vitest with real plans saved as fixtures from the PostgreSQL tests: nested loop with many loops, a Verbose plan, parallel seq scan and hash join under Gather, InitPlan and SubPlan, CTE Scan, never-executed nodes, triggers, JIT, estimates only, and SQLite plans.

5. **Explain tab**
   - Tab registration with preview, pin, restore and the missing state. The session on demand with the schema, the confirm dialog, the estimates-only notice, Stop, errors above the last plan, and Re-run with the rename.
   - Toolbar, statement strip and summary.
   - Plan view, Table view and Raw view in both themes, with shared selection.

6. **Graph view**
   - Layout, boxes, arrows with their widths, the highlight tint, subplan and CTE links, hidden subtrees, pan, zoom and fit, shared selection, keyboard and ARIA, in both themes.

7. **Inspector, Compare and Export**
   - The inspector's Explain view.
   - The Compare picker and split view, node matching, and the Graph view's overlay and side by side modes.
   - Move the shared image code to `src/lib/image.ts`, with diagrams using it.
   - The Export menu through the save dialog: JSON, text, PNG, SVG and Copy as image. Copy in Raw.

8. **Script and History tabs**
   - Explain button and ⇧⌘E in script tabs and the Scratchpad, with parameters and the statement's source line.
   - Explain in History tabs. Open plan and the explain Run again for Explain entries. The Explain tag in the History panel.
   - Plan count in the remove dialog for connections and folders.

9. **Verify**
   - Run through the "Done when" list in both themes, on PostgreSQL and SQLite, with:
     - a reporting query with joins, aggregates and a sort, on enough rows for a parallel plan
     - a bad row estimate (correlated columns) to see the misestimate
     - a `DELETE` and an `INSERT … RETURNING` with Analyze on RW, checking nothing changed
     - the same `DELETE` on an RO connection
     - a long query stopped mid-run, and one hitting the connection's timeout
     - the same statement explained on two connections, then compared
     - a SQLite file with indexes, an `ORDER BY` that needs a temp B-tree, and a full scan
   - Paste the JSON export into explain.dalibo.com and check it loads. Open the SVG and PNG in a browser, in both themes, for a single plan, an overlay and a side-by-side comparison of plans with different shapes.
   - Check diagram exports still work after the image code moves.
   - Check a plan of about 60 nodes in the graph: readable when fitted, and labels sharp when zoomed.
   - Check keyboard-only use of the tree, graph, table, toolbar and inspector, and a screen reader pass over the tree and graph.
   - Update `1-specification.md` (the Graph view, Verbose, estimates-only fallback and the confirm, saved plans and Compare by statement, the history Explain tag, export formats, no bottom panel Explain tab) and `2-roadmap.md`: milestone 8 done.

## Testing

- PostgreSQL tests use testcontainers as before and are skipped without Docker. They also write the plan fixtures the vitest suite reads, so the fixtures come from a real server.
- Rust covers the builder, `explainable`, the rollback on every path, access levels, the repo and history links.
- vitest covers the plan model, metrics, labels, text export, compare (shape match, node matching, change values), the graph's layout input, box contents, arrow widths and keyboard moves, and tab keys.

## Changes while building

- The migration's Analyze column is `analyzed`, since `ANALYZE` is an SQLite keyword. Runs also store their `engine`, and there is an index on `connection_id` for the remove dialog's count.
- There is no `export_explain` command. The text export is built in TypeScript next to the plan model, and every export is written through the generic `write_text_file`, `write_png_file` and `copy_png` commands that diagrams added. Two small commands were added instead: `check_explain` (the statement's kind, whether Analyze is allowed, and why it can't be explained) for the confirm before sending, and `explain_run_exists` for the History tab's Open plan.
- The graph uses a small tidy-tree layout instead of dagre. A plan is always a strict tree, and this keeps children in plan order from left to right, which dagre doesn't guarantee. Boxes are 98px high, so four lines fit (with "Only in this run" in Compare).
- Node labels follow PostgreSQL's text format exactly (`Hash Join`, `Hash Left Join`, `Partial HashAggregate`), not the `(Inner)` style the plan sketched.
- Time under a Gather is `Actual Total Time × max(1, loops ÷ processes)`. Dividing by the processes outright undercounted nodes that run in fewer processes than the Gather has, such as the inner side of a parallel hash join.
- SQLite plans get a synthetic `QUERY PLAN` root, so the tree and graph always have one root. The Table view is PostgreSQL only, since SQLite steps have nothing to sort by.
- In Compare, the Table view shows this run's nodes only; the comparison is in the Plan and Graph views. In the overlay, more of any metric counts as worse.
- A subtree is hidden in the graph by double-clicking its box, or Shift+Enter on the keyboard.
- The inspector's heading reads "Plan node" while an explain tab owns it.
- The image code moved to `src/lib/image.ts`. `PngWriter` now writes the `pHYs` chunk (144 dpi at 2x) its tests already expected; those two tests failed before this milestone.

## Open questions

- None.
