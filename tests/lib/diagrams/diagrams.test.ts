import { describe, expect, it } from "vitest";

import {
    copyName,
    DEFAULT_OPTIONS,
    diagramKey,
    GROUP_COLORS,
    groupColor,
    isDiagramKey,
    newDiagramName,
    nextGroupColor,
    parseDiagramKey,
    parseOptions,
    parseViewport,
} from "@/lib/diagrams/diagrams";
import { autoLayout } from "@/lib/diagrams/layout";
import { parseHistoryKey } from "@/lib/history/history";
import { parseTableKey } from "@/lib/tabs/tableTabs";
import { tabsReducer } from "@/lib/tabs/tabs";

const ID = "0b9e5c7e-3f1a-4c2b-9d8e-1a2b3c4d5e6f";

describe("diagram tab keys", () => {
    it("round-trip ids", () => {
        expect(isDiagramKey(diagramKey(ID))).toBe(true);
        expect(parseDiagramKey(diagramKey(ID))).toBe(ID);
        expect(parseDiagramKey(diagramKey(ID.toUpperCase()))).toBe(ID);
    });

    it("are not other tabs, and others aren't them", () => {
        expect(parseDiagramKey("/diagram/nope")).toBeNull();
        expect(parseDiagramKey("diagrams/a.sql")).toBeNull();
        expect(parseTableKey(diagramKey(ID))).toBeNull();
        expect(parseHistoryKey(diagramKey(ID))).toBeNull();
    });

    it("survive script renames and deletes", () => {
        const key = diagramKey(ID);
        const state = { tabs: [{ path: key, preview: false }], active: key };
        expect(tabsReducer(state, { type: "removed", path: "diagram" }).tabs).toHaveLength(1);
        expect(tabsReducer(state, { type: "renamed", from: "diagram", to: "x" }).tabs[0]?.path).toBe(key);
    });
});

describe("options and viewport", () => {
    it("fall back field by field", () => {
        expect(parseOptions(null)).toEqual(DEFAULT_OPTIONS);
        expect(parseOptions("not json")).toEqual(DEFAULT_OPTIONS);
        expect(parseOptions('{"columns":"keys","snap":"yes"}')).toEqual({ ...DEFAULT_OPTIONS, columns: "keys" });
        expect(parseOptions('{"rowCounts":false,"extra":1}')).toEqual({ ...DEFAULT_OPTIONS, rowCounts: false });
    });

    it("keep a viewport only when it's whole", () => {
        expect(parseViewport(null)).toBeNull();
        expect(parseViewport('{"cx":1,"cy":2,"zoom":0.5}')).toEqual({ cx: 1, cy: 2, zoom: 0.5 });
        expect(parseViewport('{"cx":1,"cy":2,"zoom":0}')).toBeNull();
        expect(parseViewport('{"cx":1}')).toBeNull();
    });
});

describe("names and colors", () => {
    it("number copies and new diagrams", () => {
        expect(copyName("Shop", [])).toBe("Shop copy");
        expect(copyName("Shop", ["Shop copy", "Shop copy 2"])).toBe("Shop copy 3");
        expect(newDiagramName([])).toBe("Diagram");
        expect(newDiagramName(["Diagram"])).toBe("Diagram 2");
    });

    it("pick unused group colors first", () => {
        expect(nextGroupColor([])).toBe("blue");
        expect(nextGroupColor(["blue"])).toBe("green");
        expect(nextGroupColor([...GROUP_COLORS])).toBe(GROUP_COLORS[0]);
        expect(groupColor("purple")).toBe("purple");
        expect(groupColor("chartreuse")).toBe("gray");
    });
});

describe("auto-layout", () => {
    const table = (key: string, groupId: string | null = null, height = 100) => ({ key, width: 200, height, groupId });

    function bounds(
        positions: Map<string, { x: number; y: number }>,
        tables: { key: string; width: number; height: number }[],
    ) {
        const xs = tables.map((t) => positions.get(t.key)?.x ?? 0);
        const ys = tables.map((t) => positions.get(t.key)?.y ?? 0);
        const x1 = Math.max(...tables.map((t, i) => (xs[i] as number) + t.width));
        const y1 = Math.max(...tables.map((t, i) => (ys[i] as number) + t.height));
        return { width: x1 - Math.min(...xs), height: y1 - Math.min(...ys) };
    }

    function expectNoOverlap(
        positions: Map<string, { x: number; y: number }>,
        tables: { key: string; width: number; height: number }[],
    ) {
        for (let i = 0; i < tables.length; i++) {
            for (let j = i + 1; j < tables.length; j++) {
                const a = tables[i] as { key: string; width: number; height: number };
                const b = tables[j] as { key: string; width: number; height: number };
                const p = positions.get(a.key) as { x: number; y: number };
                const q = positions.get(b.key) as { x: number; y: number };
                const apart =
                    p.x + a.width <= q.x || q.x + b.width <= p.x || p.y + a.height <= q.y || q.y + b.height <= p.y;
                expect(apart, `${a.key} overlaps ${b.key}`).toBe(true);
            }
        }
    }

    it("packs tables without keys into rows, not one long line", () => {
        const tables = Array.from({ length: 27 }, (_, i) =>
            table(`t${String(i).padStart(2, "0")}`, null, 100 + (i % 5) * 60),
        );
        const positions = autoLayout(tables, []);
        const size = bounds(positions, tables);
        expect(size.width / size.height).toBeGreaterThan(1);
        expect(size.width / size.height).toBeLessThan(3);
        expectNoOverlap(positions, tables);
        // In name order: across a row, then down.
        const first = positions.get("t00") as { x: number; y: number };
        const second = positions.get("t01") as { x: number; y: number };
        expect(second.y).toBe(first.y);
        expect(second.x).toBeGreaterThan(first.x);
        expect((positions.get("t26") as { y: number }).y).toBeGreaterThan(first.y);
    });

    it("packs clusters of related tables first, each laid out with parents on top", () => {
        const tables = [table("a_single"), table("orders"), table("customers"), table("z_single"), table("lines")];
        const positions = autoLayout(tables, [
            { child: "orders", parent: "customers" },
            { child: "lines", parent: "orders" },
        ]);
        const y = (key: string) => positions.get(key)?.y ?? Number.NaN;
        expect(y("customers")).toBeLessThan(y("orders"));
        expect(y("orders")).toBeLessThan(y("lines"));
        expect(positions.get("customers")?.x).toBe(0);
        expectNoOverlap(positions, tables);
    });

    it("keeps a group of unrelated tables together", () => {
        const tables = [table("a"), table("g1", "g"), table("b"), table("g2", "g"), table("c")];
        const positions = autoLayout(tables, []);
        const g1 = positions.get("g1") as { x: number; y: number };
        const g2 = positions.get("g2") as { x: number; y: number };
        // Packed first, side by side, with no other table between them.
        expect(g1.y).toBe(g2.y);
        expect(Math.abs(g1.x - g2.x)).toBeLessThanOrEqual(300);
        expectNoOverlap(positions, tables);
    });

    it("puts parents above children, on the grid, from the origin", () => {
        const positions = autoLayout(
            [table("orders"), table("customers"), table("lines")],
            [
                { child: "orders", parent: "customers" },
                { child: "lines", parent: "orders" },
                { child: "lines", parent: "lines" },
            ],
            { x: 100, y: 40 },
        );
        const y = (key: string) => positions.get(key)?.y ?? Number.NaN;
        expect(y("customers")).toBeLessThan(y("orders"));
        expect(y("orders")).toBeLessThan(y("lines"));
        for (const p of positions.values()) {
            expect(p.x % 20).toBe(0);
            expect(p.y % 20).toBe(0);
        }
        expect(Math.min(...[...positions.values()].map((p) => p.x))).toBe(100);
        expect(Math.min(...[...positions.values()].map((p) => p.y))).toBe(40);
    });

    it("keeps each group's tables together and groups apart", () => {
        const tables = [table("a1", "a"), table("b1", "b"), table("a2", "a"), table("b2", "b"), table("free")];
        const positions = autoLayout(tables, []);
        const boundsOf = (group: string) => {
            const members = tables.filter((t) => t.groupId === group).map((t) => positions.get(t.key));
            const xs = members.map((p) => p?.x ?? 0);
            const ys = members.map((p) => p?.y ?? 0);
            return { x0: Math.min(...xs), x1: Math.max(...xs) + 200, y0: Math.min(...ys), y1: Math.max(...ys) + 100 };
        };
        const a = boundsOf("a");
        const b = boundsOf("b");
        const apart = a.x1 <= b.x0 || b.x1 <= a.x0 || a.y1 <= b.y0 || b.y1 <= a.y0;
        expect(apart).toBe(true);
        // No two tables overlap.
        const all = [...positions.values()];
        for (let i = 0; i < all.length; i++) {
            for (let j = i + 1; j < all.length; j++) {
                const p = all[i] as { x: number; y: number };
                const q = all[j] as { x: number; y: number };
                expect(Math.abs(p.x - q.x) >= 200 || Math.abs(p.y - q.y) >= 100).toBe(true);
            }
        }
    });
});
