# 9. Milestone 7: Diagrams

Roadmap: milestone 7 of 9 (`2-roadmap.md`). Builds on milestone 4 (`6-explorer.md`): the schema cache, the Explorer and the inspector.

## Goal

ER diagrams of a connection's tables, drawn from the schema cache, so they open without connecting. The Diagrams side panel lists saved diagrams per connection. A diagram tab has a table checklist and a canvas with zoom, fit, keys-only or all columns, auto-layout, snap to grid, and named groups of tables. Selecting a table highlights its relations, and the inspector lists its foreign keys and what references it. Diagrams export to PNG, SVG, Mermaid, DBML and SQL DDL, or copy as an image. Layout saves automatically. Diagrams only show the schema, never change it.

## Done when

- [ ] The schema cache stores foreign keys (columns, referenced table and columns, ON DELETE / ON UPDATE rules, and whether the key is 1-to-1) for both engines, refreshed with the rest of the schema.
- [ ] The Diagrams side panel lists saved diagrams grouped by connection, with New diagram, Rename, Duplicate and Delete. Single-click opens a preview tab, double-click or Enter pins it.
- [ ] New diagram asks for a name and a connection, then opens with an empty canvas and the checklist open.
- [ ] The table checklist lists the connection's tables by schema, with a filter, Select all / none per schema, and "Add related tables" (every table one foreign key away, in either direction, from the checked ones).
- [ ] The Explorer's table context menu has "Add to diagram", listing that connection's diagrams and "New diagram…".
- [ ] Tables show their name, estimated row count and columns (name, type, PK and FK markers, NOT NULL). Keys only shows PK and FK columns. Relations are drawn from the FK columns to the referenced columns, with 1-to-N or 1-to-1 ends, and nullable foreign keys look optional.
- [ ] Pan (scroll, Space-drag, middle-drag), zoom (pinch, ⌘-scroll, ⌘+ / ⌘− / ⌘0 to fit), drag tables, select several tables by dragging a box on empty canvas, snap to grid (toggle), and auto-layout. Layout, viewport and options save automatically.
- [ ] Groups: selected tables can be grouped under a name and color, or one group made per PostgreSQL schema. A group is drawn as a tinted area behind its tables, fits itself around them, and moves its tables when dragged by its title. Dragging a table in or out of a group changes its membership. Groups can be renamed, recolored and ungrouped. Auto-layout keeps each group's tables together.
- [ ] Selecting a table highlights it, its relations and its neighbors, and dims the rest. The inspector shows its foreign keys with their ON DELETE rules and "Referenced by". Selecting a relation shows that foreign key.
- [ ] Tables dropped since they were added show as missing, with Remove. New columns appear after the next schema refresh.
- [ ] Export: PNG at 2x, SVG, Mermaid, DBML and SQL DDL to a file, and Copy as image to the clipboard. Exports follow the current theme and options.
- [ ] The canvas works by keyboard: Tab moves between tables, arrows move the selected table (by the grid step), Enter opens its data, Delete removes it from the diagram. Tables and relations have ARIA labels.
- [ ] Removing a connection deletes its diagrams, and the remove dialog counts them.
- [ ] `cargo test`, `npm test` and `npm run lint` pass.

## Out of scope

- Editing the schema from a diagram (the spec keeps diagrams view-only)
- Views, materialized views and foreign tables on the canvas (tables and partitioned tables only)
- Notes, free shapes, or colors on single tables
- Nested groups, and groups that resize by hand (they always fit their tables)
- Diagrams spanning several connections
- Diagram files on disk (they live in the app database, as in the spec)
- The "Diagram" preset composition of the shell (presets are not built yet)
- Two editor groups (later)

## Design decisions

- **Foreign keys go into the schema cache.** The diagram, the checklist's "Add related tables" and the inspector all read from the cache, so diagrams open while disconnected and match the Explorer. `Snapshot` gains `foreign_keys: Vec<ForeignKey>`, loaded in the same refresh:
  - PostgreSQL: one bulk query over `pg_constraint` (`contype = 'f'`) with `unnest(conkey, confkey) WITH ORDINALITY` for the column pairs, and `confdeltype` / `confupdtype` mapped to rule names.
  - SQLite: `pragma_foreign_key_list` per table, grouped by `id` as `structure` already does. A key without `to` columns references the parent's primary key, which is filled in from the cached columns. Keys to tables in another attached database are skipped (SQLite doesn't allow them).
  - `ForeignKey { schema, table, name, columns, ref_schema, ref_table, ref_columns, on_delete, on_update, one_to_one }`. SQLite keys have no name; they get `None`.
- **1-to-1 detection** happens at load time and is stored on the key, so the cache needs no separate table of unique keys. A key is 1-to-1 when its columns, as a set, exactly match the child table's primary key or a unique constraint or unique index that has no predicate and no expressions. A unique index on a superset doesn't count (it allows many rows per parent).
  - PostgreSQL: the same bulk query checks `pg_index` (`indisunique`, `indpred IS NULL`, `indexprs IS NULL`) for an index whose columns equal `conkey` as a set. Primary keys and unique constraints have such an index.
  - SQLite: `pragma_index_list` (`unique = 1`, `partial = 0`) and `pragma_index_info` per table, plus the primary key from the cached columns. A `WITHOUT ROWID` table's primary key and an `INTEGER PRIMARY KEY` both count.
- **Storage.** Diagrams and their tables are rows in the app database. Positions are per table, so a schema refresh never loses them. A table is identified by `(schema, name)`. If it disappears from the cache, its row stays and the canvas shows it as missing until the user removes it or it comes back.
- **One `DiagramRepo` in `dbrief-core::diagrams`**: list, get, create, rename, duplicate, delete, set tables (add / remove), save positions, save options. Commands are thin wrappers. A `DiagramsChanged` event makes the side panel and open tabs reload.
- **Rendering is our own SVG in React**, not a diagram library. The canvas is one `<svg>` with a `viewBox` for pan and zoom; tables are `<g>` elements with text rows, relations are `<path>`s. That keeps export simple (the same SVG, serialized) and gives full control over keyboard and ARIA. Sizes come from the theme's code font metrics: a table's width is measured once with a hidden canvas `measureText` and cached per diagram render.
- **Relations** run from the FK column's row on the child table to the referenced column's row on the parent. Paths are orthogonal with rounded corners: out from the nearer side of each table, then a vertical segment between. Self-references loop on the right side. Several keys between the same two tables spread their exit points. The parent end has a bar. The child end has a crow's foot for 1-to-N, or a bar for 1-to-1. A nullable FK draws the parent end as a circle and bar (zero or one) and the line dashed. The inspector and the relation's ARIA label say "one to many" or "one to one". Each relation has an invisible wider hit path for clicking.
- **Auto-layout uses `@dagrejs/dagre`** (small, layered, works for ER graphs) with parents above children. Groups become dagre compound nodes (`compound: true`, `setParent`), so each group's tables are laid out together and the groups don't overlap. It places the whole diagram and is one undoable step (⌘Z restores the previous positions, once). Tables added later without a saved position are placed by a simple rule: to the right of the current bounds, in a column, on the grid. A new diagram with tables but no positions runs auto-layout.
- **Snap to grid** is a per-diagram option (on by default), with a 20px grid drawn as dots. Dragging snaps the table's top-left corner. Arrows move by one grid step (⇧ for five).
- **Groups.**
  - A group has a name and a color from a fixed palette of 8 theme tokens (each with a light and dark tint, checked for AA contrast of the name against the tint). A table belongs to at most one group. Groups are never nested.
  - **Making one:** select tables (⌘-click or ⇧-click adds to the selection, ⇧Space by keyboard), then Group… (⌘G) asks for a name and color. "Group by schema" in the toolbar's Groups menu makes one group per PostgreSQL schema on the diagram, replacing existing groups after a confirm. Groups can be renamed and recolored from their context menu or the inspector, and Ungroup (⇧⌘G) removes the group and keeps its tables where they are.
  - **Drawing:** a rounded rectangle behind its tables, filled with the color's tint and outlined in the color, with the name in a title strip at the top-left. Its bounds are computed, never stored: the union of its tables plus 24px padding and the title strip. A group whose tables are all missing or removed is drawn empty with just its title, until it gets tables again or is ungrouped. Empty groups are kept, so removing a table by mistake doesn't lose the group.
  - **Moving:** dragging the title strip moves every table in it, with snap. Dragging a table and dropping it with its center inside another group's area moves it into that group; dropping it outside every group takes it out. Overlapping areas resolve to the topmost (last created) group. While dragging, the target group is highlighted, so it's clear what will happen. Moving a group or changing membership saves like positions.
  - **Selection and inspector:** clicking a group's title selects the group. The inspector then shows its name, color, tables (links), and the foreign keys that cross its edge, in and out. Selecting a group highlights its tables and their relations.
  - **Keyboard and ARIA:** groups are `role="group"` with their name as the label, and their tables sit inside them in Tab order. Tab reaches the group title before its tables; arrows on a selected group move it. Tables outside groups come after.
  - **Exports:** SVG and PNG draw groups. DBML writes `TableGroup` blocks. Mermaid has no groups, so they are left out, and the export notes it in a comment. The DDL sketch writes a comment heading per group.
- **Options per diagram**: columns (all / keys only), snap, show row counts. Stored as JSON in `diagrams.options`, owned by the frontend and parsed with zod. The viewport (center and zoom) saves too, so a diagram reopens where it was left.
- **Saving** is automatic: positions on drag end and after auto-layout, options and viewport debounced to 500 ms. No Save button.
- **Selection and highlight.** Clicking a table selects it: its relations and neighbor tables stay at full opacity, others dim. Clicking empty canvas clears it. The inspector's Diagram view shows the selected table's foreign keys (columns → referenced table and columns, ON DELETE, ON UPDATE) and "Referenced by" (the tables whose keys point at it, with theirs). Entries are links that select and center that table. With a relation selected, the inspector shows that one key. Tables not on the canvas still show in "Referenced by", marked, with "Add to diagram".
- **Pointer model.** Dragging on empty canvas draws a selection box; panning moves to scroll (two-finger scroll, wheel, ⇧-wheel sideways), Space-drag and middle-drag, as in design tools. Pinch and ⌘-scroll zoom about the pointer.
- **Box selection.**
  - The box selects every table it touches, highlighted live while dragging. Groups aren't selected by the box, only their tables.
  - A plain drag replaces the selection. ⇧-drag or ⌘-drag adds to it; ⌘-dragging over tables already selected deselects them, like ⌘-click.
  - Esc cancels the drag and restores the previous selection. Near the canvas edge the view scrolls so the box can grow past it.
  - The box is drawn in canvas coordinates, so zoom and scroll mid-drag keep it anchored at its starting point.
- **Several tables selected.** Dragging any of them moves them all, with snap applied to the dragged one and the rest keeping their offsets. Arrows move them all, Delete removes them all from the diagram, and ⌘G groups them. The highlight shows all their relations and neighbors. The inspector lists the selected tables with their count, and the keys among them. ⌘A selects every table.
- **Display names.** Tables show `name` when the diagram has one schema, `schema.name` when it spans several. Row counts use the cache's estimates (`~1.2M`, through the existing number formatting), or nothing when there is no estimate.
- **Diagram tabs.** The key is `/diagram/<id>`, like `/table/…` and `/history/…`. Restored tabs whose diagram is gone show "This diagram was deleted". The toolbar has: connection badge, Tables (opens the checklist as a popover panel on the left of the canvas), Keys only / All columns, Auto-layout, Snap, zoom out / level / zoom in, Fit, Export menu. Double-clicking a table, or Enter, opens its data in a table tab (connecting through the connect flow).
- **The schema stays current.** The tab re-reads the cache on `SchemaChanged` for its connection. A diagram on a connection whose schema was never loaded says so, with Connect (which loads it).
- **Exports.**
  - SVG: the canvas SVG cloned, cropped to the diagram's bounds plus 24px, with theme colors and the code font family inlined as attributes, so it renders the same elsewhere. Selection and dimming are left out.
  - PNG: always drawn at 2x, so text is the same size however wide or tall the diagram is. The image is drawn in tiles of at most 4096 px (each its own SVG document at its final size, so text stays sharp) and the rows are written into the PNG as they arrive, so no single canvas holds the whole image. Only diagrams past 400 million pixels at 2x (about 20,000 × 20,000) are drawn smaller, and the export says so. Progress shows while it draws.
  - Copy as image: the same PNG through `tauri-plugin-clipboard-manager` (`writeImage`), since the web clipboard can't write images on every platform's webview.
  - Mermaid (`erDiagram`, `||--o{` or `||--o|`, with `|` instead of `o` when the key is NOT NULL), DBML (`>` or `-`) and SQL DDL are built in Rust from the cache (`dbrief-core::diagrams::export`), for the tables on the diagram: columns with types, primary keys and foreign keys with their rules. DDL is a sketch in the connection's dialect (CREATE TABLE with columns, defaults, NOT NULL, primary key, then ALTER TABLE … ADD FOREIGN KEY), ordered so it runs. Its header comment says it comes from the cache and leaves out indexes, checks and triggers. Identifiers are quoted only when needed.
  - Files are written by Rust: the frontend picks the path with the save dialog and sends text or PNG bytes. Default names are `<diagram name>.<ext>`.
- **Keyboard and ARIA.** The canvas is a focusable `role="application"` region labeled with the diagram name and table count. Each table is a `role="button"` group with a label like "orders, 12 columns, references customers and products, referenced by order_items". Tab and ⇧Tab move between tables in reading order (top to bottom, then left to right). Relations are reachable from the inspector rather than tabbing through every line. Zoom and pan have toolbar buttons and shortcuts as well as the mouse. Reduced motion turns off the fit and center animations.
- **Delete.** Deleting a diagram asks first, naming it. Removing a connection deletes its diagrams by `ON DELETE CASCADE`, and `DeleteCounts` gains `diagrams`.

## Data model

Migration `0007_diagrams.sql`:

```sql
-- Foreign keys of each connection's schema, refreshed with schema_objects. `columns` and
-- `ref_columns` are JSON arrays of names, in key order.
CREATE TABLE schema_foreign_keys (
    connection_id TEXT NOT NULL REFERENCES connections (id) ON DELETE CASCADE,
    schema        TEXT NOT NULL,
    table_name    TEXT NOT NULL,
    ordinal       INTEGER NOT NULL, -- the key's position among the table's keys
    name          TEXT,
    columns       TEXT NOT NULL,
    ref_schema    TEXT NOT NULL,
    ref_table     TEXT NOT NULL,
    ref_columns   TEXT NOT NULL,
    on_delete     TEXT NOT NULL,
    on_update     TEXT NOT NULL,
    one_to_one    INTEGER NOT NULL, -- the key's columns are exactly the child's primary key or a unique key
    PRIMARY KEY (connection_id, schema, table_name, ordinal)
);

CREATE INDEX schema_foreign_keys_ref ON schema_foreign_keys (connection_id, ref_schema, ref_table);

-- Saved ER diagrams. `options` (columns mode, snap, row counts) and `viewport` are JSON owned by
-- the frontend.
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

-- Named, colored groups of tables on a diagram. `color` is a palette token name. Bounds are computed
-- from the member tables, so they aren't stored.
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
```

No settings change.

## Steps

1. **Foreign keys in the cache** (`dbrief-core::schema`)
   - `ForeignKey`, the PostgreSQL and SQLite loaders, `SchemaCache::replace` writing them, and `foreign_keys(connection_id)` reading them.
   - cargo tests on both engines: single and composite keys, keys across PostgreSQL schemas, self-references, every ON DELETE rule, 1-to-1 through a primary key, a unique constraint and a unique index, not 1-to-1 through a partial or expression index or a unique key on more columns, SQLite keys without `to` columns, keys in an attached database, keys removed on refresh.

2. **Diagram repo and exports** (`dbrief-core::diagrams`)
   - Migration, `DiagramRepo`, `DeleteCounts.diagrams`.
   - Mermaid, DBML and DDL writers from cached columns and keys.
   - cargo tests: create, duplicate (tables, positions and groups copied, with new group ids), delete cascade, adding a table twice, positions saved, tables missing from the cache still listed, group membership moves, ungroup keeps tables, deleting a diagram removes its groups, group by schema; snapshot tests of each export format for a small schema with a composite key, a self-reference, names that need quoting, groups, and both dialects; the DDL ordering runs on a fresh SQLite database and a PostgreSQL container.

3. **Commands and events**
   - `list_diagrams`, `get_diagram` (diagram, tables with cached columns, keys among and around them), `create_diagram`, `rename_diagram`, `duplicate_diagram`, `delete_diagram`, `add_diagram_tables`, `remove_diagram_tables`, `save_diagram_positions`, `save_diagram_options`, `create_diagram_group`, `update_diagram_group` (name, color), `delete_diagram_group`, `set_table_groups`, `group_diagram_by_schema`, `foreign_keys`, `export_diagram_text`, `write_diagram_png`. `DiagramsChanged` event. `delete_counts` includes diagrams.
   - Add `tauri-plugin-clipboard-manager` and its capability.
   - Bindings regenerated with `tauri-specta`.

4. **Frontend model** (`src/lib/diagrams/`)
   - Table sizing, the relation router, related tables, placement of new tables, snapping, viewport math (zoom about a point, fit to bounds), box hit-testing (touching, replace / add / toggle, at any zoom), keyboard order, display names, group bounds, the drop target for a dragged table, group-by-schema, the options schema and the `/diagram/<id>` tab key.
   - vitest for each, including the end markers for each cardinality and nullability, routes for tables side by side, stacked, overlapping and self-referencing, and fit for one table and for none.

5. **Diagrams side panel**
   - Grouped list, New diagram dialog (name, connection), Rename, Duplicate, Delete with confirm, context menu, keyboard and ARIA as in the History panel.

6. **Diagram tab: canvas**
   - Tab registration with preview, pin, restore and the deleted state.
   - SVG rendering of tables and relations in both themes, pan and zoom, drag with snap, selection and highlight, box selection and moving several tables, missing tables, the keyboard model.
   - Auto-layout with dagre and its one-step undo. Autosave.

7. **Diagram tab: checklist and toolbar**
   - The checklist popover with filter, per-schema select all / none, and Add related tables.
   - Toolbar controls, and the never-loaded schema state.

8. **Groups**
   - Multi-selection, Group… with the name and color dialog, Ungroup, rename and recolor, Group by schema.
   - Drawing in both themes, moving by the title, membership by drag and drop with the target highlight, empty groups.
   - Groups as compound nodes in auto-layout. The group's inspector view, keyboard order and ARIA.

9. **Inspector and Explorer**
   - The inspector's Diagram view for a table or relation, with links.
   - "Add to diagram" in the Explorer's table context menu. The menu has no submenus, so it opens a small picker dialog listing the connection's diagrams and "New diagram…".
   - Diagram count in the remove dialog for connections and folders.

10. **Export**
    - SVG and PNG from the canvas, Copy as image, and the text formats through Rust, all through the save dialog.

11. **Verify**
    - Run through the "Done when" list in both themes, on PostgreSQL and SQLite, with:
      - a schema of about 40 tables across two PostgreSQL schemas, with composite and self-referencing keys
      - a SQLite file with keys without `to` columns
      - a diagram opened while disconnected
      - a table dropped and a column added, then a schema refresh
      - groups made by hand and by schema, with tables moved between them, then auto-layout
    - Open each export in another tool: the SVG and PNG in a browser, Mermaid in a Mermaid renderer, DBML in dbdiagram, and the DDL run on an empty database.
    - Check keyboard-only use of the panel, canvas and checklist, and a screen reader pass over tables and the inspector.
    - Update `1-specification.md` (diagrams drawn from the cache, the DDL sketch, Add to diagram from the Explorer, missing tables, 1-to-1 relations, groups) and `2-roadmap.md`: milestone 7 done.

## Testing

- PostgreSQL tests use testcontainers as before and are skipped without Docker.
- Rust covers the foreign key loaders on both engines, the repo and the text exports.
- vitest covers sizing, routing, layout placement, snapping, viewport math, box selection, group bounds and drop targets, keyboard order and tab keys.

## Changes while building

- Group areas have square corners, like the rest of the Contrast design.
- Empty groups have no position (bounds come from their tables), so they aren't drawn on the canvas. The inspector lists them, with Edit and Delete, when nothing is selected.
- All canvas text uses Paper Mono, including group titles, so exports embed one small font.
- Fit and center don't animate, so there is nothing to turn off for reduced motion.
- PNG exports keep a fixed 2x scale instead of capping the long side at 16384 px, which made wide diagrams unreadable.
- Auto-layout lays out each cluster of related tables (joined by keys or a group) with dagre, then packs the clusters and single tables into rows at the row width closest to 16:10. dagre alone put every table without keys in one long row.
- Dragging measures each group without the dragged tables. A group whose tables are all dragged moves with them.

## Open questions

- None.
