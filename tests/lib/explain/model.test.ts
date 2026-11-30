import { describe, expect, it } from "vitest";

import {
    change,
    changeText,
    changeTint,
    formatRatio,
    matchNodes,
    sameShape,
    summaryChanges,
} from "@/lib/explain/compare";
import {
    confirmText,
    estimatesReason,
    explainFileName,
    explainKey,
    explainTitle,
    firstLine,
    isExplainKey,
    parseExplainKey,
} from "@/lib/explain/explain";
import {
    arrowWidth,
    BOX_HEIGHT,
    boxText,
    graphMove,
    layoutGraph,
    MAX_ARROW,
    nodeAriaLabel,
    overlayText,
    visibleNodes,
} from "@/lib/explain/graph";
import type { PlanNode } from "@/lib/explain/plan";
import { planText } from "@/lib/explain/text";
import { SCRATCHPAD } from "@/lib/scripts/scratchpad";
import { fixturePlan, handPlan } from "./fixtures";

describe("Text export", () => {
    it("writes PostgreSQL's indented style with costs, actual times, details and the footer", () => {
        const text = planText(fixturePlan("pg-parallel"));
        const lines = text.split("\n");
        expect(lines[0]).toMatch(
            /^Finalize GroupAggregate {2}\(cost=[\d.]+\.\.[\d.]+ rows=\d+ width=\d+\) \(actual time=/,
        );
        expect(lines[1]).toBe("  Group Key: o.status");
        expect(text).toMatch(/\n {2}-> {2}Gather Merge {2}\(cost=/);
        expect(text).toMatch(/\n {8}-> {2}Sort/);
        expect(text).toMatch(/\n {14}Sort Method: quicksort {2}Memory: \d+kB/);
        expect(text).toMatch(/Workers Launched: 2/);
        expect(text).toMatch(/Buffers: shared hit=\d+/);
        expect(text).toMatch(/\nPlanning Time: [\d.]+ ms\n/);
        expect(text).toMatch(/\nExecution Time: [\d.]+ ms\n$/);
        expect(text).toMatch(/Settings: .*parallel_setup_cost = '0'/);
    });

    it("names subplans, never-executed nodes, triggers and JIT", () => {
        expect(planText(fixturePlan("pg-subplans"))).toMatch(/\n {2}InitPlan 2\n {4}-> {2}Aggregate/);
        expect(planText(fixturePlan("pg-never-executed"))).toMatch(/\(never executed\)/);
        expect(planText(fixturePlan("pg-insert-triggers"))).toMatch(/\nTrigger orders_audit: time=[\d.]+ calls=2/);
        expect(planText(fixturePlan("pg-jit"))).toMatch(/\nJIT:\n {2}Functions: \d+\n {2}Timing: .*Total [\d.]+ ms/);
    });

    it("leaves out actual times for estimates", () => {
        const text = planText(fixturePlan("pg-estimates"));
        expect(text).not.toMatch(/actual/);
        expect(text).not.toMatch(/Execution Time/);
    });

    it("writes SQLite plans as the sqlite3 shell does", () => {
        expect(planText(fixturePlan("sqlite-compound"))).toBe(
            [
                "QUERY PLAN",
                "`--COMPOUND QUERY",
                "   |--LEFT-MOST SUBQUERY",
                "   |  `--SCAN items",
                "   `--UNION USING TEMP B-TREE",
                "      `--SCAN tags",
                "",
            ].join("\n"),
        );
    });
});

describe("Compare", () => {
    const loop = (inner: number, rows = 100) =>
        handPlan(
            {
                "Node Type": "Nested Loop",
                "Actual Total Time": 10,
                "Actual Loops": 1,
                "Actual Rows": rows,
                "Plan Rows": 100,
                "Total Cost": 50,
                Plans: [
                    {
                        "Node Type": "Seq Scan",
                        "Relation Name": "a",
                        "Actual Total Time": 2,
                        "Actual Loops": 1,
                        "Actual Rows": 100,
                        "Plan Rows": 100,
                    },
                    {
                        "Node Type": "Index Scan",
                        "Relation Name": "b",
                        "Index Name": "b_pkey",
                        "Actual Total Time": inner,
                        "Actual Loops": 100,
                        "Actual Rows": 1,
                        "Plan Rows": 1,
                    },
                ],
            },
            { "Execution Time": 10, "Planning Time": 0.2 },
        );

    it("lines up plans of the same shape node for node", () => {
        const before = loop(0.05);
        const after = loop(0.02);
        expect(sameShape(before, after)).toBe(true);
        const match = matchNodes(before, after);
        expect([...match.forward]).toEqual([
            [0, 0],
            [1, 1],
            [2, 2],
        ]);
    });

    it("matches nodes of different shapes by type, relation, index and alias, first come first served", () => {
        const before = loop(0.05);
        const after = handPlan({
            "Node Type": "Hash Join",
            Plans: [
                { "Node Type": "Seq Scan", "Relation Name": "a" },
                { "Node Type": "Hash", Plans: [{ "Node Type": "Seq Scan", "Relation Name": "b" }] },
            ],
        });
        expect(sameShape(before, after)).toBe(false);
        const match = matchNodes(before, after);
        expect(match.forward.get(1)).toBe(1);
        // The index scan on b has no counterpart; nor do the hash nodes.
        expect(match.forward.has(2)).toBe(false);
        expect(match.back.has(0)).toBe(false);
        expect(match.back.has(3)).toBe(false);
    });

    it("writes changes before → after, with the ratio", () => {
        expect(changeText("duration", change(312, 120))).toBe("312 ms → 120 ms (−62%)");
        expect(changeText("rows", change(1204, 980))).toBe("1,204 rows → 980 rows (−19%)");
        expect(changeText("duration", change(null, 4))).toBe("– → 4.0 ms");
        expect(formatRatio(0.001)).toBe("±0%");
        expect(formatRatio(1.4)).toBe("+140%");
    });

    it("tints worse and better by how big the change is, with an arrow", () => {
        expect(changeTint(change(100, 102))).toEqual({ direction: "same", strength: 0, arrow: "" });
        const worse = changeTint(change(100, 800));
        expect(worse.direction).toBe("worse");
        expect(worse.strength).toBe(1);
        expect(worse.arrow).toBe("▲");
        const better = changeTint(change(100, 50));
        expect(better.direction).toBe("better");
        expect(better.strength).toBeCloseTo(1 / 3);
        expect(better.arrow).toBe("▼");
        expect(changeTint(change(100, 90)).strength).toBe(0.15);
        expect(changeTint(change(null, 3)).direction).toBe("same");
    });

    it("summarizes both runs", () => {
        const rows = summaryChanges(loop(0.05), loop(0.02, 90));
        expect(rows.map((r) => r.label)).toEqual(["Planning", "Execution", "Rows", "Cost"]);
        expect(rows.find((r) => r.label === "Rows")?.change).toMatchObject({ before: 100, after: 90 });
    });

    it("shows both runs' values in overlay boxes", () => {
        const before = loop(0.05);
        const after = loop(0.02);
        const text = overlayText(before, before.nodes[2] as PlanNode, after, after.nodes[2] as PlanNode, "duration");
        expect(text.lines[0]).toBe("5.0 ms → 2.0 ms (−60%)");
        expect(text.lines[1]).toBe("100 rows → 100 rows (±0%)");
    });
});

describe("Graph", () => {
    it("puts the root at the top and children below in plan order, without overlaps", () => {
        const plan = fixturePlan("pg-cte");
        const layout = layoutGraph(plan);
        expect(layout.boxes).toHaveLength(plan.nodes.length);
        const root = layout.byId.get(0);
        expect(root?.y).toBe(0);
        for (const node of plan.nodes) {
            const box = layout.byId.get(node.id);
            if (node.parent !== null) expect(box?.y).toBeGreaterThan(layout.byId.get(node.parent)?.y ?? 0);
            const xs = node.children.map((c) => layout.byId.get(c)?.x ?? 0);
            expect(xs).toEqual([...xs].sort((a, b) => a - b));
        }
        for (const a of layout.boxes) {
            for (const b of layout.boxes) {
                if (a === b || a.y !== b.y) continue;
                expect(a.x + a.width <= b.x || b.x + b.width <= a.x).toBe(true);
            }
        }
        expect(layout.bounds?.height).toBeGreaterThanOrEqual(BOX_HEIGHT);
    });

    it("draws an arrow from each child up to its parent, dashed for subplans", () => {
        const plan = fixturePlan("pg-subplans");
        const layout = layoutGraph(plan);
        expect(layout.edges).toHaveLength(plan.nodes.length - 1);
        const init = layout.edges.find((e) => plan.nodes[e.from]?.relationship === "InitPlan");
        expect(init?.dashed).toBe(true);
        expect(init?.label).toMatch(/^InitPlan/);
        const edge = layout.edges[0];
        const child = layout.byId.get(edge?.from ?? 0);
        expect(edge?.points[0]).toEqual({ x: (child?.x ?? 0) + (child?.width ?? 0) / 2, y: child?.y });
    });

    it("links CTE Scans to their CTE", () => {
        const plan = fixturePlan("pg-cte");
        const layout = layoutGraph(plan);
        expect(layout.links).toHaveLength(2);
        for (const link of layout.links) expect(plan.nodes[link.to]?.subplanName).toBe("CTE big");
    });

    it("hides subtrees and counts what's hidden", () => {
        const plan = fixturePlan("pg-parallel");
        const gather = plan.nodes.find((n) => n.type === "Gather Merge") as PlanNode;
        const hidden = new Set([gather.id]);
        const layout = layoutGraph(plan, hidden);
        expect(layout.boxes).toHaveLength(gather.id + 1);
        expect(layout.byId.get(gather.id)?.hidden).toBe(plan.nodes.length - gather.id - 1);
        expect(visibleNodes(plan, hidden)).toEqual(plan.nodes.slice(0, gather.id + 1).map((n) => n.id));
        expect(graphMove(plan, hidden, gather.id, "ArrowDown")).toBe(gather.id);
    });

    it("sizes arrows from 1 to 8 px on a log scale", () => {
        expect(arrowWidth(0, 1000)).toBe(1);
        expect(arrowWidth(1000, 1000)).toBe(MAX_ARROW);
        expect(arrowWidth(31, 1000)).toBeCloseTo(4.5, 0);
        expect(arrowWidth(null, 1000)).toBe(1);
        expect(arrowWidth(5, 0)).toBe(1);
    });

    it("moves by keyboard: parent, first child, siblings", () => {
        const plan = fixturePlan("pg-cte");
        const root = plan.nodes[0] as PlanNode;
        const [first, second] = root.children as [number, number];
        const none = new Set<number>();
        expect(graphMove(plan, none, 0, "ArrowDown")).toBe(first);
        expect(graphMove(plan, none, first, "ArrowUp")).toBe(0);
        expect(graphMove(plan, none, first, "ArrowRight")).toBe(second);
        expect(graphMove(plan, none, second, "ArrowLeft")).toBe(first);
        expect(graphMove(plan, none, first, "ArrowLeft")).toBe(first);
        expect(graphMove(plan, none, 0, "ArrowUp")).toBe(0);
    });

    it("writes box text and labels for each kind of plan", () => {
        const analyzed = handPlan(
            {
                "Node Type": "Seq Scan",
                "Relation Name": "t",
                Alias: "t",
                "Actual Total Time": 312,
                "Actual Loops": 1,
                "Actual Rows": 1204,
                "Plan Rows": 100,
            },
            { "Execution Time": 760 },
        );
        const node = analyzed.nodes[0] as PlanNode;
        expect(boxText(analyzed, node, "duration").lines).toEqual(["312 ms · 41%", "1,204 rows · ×12 under"]);
        expect(nodeAriaLabel(analyzed, node)).toBe(
            "Seq Scan on t, 312 ms, 41% of total, 1,204 rows, 12 times more than planned",
        );

        const estimates = fixturePlan("pg-estimates");
        expect(boxText(estimates, estimates.nodes[0] as PlanNode, "cost").lines[1]).toMatch(/planned$/);
        const sqlite = fixturePlan("sqlite-join");
        const scan = sqlite.nodes.find((n) => n.fullScan) as PlanNode;
        expect(boxText(sqlite, scan, "duration").lines).toEqual(["Full scan"]);
        expect(nodeAriaLabel(sqlite, scan)).toBe("SCAN t, full scan");
        const never = fixturePlan("pg-never-executed");
        expect(boxText(never, never.nodes.find((n) => n.neverExecuted) as PlanNode, "duration").lines).toEqual([
            "Never executed",
        ]);
    });
});

describe("Explain tabs", () => {
    const id = "0b5c3c2e-7f9a-4d7e-9a43-2f6f6f7b1c0d";

    it("are keyed by run id", () => {
        expect(explainKey(id)).toBe(`/explain/${id}`);
        expect(isExplainKey(explainKey(id))).toBe(true);
        expect(parseExplainKey(explainKey(id))).toBe(id);
        expect(parseExplainKey("/explain/not-a-uuid")).toBeNull();
        expect(parseExplainKey("/history/3")).toBeNull();
        expect(parseExplainKey("explain/x.sql")).toBeNull();
    });

    it("are titled after their source", () => {
        expect(explainTitle({ kind: "script", path: "reports/daily.sql", line: 12 })).toBe("Explain · daily.sql:12");
        expect(explainTitle({ kind: "script", path: SCRATCHPAD, line: 3 })).toBe("Explain · Scratchpad:3");
        expect(explainTitle({ kind: "history", entry: 412 })).toBe("Explain · entry 412");
    });

    it("export under the source and day", () => {
        const run = {
            origin: { kind: "script" as const, path: "reports/daily.sql", line: 12 },
            started_at: "2026-11-29T14:03:05.123Z",
        };
        expect(explainFileName(run, "json")).toBe("explain-daily.sql-12-2026-11-29.json");
        expect(explainFileName(run, "png", true)).toBe("explain-daily.sql-12-2026-11-29-compare.png");
    });

    it("explain why and ask before running writes", () => {
        expect(estimatesReason("DELETE", "write", "ro")).toBe(
            "Showing estimates: explain analyze would run this DELETE (a write statement), which RO doesn't allow.",
        );
        expect(confirmText("DELETE", "billing", "rw")).toMatch(/^Run this DELETE on billing \(RW\) and roll it back\?/);
        expect(firstLine("  SELECT 1\nFROM t")).toBe("SELECT 1");
    });
});
