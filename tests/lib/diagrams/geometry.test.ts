import { describe, expect, it } from "vitest";

import {
    anchorY,
    boxHits,
    buildRelations,
    centerOn,
    combineSelection,
    dragTarget,
    dropTarget,
    endMarkers,
    fitText,
    fitView,
    focusOrder,
    GRID,
    GROUP_PAD,
    GROUP_TITLE,
    groupBounds,
    HEADER,
    highlight,
    MAX_WIDTH,
    type Measure,
    MIN_WIDTH,
    markerShape,
    moveTables,
    panBy,
    placeNew,
    type Relation,
    ROW,
    rectBetween,
    relatedTables,
    relationLabel,
    route,
    rowMarkers,
    spansSchemas,
    splitTableKey,
    spreadSteps,
    type TableBox,
    tableAriaLabel,
    tableKeyOf,
    tableLabel,
    tableRows,
    tableSize,
    toCanvas,
    touches,
    viewBox,
    zoomAt,
} from "@/lib/diagrams/geometry";
import type { ForeignKey, SchemaColumn } from "@/lib/ipc/bindings";

/** 7px per character, whatever the font. */
const measure: Measure = (text) => text.length * 7;

function column(name: string, type = "integer", extra: Partial<SchemaColumn> = {}): SchemaColumn {
    return {
        schema: "public",
        table_name: "t",
        ordinal: 1,
        name,
        type_name: type,
        nullable: true,
        default_value: null,
        pk_ordinal: null,
        ...extra,
    };
}

function fk(table: string, columns: string[], refTable: string, refColumns: string[], oneToOne = false): ForeignKey {
    return {
        schema: "public",
        table,
        name: null,
        columns,
        ref_schema: "public",
        ref_table: refTable,
        ref_columns: refColumns,
        on_delete: "NO ACTION",
        on_update: "NO ACTION",
        one_to_one: oneToOne,
    };
}

function box(name: string, x: number, y: number, extra: Partial<TableBox> = {}): TableBox {
    return {
        key: tableKeyOf("public", name),
        schema: "public",
        name,
        label: name,
        rows: [
            { name: "id", type: "integer", pk: true, fk: false, notNull: true },
            { name: "parent_id", type: "integer", pk: false, fk: true, notNull: false },
        ],
        columnCount: 2,
        estimatedRows: null,
        missing: false,
        groupId: null,
        x,
        y,
        width: 200,
        height: 100,
        ...extra,
    };
}

const k = (name: string) => tableKeyOf("public", name);

describe("table keys and labels", () => {
    it("round-trip names with dots", () => {
        const key = tableKeyOf("my.schema", "a.b");
        expect(splitTableKey(key)).toEqual({ schema: "my.schema", table: "a.b" });
        expect(tableKeyOf("a.b", "c")).not.toBe(tableKeyOf("a", "b.c"));
    });

    it("show the schema only when the diagram spans several", () => {
        expect(spansSchemas([{ schema: "public" }, { schema: "public" }])).toBe(false);
        expect(spansSchemas([{ schema: "public" }, { schema: "billing" }])).toBe(true);
        expect(tableLabel("billing", "users", true)).toBe("billing.users");
        expect(tableLabel("billing", "users", false)).toBe("users");
    });
});

describe("table rows and sizes", () => {
    const columns = [
        column("id", "INTEGER", { pk_ordinal: 1, nullable: false }),
        column("customer_id", "bigint", { nullable: false }),
        column("note", "text"),
    ];

    it("show all columns or only keys, with markers", () => {
        const all = tableRows(columns, new Set(["customer_id"]), "all");
        expect(all.map((r) => r.name)).toEqual(["id", "customer_id", "note"]);
        expect(all[0]?.type).toBe("integer");
        expect(all.map(rowMarkers)).toEqual([["PK"], ["FK", "NN"], []]);
        expect(tableRows(columns, new Set(["customer_id"]), "keys").map((r) => r.name)).toEqual(["id", "customer_id"]);
    });

    it("fit the widest line, between the minimum and maximum, on the grid", () => {
        const rows = tableRows(columns, new Set(), "all");
        const table = { ...box("orders", 0, 0), rows, columnCount: 3 };
        const size = tableSize(table, measure, null);
        // NN chip (2 × 7 + 6) + 4, then "customer_id" + 16 + "bigint", plus padding: 179, up to 180.
        expect(size.width).toBe(180);
        expect(size.height).toBe(HEADER + 3 * ROW + 6);
        const small = { ...table, rows: tableRows([column("id")], new Set(), "all") };
        expect(tableSize(small, measure, null).width).toBe(MIN_WIDTH);

        const wide = { ...table, label: "x".repeat(40) };
        const wideSize = tableSize(wide, measure, "1.2M");
        expect(wideSize.width % GRID).toBe(0);
        expect(wideSize.width).toBeGreaterThanOrEqual(40 * 7 + 4 * 7);

        const huge = { ...table, label: "x".repeat(200) };
        expect(tableSize(huge, measure, null).width).toBe(MAX_WIDTH);
    });

    it("keep a line for a note when no rows show", () => {
        const empty = { ...box("t", 0, 0), rows: [] };
        expect(tableSize(empty, measure, null).height).toBe(HEADER + ROW + 6);
    });

    it("cut long text with an ellipsis", () => {
        expect(fitText("short", 100, "", measure)).toBe("short");
        const cut = fitText("a_very_long_column_name", 70, "", measure);
        expect(cut.endsWith("…")).toBe(true);
        expect(measure(cut, "")).toBeLessThanOrEqual(70);
    });

    it("anchor relations at the column's row, or the header when it's hidden", () => {
        const b = box("t", 0, 100);
        expect(anchorY(b, "id")).toBe(100 + HEADER + ROW / 2);
        expect(anchorY(b, "parent_id")).toBe(100 + HEADER + ROW + ROW / 2);
        expect(anchorY(b, "hidden")).toBe(100 + HEADER / 2);
    });
});

describe("relations", () => {
    const columns = new Map([
        [k("orders"), [column("customer_id", "integer", { nullable: false }), column("coupon_id")]],
        [k("profiles"), [column("customer_id", "integer", { nullable: false })]],
    ]);
    const keys = [
        fk("orders", ["customer_id"], "customers", ["id"]),
        fk("orders", ["coupon_id"], "coupons", ["id"]),
        fk("profiles", ["customer_id"], "customers", ["id"], true),
        fk("orders", ["x"], "elsewhere", ["id"]),
    ];
    const onDiagram = new Set([k("orders"), k("customers"), k("coupons"), k("profiles")]);
    const relations = buildRelations(keys, onDiagram, columns);

    it("keep keys with both ends on the diagram", () => {
        expect(relations.map((r) => r.id)).toEqual([`${k("orders")}#1`, `${k("orders")}#2`, `${k("profiles")}#1`]);
    });

    it("have end markers for each cardinality and nullability", () => {
        const [required, nullable, oneToOne] = relations as [Relation, Relation, Relation];
        expect(endMarkers(required)).toEqual({ parent: "one", child: "many" });
        expect(endMarkers(nullable)).toEqual({ parent: "zero-or-one", child: "many" });
        expect(endMarkers(oneToOne)).toEqual({ parent: "one", child: "one" });
        expect(endMarkers({ optional: true, oneToOne: true })).toEqual({ parent: "zero-or-one", child: "one" });
    });

    it("draw markers outward from the table side", () => {
        expect(markerShape("one", { x: 100, y: 50, dir: 1 }).d).toBe("M110 44 L110 56");
        expect(markerShape("one", { x: 100, y: 50, dir: -1 }).d).toBe("M90 44 L90 56");
        expect(markerShape("zero-or-one", { x: 100, y: 50, dir: 1 }).circle).toEqual({ cx: 117, cy: 50, r: 4 });
        expect(markerShape("many", { x: 100, y: 50, dir: -1 }).d).toBe("M88 50 L100 44 M88 50 L100 56");
    });

    it("read well aloud", () => {
        const label = (key: string) => splitTableKey(key).table;
        expect(relationLabel(relations[0] as Relation, label)).toBe(
            "customers to orders, one to many: orders (customer_id) references customers (id)",
        );
        expect(relationLabel(relations[2] as Relation, label)).toContain("one to one");
        const orders = { ...box("orders", 0, 0), columnCount: 12 };
        expect(tableAriaLabel(orders, relations, label)).toBe("orders, 12 columns, references customers and coupons");
        expect(tableAriaLabel({ ...box("customers", 0, 0), columnCount: 1 }, relations, label)).toBe(
            "customers, 1 column, referenced by orders and profiles",
        );
        expect(tableAriaLabel({ ...orders, missing: true }, relations, label)).toBe("orders, missing from the schema");
    });
});

describe("routes", () => {
    const relation = {
        id: "r",
        key: fk("child", ["parent_id"], "parent", ["id"]),
        child: k("child"),
        parent: k("parent"),
        optional: true,
        oneToOne: false,
    };

    it("join tables side by side from the facing sides", () => {
        const child = box("child", 0, 0);
        const parent = box("parent", 400, 200);
        const r = route(child, parent, relation);
        expect(r.child).toEqual({ x: 200, y: HEADER + ROW + ROW / 2, dir: 1 });
        expect(r.parent).toEqual({ x: 400, y: 200 + HEADER + ROW / 2, dir: -1 });
        expect(r.points.map((p) => p.x)).toEqual([200, 300, 300, 400]);
        expect(r.d.startsWith("M200 ")).toBe(true);

        const mirrored = route(box("child", 400, 0), box("parent", 0, 0), relation);
        expect(mirrored.child.dir).toBe(-1);
        expect(mirrored.parent).toMatchObject({ x: 200, dir: 1 });
    });

    it("go around the shorter side when tables are stacked or overlap", () => {
        const stacked = route(box("child", 0, 300), box("parent", 20, 0), relation);
        expect(stacked.child.dir).toBe(stacked.parent.dir);
        const xs = stacked.points.map((p) => p.x);
        expect(Math.max(...xs)).toBeGreaterThan(220);

        const overlapping = route(box("child", 0, 0), box("parent", 100, 50), relation);
        expect(overlapping.points).toHaveLength(4);
        expect(overlapping.child.dir).toBe(overlapping.parent.dir);
    });

    it("loop self-references on the right", () => {
        const self = { ...relation, child: k("t"), parent: k("t"), key: fk("t", ["parent_id"], "t", ["id"]) };
        const t = box("t", 0, 0);
        const r = route(t, t, self);
        expect(r.child.dir).toBe(1);
        expect(r.parent.dir).toBe(1);
        expect(r.points[1]?.x).toBeGreaterThan(200);
        expect(r.child.y).not.toBe(r.parent.y);
    });

    it("spread keys between the same tables", () => {
        const a = { ...relation, id: "a" };
        const b = { ...relation, id: "b" };
        const c = { ...relation, id: "c", parent: k("other") };
        const steps = spreadSteps([a, b, c]);
        expect([steps.get("a"), steps.get("b"), steps.get("c")]).toEqual([-0.5, 0.5, 0]);
        const left = route(box("child", 0, 0), box("parent", 400, 0), a, -0.5);
        const right = route(box("child", 0, 0), box("parent", 400, 0), b, 0.5);
        expect(left.points[1]?.x).not.toBe(right.points[1]?.x);
    });
});

describe("viewport", () => {
    const size = { width: 800, height: 600 };

    it("maps between the view and the canvas", () => {
        const view = { cx: 100, cy: 50, zoom: 2 };
        expect(viewBox(view, size)).toEqual({ x: -100, y: -100, width: 400, height: 300 });
        expect(toCanvas(view, size, { x: 400, y: 300 })).toEqual({ x: 100, y: 50 });
        expect(toCanvas(view, size, { x: 0, y: 0 })).toEqual({ x: -100, y: -100 });
    });

    it("zoom about a point, keeping it in place", () => {
        const view = { cx: 0, cy: 0, zoom: 1 };
        const at = { x: 600, y: 100 };
        const before = toCanvas(view, size, at);
        const zoomed = zoomAt(view, size, at, 2);
        expect(zoomed.zoom).toBe(2);
        const after = toCanvas(zoomed, size, at);
        expect(after.x).toBeCloseTo(before.x);
        expect(after.y).toBeCloseTo(before.y);
        expect(zoomAt(view, size, at, 1000).zoom).toBe(4);
        expect(zoomAt(view, size, at, 0.0001).zoom).toBe(0.1);
    });

    it("pan by screen pixels", () => {
        expect(panBy({ cx: 0, cy: 0, zoom: 2 }, 100, -40)).toEqual({ cx: 50, cy: -20, zoom: 2 });
    });

    it("fit one table, many, or none", () => {
        expect(fitView(null, size)).toEqual({ cx: 0, cy: 0, zoom: 1 });
        expect(fitView({ x: 0, y: 0, width: 200, height: 100 }, size)).toEqual({ cx: 100, cy: 50, zoom: 1 });
        const wide = fitView({ x: 0, y: 0, width: 4000, height: 100 }, size);
        expect(wide.zoom).toBeCloseTo((800 - 96) / 4000);
        expect(wide.cx).toBe(2000);
    });

    it("center on a rect, zooming out only when it doesn't fit", () => {
        expect(centerOn({ cx: 0, cy: 0, zoom: 2 }, { x: 100, y: 100, width: 100, height: 100 }, size)).toEqual({
            cx: 150,
            cy: 150,
            zoom: 1,
        });
    });
});

describe("box selection", () => {
    const tables = [box("a", 0, 0), box("b", 300, 0), box("c", 0, 300)];

    it("selects every table the box touches", () => {
        expect(boxHits(rectBetween({ x: 250, y: 50 }, { x: 150, y: 10 }), tables)).toEqual([k("a")]);
        expect(boxHits(rectBetween({ x: 199, y: 99 }, { x: 301, y: 101 }), tables)).toEqual([k("a"), k("b")]);
        expect(boxHits(rectBetween({ x: 210, y: 110 }, { x: 290, y: 290 }), tables)).toEqual([]);
        // Touching an edge counts.
        expect(touches({ x: 200, y: 0, width: 0, height: 0 }, tables[0] as TableBox)).toBe(true);
    });

    it("works at any zoom, in canvas coordinates", () => {
        const view = { cx: 0, cy: 0, zoom: 0.25 };
        const size = { width: 400, height: 400 };
        const a = toCanvas(view, size, { x: 200, y: 200 });
        const b = toCanvas(view, size, { x: 300, y: 300 });
        expect(boxHits(rectBetween(a, b), tables)).toEqual([k("a"), k("b"), k("c")]);
    });

    it("replaces, adds to or toggles the selection", () => {
        const previous = new Set(["a", "b"]);
        expect([...combineSelection(previous, ["c"], "replace")]).toEqual(["c"]);
        expect([...combineSelection(previous, ["b", "c"], "add")].sort()).toEqual(["a", "b", "c"]);
        expect([...combineSelection(previous, ["b", "c"], "toggle")].sort()).toEqual(["a", "c"]);
    });

    it("finds related tables in both directions", () => {
        const keys = [fk("orders", ["c"], "customers", ["id"]), fk("lines", ["o"], "orders", ["id"])];
        expect([...relatedTables(new Set([k("orders")]), keys)].sort()).toEqual([k("customers"), k("lines")]);
        expect([...relatedTables(new Set([k("orders"), k("lines")]), keys)]).toEqual([k("customers")]);
    });

    it("lights the selection, its neighbors and relations", () => {
        const relations = [
            { id: "1", child: k("a"), parent: k("b") },
            { id: "2", child: k("c"), parent: k("d") },
        ] as Relation[];
        const lit = highlight(new Set([k("a")]), relations);
        expect([...lit.tables].sort()).toEqual([k("a"), k("b")]);
        expect([...lit.relations]).toEqual(["1"]);
    });
});

describe("moving and placing", () => {
    const start = new Map([
        [k("a"), { x: 0, y: 0 }],
        [k("b"), { x: 300, y: 10 }],
    ]);

    it("moves several tables, snapping the dragged one", () => {
        const moved = moveTables(start, [k("a"), k("b")], k("a"), 27, 13, true);
        expect(moved.get(k("a"))).toEqual({ x: 20, y: 20 });
        expect(moved.get(k("b"))).toEqual({ x: 320, y: 30 });
        const free = moveTables(start, [k("a")], k("a"), 27, 13, false);
        expect(free.get(k("a"))).toEqual({ x: 27, y: 13 });
        expect(free.has(k("b"))).toBe(false);
    });

    it("places new tables in a column to the right, on the grid", () => {
        const placed = [{ x: 10, y: 33, width: 200, height: 100 }];
        const positions = placeNew(placed, [
            { key: "x", width: 160, height: 90 },
            { key: "y", width: 160, height: 50 },
        ]);
        expect(positions.get("x")).toEqual({ x: 280, y: 40 });
        expect(positions.get("y")).toEqual({ x: 280, y: 180 });
        expect(placeNew([], [{ key: "x", width: 1, height: 1 }]).get("x")).toEqual({ x: 0, y: 0 });
    });
});

describe("groups", () => {
    const g1 = "g1";
    const g2 = "g2";
    const tables = [
        box("a", 0, 0, { groupId: g1 }),
        box("b", 300, 0, { groupId: g1 }),
        box("c", 0, 400, { groupId: g2 }),
        box("d", 600, 400),
    ];

    it("have bounds around their tables, with padding and a title strip", () => {
        expect(groupBounds([])).toBeNull();
        expect(groupBounds(tables.slice(0, 2))).toEqual({
            x: -GROUP_PAD,
            y: -GROUP_PAD - GROUP_TITLE,
            width: 500 + GROUP_PAD * 2,
            height: 100 + GROUP_PAD * 2 + GROUP_TITLE,
        });
    });

    it("take a dropped table when its center is inside, the topmost first", () => {
        const areas = [
            { id: g1, bounds: { x: 0, y: 0, width: 100, height: 100 } },
            { id: g2, bounds: { x: 50, y: 50, width: 100, height: 100 } },
            { id: "empty", bounds: null },
        ];
        expect(dropTarget({ x: 75, y: 75 }, areas)).toBe(g2);
        expect(dropTarget({ x: 10, y: 10 }, areas)).toBe(g1);
        expect(dropTarget({ x: 500, y: 500 }, areas)).toBeNull();
    });

    it("measure groups without the dragged tables", () => {
        // Dragging b far away: g1 shrinks to a, so b lands outside every group.
        const away = dragTarget({ x: 2000, y: 2000 }, new Set([k("b")]), tables, [g1, g2]);
        expect(away.target).toBeNull();
        expect(away.areas[0]?.bounds?.width).toBe(200 + GROUP_PAD * 2);
        // Into g2's area.
        expect(dragTarget({ x: 100, y: 450 }, new Set([k("b")]), tables, [g1, g2]).target).toBe(g2);
        // A group whose tables are all dragged moves with them.
        expect(dragTarget({ x: 2000, y: 2000 }, new Set([k("c")]), tables, [g1, g2]).target).toBe(g2);
        expect(dragTarget({ x: 2000, y: 2000 }, new Set([k("a"), k("b")]), tables, [g1, g2]).target).toBe(g1);
        // Tables from two groups landing outside: no group.
        expect(dragTarget({ x: 2000, y: 2000 }, new Set([k("a"), k("c")]), tables, [g1, g2]).target).toBeNull();
    });

    it("come first in tab order, each followed by its tables", () => {
        const order = focusOrder(
            [
                box("z", 0, 0),
                box("c", 0, 400, { groupId: g2 }),
                box("b", 300, 0, { groupId: g1 }),
                box("a", 0, 0, { groupId: g1 }),
            ],
            [g1, g2, "empty"],
        );
        expect(order).toEqual([
            { kind: "group", id: g1 },
            { kind: "table", key: k("a") },
            { kind: "table", key: k("b") },
            { kind: "group", id: g2 },
            { kind: "table", key: k("c") },
            { kind: "table", key: k("z") },
        ]);
    });

    it("read tables top to bottom, then left to right", () => {
        const order = focusOrder([box("r", 300, 5), box("l", 0, 0), box("below", 0, 300)], []);
        expect(order.map((i) => (i.kind === "table" ? splitTableKey(i.key).table : i.id))).toEqual(["l", "r", "below"]);
    });
});
