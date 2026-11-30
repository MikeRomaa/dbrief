import type { ForeignKey, SchemaColumn } from "@/lib/ipc/bindings";

/**
 * The diagram canvas as plain data and math: table boxes and their sizes, relation routes and end
 * markers, the viewport, box selection, groups and keyboard order. Canvas units are CSS pixels at
 * zoom 1. Nothing here touches the DOM; text widths come from a `measure` function.
 */

export interface Point {
    x: number;
    y: number;
}

export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface Size {
    width: number;
    height: number;
}

export const GRID = 20;
export const HEADER = 30;
export const ROW = 20;
export const PAD_X = 10;
export const MIN_WIDTH = 160;
export const MAX_WIDTH = 440;
export const GROUP_PAD = 24;
export const GROUP_TITLE = 24;
const GAP = 16;
const STUB = 20;
const SPREAD = 8;

export const FONTS = {
    name: '600 12px "Paper Mono", ui-monospace, monospace',
    row: '11px "Paper Mono", ui-monospace, monospace',
    marker: '600 9px "Paper Mono", ui-monospace, monospace',
    group: '600 11px "Paper Mono", ui-monospace, monospace',
} as const;

export type Measure = (text: string, font: string) => number;

// ---- Tables ----

/** A table's identity on the diagram: schema and name, joined with a separator no name has. */
export type TableKey = string;

export function tableKeyOf(schema: string, table: string): TableKey {
    return `${schema}\u001f${table}`;
}

export function splitTableKey(key: TableKey): { schema: string; table: string } {
    const at = key.indexOf("\u001f");
    return { schema: key.slice(0, at), table: key.slice(at + 1) };
}

export interface ColumnRow {
    name: string;
    type: string;
    pk: boolean;
    fk: boolean;
    notNull: boolean;
}

/**
 * A table as the canvas draws it. `rows` are the columns shown (all, or keys only); `columnCount`
 * counts all of them. `missing` tables are on the diagram but no longer in the schema cache.
 */
export interface TableModel {
    key: TableKey;
    schema: string;
    name: string;
    label: string;
    rows: ColumnRow[];
    columnCount: number;
    estimatedRows: number | null;
    missing: boolean;
    groupId: string | null;
}

export interface TableBox extends TableModel {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** `name`, or `schema.name` when the diagram spans several schemas. */
export function tableLabel(schema: string, name: string, multiSchema: boolean): string {
    return multiSchema ? `${schema}.${name}` : name;
}

/** Whether the tables span more than one schema. */
export function spansSchemas(tables: readonly { schema: string }[]): boolean {
    return new Set(tables.map((t) => t.schema)).size > 1;
}

/** The marker chips before a column name: PK, FK, and NN for NOT NULL columns outside the key. */
export function rowMarkers(row: ColumnRow): string[] {
    const markers: string[] = [];
    if (row.pk) markers.push("PK");
    if (row.fk) markers.push("FK");
    if (row.notNull && !row.pk) markers.push("NN");
    return markers;
}

/**
 * The columns a table shows: all, or (keys only) its primary and foreign key columns. `fkColumns`
 * are the table's columns that are part of a foreign key.
 */
export function tableRows(
    columns: readonly SchemaColumn[],
    fkColumns: ReadonlySet<string>,
    mode: "all" | "keys",
): ColumnRow[] {
    return columns
        .map((c) => ({
            name: c.name,
            type: c.type_name.toLowerCase(),
            pk: c.pk_ordinal != null,
            fk: fkColumns.has(c.name),
            notNull: !c.nullable,
        }))
        .filter((r) => mode === "all" || r.pk || r.fk);
}

export const ROW_COUNT_SPACE = 12;

/** Width of the marker column: the widest set of chips, or 0 when no row has any. */
export function markerWidth(rows: readonly ColumnRow[], measure: Measure): number {
    let widest = 0;
    for (const row of rows) {
        const markers = rowMarkers(row);
        if (markers.length === 0) continue;
        const width = markers.reduce((sum, m) => sum + measure(m, FONTS.marker) + 6, 0);
        widest = Math.max(widest, width);
    }
    return widest;
}

/**
 * A table's size: wide enough for its header (name and row count) and every row (markers, name,
 * type), between the minimum and maximum, rounded up to the grid. Tables with no rows to show
 * keep one line for a note ("No key columns", "Missing from the schema").
 */
export function tableSize(table: TableModel, measure: Measure, countText: string | null): Size {
    const header = measure(table.label, FONTS.name) + (countText ? ROW_COUNT_SPACE + measure(countText, FONTS.row) : 0);
    const markers = markerWidth(table.rows, measure);
    let rows = 0;
    for (const row of table.rows) {
        rows = Math.max(rows, measure(row.name, FONTS.row) + GAP + measure(row.type, FONTS.row));
    }
    const content = Math.max(header, (markers > 0 ? markers + 4 : 0) + rows);
    const width = Math.ceil(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, content + PAD_X * 2)) / GRID) * GRID;
    const lines = Math.max(1, table.rows.length);
    return { width, height: HEADER + lines * ROW + 6 };
}

/** The middle of the row for `column`, or of the header when the column isn't shown. */
export function anchorY(box: TableBox, column: string | undefined): number {
    const i = column === undefined ? -1 : box.rows.findIndex((r) => r.name === column);
    return i < 0 ? box.y + HEADER / 2 : box.y + HEADER + i * ROW + ROW / 2;
}

/** `text`, cut with "…" so it fits in `width`. */
export function fitText(text: string, width: number, font: string, measure: Measure): string {
    if (measure(text, font) <= width) return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (measure(`${text.slice(0, mid)}…`, font) <= width) lo = mid;
        else hi = mid - 1;
    }
    return `${text.slice(0, lo)}…`;
}

// ---- Relations ----

/** A foreign key between two tables on the diagram. `optional` when any of its columns is nullable. */
export interface Relation {
    id: string;
    key: ForeignKey;
    child: TableKey;
    parent: TableKey;
    optional: boolean;
    oneToOne: boolean;
}

/** The keys whose both ends are on the diagram, as relations, in key order. */
export function buildRelations(
    keys: readonly ForeignKey[],
    onDiagram: ReadonlySet<TableKey>,
    columns: ReadonlyMap<TableKey, readonly SchemaColumn[]>,
): Relation[] {
    const relations: Relation[] = [];
    const seen = new Map<TableKey, number>();
    for (const key of keys) {
        const child = tableKeyOf(key.schema, key.table);
        const parent = tableKeyOf(key.ref_schema, key.ref_table);
        const n = (seen.get(child) ?? 0) + 1;
        seen.set(child, n);
        if (!onDiagram.has(child) || !onDiagram.has(parent)) continue;
        const cols = columns.get(child) ?? [];
        const optional = key.columns.some((name) => cols.find((c) => c.name === name)?.nullable ?? true);
        relations.push({ id: `${child}#${n}`, key, child, parent, optional, oneToOne: key.one_to_one });
    }
    return relations;
}

export type ParentEnd = "one" | "zero-or-one";
export type ChildEnd = "many" | "one";

/** The parent end is one (or zero-or-one when the key is nullable); the child end many, or one for 1-to-1. */
export function endMarkers(relation: Pick<Relation, "optional" | "oneToOne">): { parent: ParentEnd; child: ChildEnd } {
    return { parent: relation.optional ? "zero-or-one" : "one", child: relation.oneToOne ? "one" : "many" };
}

/** Where a relation meets a table, and which way it leaves it (1 to the right, -1 to the left). */
export interface End {
    x: number;
    y: number;
    dir: 1 | -1;
}

export interface Route {
    points: Point[];
    d: string;
    child: End;
    parent: End;
}

/** An SVG path through `points` with rounded corners. */
export function roundedPath(points: readonly Point[], radius = 6): string {
    const [first, ...rest] = points;
    if (!first) return "";
    let d = `M${first.x} ${first.y}`;
    for (let i = 0; i < rest.length; i++) {
        const p = rest[i] as Point;
        const prev = points[i] as Point;
        const next = rest[i + 1];
        if (!next) {
            d += ` L${p.x} ${p.y}`;
            break;
        }
        const inLen = Math.hypot(p.x - prev.x, p.y - prev.y);
        const outLen = Math.hypot(next.x - p.x, next.y - p.y);
        const r = Math.min(radius, inLen / 2, outLen / 2);
        if (r <= 0.5) {
            d += ` L${p.x} ${p.y}`;
            continue;
        }
        const a = { x: p.x - ((p.x - prev.x) / inLen) * r, y: p.y - ((p.y - prev.y) / inLen) * r };
        const b = { x: p.x + ((next.x - p.x) / outLen) * r, y: p.y + ((next.y - p.y) / outLen) * r };
        d += ` L${a.x} ${a.y} Q${p.x} ${p.y} ${b.x} ${b.y}`;
    }
    return d;
}

/**
 * The route of a relation: out of the side of each table that faces the other, with a vertical
 * segment between (moved by `spread` steps when several keys join the same tables). Tables that
 * overlap horizontally are joined around the side where the line is shorter. Self-references loop
 * on the right.
 */
export function route(child: TableBox, parent: TableBox, relation: Relation, spread = 0): Route {
    const yc = anchorY(child, relation.key.columns[0]);
    let yp = anchorY(parent, relation.key.ref_columns[0]);
    const offset = spread * SPREAD;

    let points: Point[];
    let childDir: 1 | -1;
    let parentDir: 1 | -1;
    if (child.key === parent.key) {
        if (yp === yc) yp = child.y + HEADER / 2;
        const x0 = child.x + child.width;
        const xo = x0 + STUB + Math.abs(offset);
        points = [
            { x: x0, y: yc },
            { x: xo, y: yc },
            { x: xo, y: yp },
            { x: x0, y: yp },
        ];
        childDir = 1;
        parentDir = 1;
    } else if (child.x + child.width + STUB * 2 <= parent.x) {
        const x0 = child.x + child.width;
        const x1 = parent.x;
        const mid = Math.min(x1 - STUB, Math.max(x0 + STUB, (x0 + x1) / 2 + offset));
        points = [
            { x: x0, y: yc },
            { x: mid, y: yc },
            { x: mid, y: yp },
            { x: x1, y: yp },
        ];
        childDir = 1;
        parentDir = -1;
    } else if (parent.x + parent.width + STUB * 2 <= child.x) {
        const x0 = child.x;
        const x1 = parent.x + parent.width;
        const mid = Math.max(x1 + STUB, Math.min(x0 - STUB, (x0 + x1) / 2 + offset));
        points = [
            { x: x0, y: yc },
            { x: mid, y: yc },
            { x: mid, y: yp },
            { x: x1, y: yp },
        ];
        childDir = -1;
        parentDir = 1;
    } else {
        const cr = child.x + child.width;
        const pr = parent.x + parent.width;
        const right = Math.max(cr, pr) + STUB + Math.abs(offset);
        const left = Math.min(child.x, parent.x) - STUB - Math.abs(offset);
        const useRight = right - cr + (right - pr) <= child.x - left + (parent.x - left);
        const x = useRight ? right : left;
        const x0 = useRight ? cr : child.x;
        const x1 = useRight ? pr : parent.x;
        points = [
            { x: x0, y: yc },
            { x, y: yc },
            { x, y: yp },
            { x: x1, y: yp },
        ];
        childDir = useRight ? 1 : -1;
        parentDir = childDir;
    }

    const first = points[0] as Point;
    const last = points[points.length - 1] as Point;
    return {
        points,
        d: roundedPath(points),
        child: { x: first.x, y: first.y, dir: childDir },
        parent: { x: last.x, y: last.y, dir: parentDir },
    };
}

/**
 * Spread steps for each relation: keys joining the same two tables get steps around 0 (-0.5, 0.5,
 * …), so their vertical segments don't overlap.
 */
export function spreadSteps(relations: readonly Relation[]): Map<string, number> {
    const pairs = new Map<string, Relation[]>();
    for (const r of relations) {
        const pair = [r.child, r.parent].sort().join("\u0000");
        pairs.set(pair, [...(pairs.get(pair) ?? []), r]);
    }
    const steps = new Map<string, number>();
    for (const list of pairs.values()) {
        for (const [i, r] of list.entries()) steps.set(r.id, i - (list.length - 1) / 2);
    }
    return steps;
}

export interface MarkerShape {
    d: string;
    circle: { cx: number; cy: number; r: number } | null;
}

/** The end marker's lines (and circle) where a relation meets a table. */
export function markerShape(kind: ParentEnd | ChildEnd, end: End): MarkerShape {
    const { x, y, dir } = end;
    switch (kind) {
        case "one":
            return { d: `M${x + dir * 10} ${y - 6} L${x + dir * 10} ${y + 6}`, circle: null };
        case "zero-or-one":
            return {
                d: `M${x + dir * 8} ${y - 6} L${x + dir * 8} ${y + 6}`,
                circle: { cx: x + dir * 17, cy: y, r: 4 },
            };
        case "many":
            return {
                d: `M${x + dir * 12} ${y} L${x} ${y - 6} M${x + dir * 12} ${y} L${x} ${y + 6}`,
                circle: null,
            };
    }
}

// ---- Rectangles ----

export function union(rects: readonly Rect[]): Rect | null {
    if (rects.length === 0) return null;
    let x0 = Number.POSITIVE_INFINITY;
    let y0 = Number.POSITIVE_INFINITY;
    let x1 = Number.NEGATIVE_INFINITY;
    let y1 = Number.NEGATIVE_INFINITY;
    for (const r of rects) {
        x0 = Math.min(x0, r.x);
        y0 = Math.min(y0, r.y);
        x1 = Math.max(x1, r.x + r.width);
        y1 = Math.max(y1, r.y + r.height);
    }
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

export function inflate(rect: Rect, by: number): Rect {
    return { x: rect.x - by, y: rect.y - by, width: rect.width + by * 2, height: rect.height + by * 2 };
}

/** The rectangle between two corners, in any order. */
export function rectBetween(a: Point, b: Point): Rect {
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

/** Whether two rectangles overlap or touch. */
export function touches(a: Rect, b: Rect): boolean {
    return a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;
}

export function contains(rect: Rect, p: Point): boolean {
    return p.x >= rect.x && p.x <= rect.x + rect.width && p.y >= rect.y && p.y <= rect.y + rect.height;
}

export function center(rect: Rect): Point {
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

// ---- Snapping and moving ----

export function snap(value: number, grid = GRID): number {
    return Math.round(value / grid) * grid;
}

/**
 * Moves `keys` by a drag of (`dx`, `dy`) from their start positions. With snap on, the dragged
 * table (`anchor`) lands on the grid and the others keep their offsets from it.
 */
export function moveTables(
    start: ReadonlyMap<TableKey, Point>,
    keys: readonly TableKey[],
    anchor: TableKey,
    dx: number,
    dy: number,
    snapOn: boolean,
): Map<TableKey, Point> {
    const from = start.get(anchor) ?? { x: 0, y: 0 };
    let mx = dx;
    let my = dy;
    if (snapOn) {
        mx = snap(from.x + dx) - from.x;
        my = snap(from.y + dy) - from.y;
    }
    const moved = new Map<TableKey, Point>();
    for (const key of keys) {
        const p = start.get(key);
        if (p) moved.set(key, { x: p.x + mx, y: p.y + my });
    }
    return moved;
}

/**
 * Positions for tables not placed yet: in a column to the right of the placed ones, on the grid,
 * from their top. With nothing placed, the column starts at the origin.
 */
export function placeNew(placed: readonly Rect[], sizes: readonly (Size & { key: TableKey })[]): Map<TableKey, Point> {
    const bounds = union(placed);
    const x = bounds ? Math.ceil((bounds.x + bounds.width + GRID * 3) / GRID) * GRID : 0;
    let y = bounds ? snap(bounds.y) : 0;
    const positions = new Map<TableKey, Point>();
    for (const size of sizes) {
        positions.set(size.key, { x, y });
        y = Math.ceil((y + size.height + GRID * 2) / GRID) * GRID;
    }
    return positions;
}

// ---- Viewport ----

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;

export interface View {
    cx: number;
    cy: number;
    zoom: number;
}

export function clampZoom(zoom: number): number {
    return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** The canvas area the view shows. */
export function viewBox(view: View, size: Size): Rect {
    const width = size.width / view.zoom;
    const height = size.height / view.zoom;
    return { x: view.cx - width / 2, y: view.cy - height / 2, width, height };
}

/** The canvas point under a point of the view (relative to its top-left corner). */
export function toCanvas(view: View, size: Size, screen: Point): Point {
    const box = viewBox(view, size);
    return { x: box.x + screen.x / view.zoom, y: box.y + screen.y / view.zoom };
}

/** Zooms by `factor`, keeping the canvas point under `screen` where it is. */
export function zoomAt(view: View, size: Size, screen: Point, factor: number): View {
    const zoom = clampZoom(view.zoom * factor);
    const p = toCanvas(view, size, screen);
    return {
        zoom,
        cx: p.x - (screen.x - size.width / 2) / zoom,
        cy: p.y - (screen.y - size.height / 2) / zoom,
    };
}

/** Moves the view by screen pixels. */
export function panBy(view: View, dx: number, dy: number): View {
    return { ...view, cx: view.cx + dx / view.zoom, cy: view.cy + dy / view.zoom };
}

/** A view showing all of `bounds` with `padding` screen pixels around it, never above 100%. */
export function fitView(bounds: Rect | null, size: Size, padding = 48): View {
    if (!bounds) return { cx: 0, cy: 0, zoom: 1 };
    const zoom = clampZoom(
        Math.min(
            1,
            (size.width - padding * 2) / Math.max(bounds.width, 1),
            (size.height - padding * 2) / Math.max(bounds.height, 1),
        ),
    );
    const c = center(bounds);
    return { cx: c.x, cy: c.y, zoom };
}

/** A view with `rect` in the middle, keeping the zoom unless the rect wouldn't fit. */
export function centerOn(view: View, rect: Rect, size: Size): View {
    const zoom = Math.min(view.zoom, fitView(rect, size).zoom);
    const c = center(rect);
    return { cx: c.x, cy: c.y, zoom };
}

// ---- Selection ----

export type SelectMode = "replace" | "add" | "toggle";

/** Tables a selection box touches. */
export function boxHits(box: Rect, tables: readonly TableBox[]): TableKey[] {
    return tables.filter((t) => touches(box, t)).map((t) => t.key);
}

/** The selection after a click or box: replace it, add to it, or flip each hit table. */
export function combineSelection(
    previous: ReadonlySet<TableKey>,
    hits: Iterable<TableKey>,
    mode: SelectMode,
): Set<TableKey> {
    if (mode === "replace") return new Set(hits);
    const next = new Set(previous);
    for (const key of hits) {
        if (mode === "toggle" && previous.has(key)) next.delete(key);
        else next.add(key);
    }
    return next;
}

/** Tables one foreign key away from `tables`, in either direction, not already among them. */
export function relatedTables(tables: ReadonlySet<TableKey>, keys: readonly ForeignKey[]): Set<TableKey> {
    const related = new Set<TableKey>();
    for (const key of keys) {
        const child = tableKeyOf(key.schema, key.table);
        const parent = tableKeyOf(key.ref_schema, key.ref_table);
        if (tables.has(child) && !tables.has(parent)) related.add(parent);
        if (tables.has(parent) && !tables.has(child)) related.add(child);
    }
    return related;
}

/** What stays lit while `tables` are selected: they, their neighbors, and the relations between. */
export function highlight(
    tables: ReadonlySet<TableKey>,
    relations: readonly Relation[],
): { tables: Set<TableKey>; relations: Set<string> } {
    const lit = new Set(tables);
    const lines = new Set<string>();
    for (const r of relations) {
        if (tables.has(r.child) || tables.has(r.parent)) {
            lines.add(r.id);
            lit.add(r.child);
            lit.add(r.parent);
        }
    }
    return { tables: lit, relations: lines };
}

// ---- Groups ----

export interface GroupArea {
    id: string;
    bounds: Rect | null;
}

/** A group's area: its tables plus padding, with the title strip on top; `null` with no tables. */
export function groupBounds(members: readonly Rect[]): Rect | null {
    const box = union(members);
    if (!box) return null;
    return {
        x: box.x - GROUP_PAD,
        y: box.y - GROUP_PAD - GROUP_TITLE,
        width: box.width + GROUP_PAD * 2,
        height: box.height + GROUP_PAD * 2 + GROUP_TITLE,
    };
}

/** The title strip at the top of a group's area. */
export function groupTitle(bounds: Rect): Rect {
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: GROUP_TITLE };
}

/** The topmost group (last in `groups`) whose area holds `point`, or `null`. */
export function dropTarget(point: Point, groups: readonly GroupArea[]): string | null {
    for (let i = groups.length - 1; i >= 0; i--) {
        const g = groups[i] as GroupArea;
        if (g.bounds && contains(g.bounds, point)) return g.id;
    }
    return null;
}

/**
 * Where dragged tables land. Groups are measured without the dragged tables. A group whose tables
 * are all being dragged moves with them, so it stays theirs when they land outside every other group.
 */
export function dragTarget(
    point: Point,
    dragged: ReadonlySet<TableKey>,
    tables: readonly TableBox[],
    groupIds: readonly string[],
): { target: string | null; areas: GroupArea[] } {
    const areas = groupIds.map((id) => ({
        id,
        bounds: groupBounds(tables.filter((t) => t.groupId === id && !dragged.has(t.key))),
    }));
    let target = dropTarget(point, areas);
    if (target === null) {
        const own = new Set(tables.filter((t) => dragged.has(t.key)).map((t) => t.groupId));
        const [only] = [...own];
        if (own.size === 1 && only && tables.every((t) => t.groupId !== only || dragged.has(t.key))) target = only;
    }
    return { target, areas };
}

// ---- Keyboard order ----

export type FocusItem = { kind: "group"; id: string } | { kind: "table"; key: TableKey };

/** Top to bottom (rows of one grid step), then left to right. */
export function readingOrder<T extends Point>(items: readonly T[]): T[] {
    return [...items].sort((a, b) => Math.round(a.y / GRID) - Math.round(b.y / GRID) || a.x - b.x);
}

/**
 * Tab order: each group (in reading order of its area) followed by its tables, then tables outside
 * groups. Tables read top to bottom, then left to right.
 */
export function focusOrder(tables: readonly TableBox[], groupIds: readonly string[]): FocusItem[] {
    const items: FocusItem[] = [];
    const groups = groupIds
        .map((id) => ({ id, bounds: groupBounds(tables.filter((t) => t.groupId === id)) }))
        .filter((g): g is { id: string; bounds: Rect } => g.bounds !== null);
    for (const g of readingOrder(groups.map((g) => ({ ...g, x: g.bounds.x, y: g.bounds.y })))) {
        items.push({ kind: "group", id: g.id });
        for (const t of readingOrder(tables.filter((t) => t.groupId === g.id))) {
            items.push({ kind: "table", key: t.key });
        }
    }
    const grouped = new Set(groups.map((g) => g.id));
    for (const t of readingOrder(tables.filter((t) => !t.groupId || !grouped.has(t.groupId)))) {
        items.push({ kind: "table", key: t.key });
    }
    return items;
}

// ---- Labels ----

function list(names: readonly string[]): string {
    if (names.length <= 1) return names[0] ?? "";
    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** "orders, 12 columns, references customers and products, referenced by order_items". */
export function tableAriaLabel(
    table: TableModel,
    relations: readonly Relation[],
    labelOf: (key: TableKey) => string,
): string {
    if (table.missing) return `${table.label}, missing from the schema`;
    const parts = [table.label, `${table.columnCount} ${table.columnCount === 1 ? "column" : "columns"}`];
    const refs = [...new Set(relations.filter((r) => r.child === table.key).map((r) => labelOf(r.parent)))];
    const by = [...new Set(relations.filter((r) => r.parent === table.key).map((r) => labelOf(r.child)))];
    if (refs.length) parts.push(`references ${list(refs)}`);
    if (by.length) parts.push(`referenced by ${list(by)}`);
    return parts.join(", ");
}

/** "customers to orders, one to many: orders (customer_id) references customers (id)". */
export function relationLabel(relation: Relation, labelOf: (key: TableKey) => string): string {
    const from = `${labelOf(relation.child)} (${relation.key.columns.join(", ")})`;
    const to = `${labelOf(relation.parent)} (${relation.key.ref_columns.join(", ")})`;
    const kind = relation.oneToOne ? "one to one" : "one to many";
    return `${labelOf(relation.parent)} to ${labelOf(relation.child)}, ${kind}: ${from} references ${to}`;
}
