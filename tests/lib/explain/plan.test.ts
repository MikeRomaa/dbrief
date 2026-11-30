import { describe, expect, it } from "vitest";

import {
    availableMetrics,
    cteSource,
    descendants,
    formatMisestimate,
    formatMs,
    formatPercent,
    isFullScan,
    metricShares,
    metricValue,
    misestimate,
    type PlanNode,
    parsePlan,
    postgresLabel,
} from "@/lib/explain/plan";
import { fixturePlan, handPlan } from "./fixtures";

const byType = (nodes: PlanNode[], type: string) => nodes.filter((n) => n.type === type);

describe("PostgreSQL plans", () => {
    it("are flattened in pre-order with parents, children and depth", () => {
        const plan = fixturePlan("pg-parallel");
        expect(plan.nodes.map((n) => n.id)).toEqual(plan.nodes.map((_, i) => i));
        expect(plan.nodes[0]?.parent).toBeNull();
        for (const node of plan.nodes.slice(1)) {
            const parent = plan.nodes[node.parent as number] as PlanNode;
            expect(parent.children).toContain(node.id);
            expect(node.depth).toBe(parent.depth + 1);
            expect(node.id).toBeGreaterThan(parent.id);
        }
    });

    it("read the summary: planning and execution time, rows, buffers and settings", () => {
        const plan = fixturePlan("pg-aggregate");
        expect(plan.analyzed).toBe(true);
        expect(plan.planningMs).toBeGreaterThan(0);
        expect(plan.executionMs).toBeGreaterThan(0);
        expect(plan.rows).toBe(4);
        expect(plan.buffers?.hit).toBeGreaterThan(0);
        expect(plan.settings).not.toBeNull();
    });

    it("count a node's time over its loops, and subtract its children's for exclusive time", () => {
        const plan = handPlan(
            {
                "Node Type": "Nested Loop",
                "Actual Total Time": 10,
                "Actual Loops": 1,
                "Actual Rows": 100,
                "Plan Rows": 100,
                Plans: [
                    {
                        "Node Type": "Seq Scan",
                        "Actual Total Time": 2,
                        "Actual Loops": 1,
                        "Actual Rows": 100,
                        "Plan Rows": 100,
                    },
                    {
                        "Node Type": "Index Scan",
                        "Actual Total Time": 0.05,
                        "Actual Loops": 100,
                        "Actual Rows": 1,
                        "Plan Rows": 1,
                    },
                ],
            },
            { "Execution Time": 10 },
        );
        const [loop, seq, index] = plan.nodes as [PlanNode, PlanNode, PlanNode];
        expect(index.inclusiveMs).toBeCloseTo(5);
        expect(seq.exclusiveMs).toBeCloseTo(2);
        expect(loop.exclusiveMs).toBeCloseTo(3);
        expect(loop.percent).toBeCloseTo(0.3);
        expect(index.rows).toBe(100);
    });

    it("divide by the processes under a Gather, so parallel nodes show wall time", () => {
        const plan = fixturePlan("pg-parallel");
        const gather = plan.nodes.find((n) => n.type.startsWith("Gather")) as PlanNode;
        const workers = (gather.raw["Workers Launched"] as number) + 1;
        const scan = plan.nodes.find((n) => n.parallel && n.type === "Seq Scan" && n.raw["Relation Name"] === "orders");
        expect(scan).toBeDefined();
        const s = scan as PlanNode;
        expect(s.loops).toBe(workers);
        // Loops equal the processes, so the time is the per-loop time, not three times it.
        expect(s.inclusiveMs).toBeCloseTo(s.raw["Actual Total Time"] as number);
        expect(gather.parallel).toBe(false);
        // Nothing takes longer than the whole statement.
        for (const n of plan.nodes) expect(n.inclusiveMs ?? 0).toBeLessThanOrEqual((plan.executionMs ?? 0) + 0.01);
    });

    it("keep exclusive time at 0 or more, even where CTE time overlaps", () => {
        const plan = fixturePlan("pg-cte");
        for (const n of plan.nodes) expect(n.exclusiveMs ?? 0).toBeGreaterThanOrEqual(0);
        const scan = plan.nodes.find((n) => n.type === "CTE Scan") as PlanNode;
        expect(scan.cteName).toBe("big");
        expect(cteSource(plan, scan)?.subplanName).toBe("CTE big");
    });

    it("include InitPlan and SubPlan children, with their names", () => {
        const plan = fixturePlan("pg-subplans");
        const names = plan.nodes.map((n) => n.subplanName).filter(Boolean);
        expect(names.some((n) => n?.startsWith("InitPlan"))).toBe(true);
        expect(names.some((n) => n?.startsWith("SubPlan"))).toBe(true);
        const init = plan.nodes.find((n) => n.relationship === "InitPlan") as PlanNode;
        const root = plan.nodes[0] as PlanNode;
        expect(root.children).toContain(init.id);
    });

    it("mark nodes that never ran, without a misestimate", () => {
        const plan = fixturePlan("pg-never-executed");
        const never = plan.nodes.filter((n) => n.neverExecuted);
        expect(never.length).toBeGreaterThan(0);
        for (const n of never) {
            expect(n.misestimate).toBeNull();
            expect(n.inclusiveMs).toBe(0);
        }
    });

    it("read triggers and JIT", () => {
        const insert = fixturePlan("pg-insert-triggers");
        expect(insert.triggers.map((t) => t.name)).toContain("orders_audit");
        expect(insert.triggers.find((t) => t.name === "orders_audit")?.calls).toBe(2);
        const jit = fixturePlan("pg-jit");
        expect(jit.jit?.functions).toBeGreaterThan(0);
        expect(jit.jit?.totalMs).toBeGreaterThan(0);
    });

    it("of estimates only have costs and planned rows, but no times", () => {
        const plan = fixturePlan("pg-estimates");
        expect(plan.analyzed).toBe(false);
        expect(plan.executionMs).toBeNull();
        expect(plan.rows).toBeNull();
        for (const n of plan.nodes) {
            expect(n.inclusiveMs).toBeNull();
            expect(n.misestimate).toBeNull();
            expect(n.totalCost).not.toBeNull();
        }
        expect(availableMetrics(plan)).toEqual(["rows", "cost"]);
        expect(metricValue(plan.nodes[0] as PlanNode, "rows", false)).toBe(plan.nodes[0]?.planRows);
    });

    it("subtract children's cost and buffers, never below 0", () => {
        const plan = fixturePlan("pg-aggregate");
        for (const n of plan.nodes) {
            expect(n.exclusiveCost ?? 0).toBeGreaterThanOrEqual(0);
            expect(n.exclusiveBuffers ?? 0).toBeGreaterThanOrEqual(0);
        }
        const total = plan.nodes.reduce((sum, n) => sum + (n.exclusiveBuffers ?? 0), 0);
        const root = plan.nodes[0]?.buffers;
        expect(total).toBeGreaterThanOrEqual((root?.hit ?? 0) + (root?.read ?? 0) - 0.5);
    });

    it("throw on JSON that isn't a plan", () => {
        expect(() => parsePlan("{}", "postgres", true)).toThrow();
        expect(() => parsePlan("[]", "postgres", true)).toThrow();
        expect(() => parsePlan("nope", "postgres", true)).toThrow();
    });
});

describe("Node labels", () => {
    it("follow PostgreSQL's text format", () => {
        expect(postgresLabel({ "Node Type": "Seq Scan", "Relation Name": "orders", Alias: "o" })).toBe(
            "Seq Scan on orders o",
        );
        expect(postgresLabel({ "Node Type": "Seq Scan", "Relation Name": "orders", Alias: "orders" })).toBe(
            "Seq Scan on orders",
        );
        expect(
            postgresLabel({
                "Node Type": "Index Scan",
                "Index Name": "orders_pkey",
                "Relation Name": "orders",
                Alias: "o",
                "Scan Direction": "Backward",
            }),
        ).toBe("Index Scan Backward using orders_pkey on orders o");
        expect(postgresLabel({ "Node Type": "Bitmap Index Scan", "Index Name": "orders_status" })).toBe(
            "Bitmap Index Scan on orders_status",
        );
        expect(postgresLabel({ "Node Type": "Hash Join", "Join Type": "Inner" })).toBe("Hash Join");
        expect(postgresLabel({ "Node Type": "Hash Join", "Join Type": "Left" })).toBe("Hash Left Join");
        expect(postgresLabel({ "Node Type": "Nested Loop", "Join Type": "Anti" })).toBe("Nested Loop Anti Join");
        expect(postgresLabel({ "Node Type": "Merge Join", "Join Type": "Right Semi" })).toBe("Merge Right Semi Join");
        expect(postgresLabel({ "Node Type": "Aggregate", Strategy: "Hashed", "Partial Mode": "Partial" })).toBe(
            "Partial HashAggregate",
        );
        expect(postgresLabel({ "Node Type": "Aggregate", Strategy: "Plain", "Partial Mode": "Simple" })).toBe(
            "Aggregate",
        );
        expect(postgresLabel({ "Node Type": "SetOp", Strategy: "Hashed", Command: "Except" })).toBe("HashSetOp Except");
        expect(
            postgresLabel({
                "Node Type": "ModifyTable",
                Operation: "Insert",
                "Relation Name": "orders",
                Alias: "orders",
            }),
        ).toBe("Insert on orders");
        expect(
            postgresLabel({ "Node Type": "Seq Scan", "Parallel Aware": true, "Relation Name": "t", Alias: "t" }),
        ).toBe("Parallel Seq Scan on t");
        expect(postgresLabel({ "Node Type": "CTE Scan", "CTE Name": "big", Alias: "b1" })).toBe("CTE Scan on big b1");
        expect(postgresLabel({ "Node Type": "Values Scan", Alias: "*VALUES*" })).toBe("Values Scan on *VALUES*");
    });

    it("qualify relations with their schema under Verbose", () => {
        const plan = fixturePlan("pg-verbose");
        expect(plan.verbose).toBe(true);
        expect(plan.nodes.some((n) => / on app\.(orders|customers) /.test(`${n.label} `))).toBe(true);
        expect(Array.isArray(plan.nodes[0]?.raw.Output)).toBe(true);
        expect(postgresLabel({ "Node Type": "Seq Scan", "Relation Name": "t", Schema: "app", Alias: "t" }, false)).toBe(
            "Seq Scan on t",
        );
    });
});

describe("Misestimates", () => {
    it("compare rows per loop from ×2, with 0 counted as 1", () => {
        expect(misestimate(100, 150)).toBeNull();
        expect(misestimate(10, 120)).toEqual({ factor: 12, direction: "under", emphasized: true });
        expect(misestimate(1000, 250)).toEqual({ factor: 4, direction: "over", emphasized: false });
        expect(misestimate(5, 0)?.factor).toBe(5);
        expect(misestimate(0, 0)).toBeNull();
        expect(misestimate(null, 3)).toBeNull();
        expect(formatMisestimate(misestimate(10, 120))).toBe("×12 under");
        expect(formatMisestimate(misestimate(1000, 250))).toBe("×4.0 over");
        expect(formatMisestimate(misestimate(1, 5000))).toBe("×5k under");
    });
});

describe("Highlight metrics", () => {
    it("scale bars to the largest node", () => {
        const plan = fixturePlan("pg-nested-loop");
        for (const metric of availableMetrics(plan)) {
            const shares = metricShares(plan, metric);
            expect(Math.max(...shares)).toBeCloseTo(1);
            for (const s of shares) expect(s).toBeGreaterThanOrEqual(0);
        }
    });

    it("are all there when analyzed, and none for SQLite", () => {
        expect(availableMetrics(fixturePlan("pg-aggregate"))).toEqual(["duration", "rows", "cost", "buffers"]);
        expect(availableMetrics(fixturePlan("sqlite-join"))).toEqual([]);
    });
});

describe("Formatting", () => {
    it("shows times and shares at a readable precision", () => {
        expect(formatMs(0.0123)).toBe("0.012 ms");
        expect(formatMs(4.25)).toBe("4.3 ms");
        expect(formatMs(312.4)).toBe("312 ms");
        expect(formatMs(1400)).toBe("1.40 s");
        expect(formatMs(null)).toBe("");
        expect(formatPercent(0.41)).toBe("41%");
        expect(formatPercent(0.004)).toBe("0.4%");
        expect(formatPercent(0.0001)).toBe("<0.1%");
    });
});

describe("SQLite plans", () => {
    it("are built into a tree by parent, under one root", () => {
        const plan = fixturePlan("sqlite-subquery");
        expect(plan.nodes[0]?.label).toBe("QUERY PLAN");
        const list = plan.nodes.find((n) => n.label.startsWith("LIST SUBQUERY")) as PlanNode;
        const scan = plan.nodes.find((n) => n.label === "SCAN tags") as PlanNode;
        expect(scan.parent).toBe(list.id);
        expect(list.parent).toBe(0);
        expect(descendants(plan, 0)).toHaveLength(plan.nodes.length - 1);
    });

    it("mark full scans and temporary B-trees", () => {
        const plan = fixturePlan("sqlite-join");
        expect(
            byType(plan.nodes, "Step")
                .filter((n) => n.fullScan)
                .map((n) => n.label),
        ).toEqual(["SCAN t"]);
        expect(plan.nodes.find((n) => n.label.includes("TEMP B-TREE"))?.note).toMatch(/temporary B-tree/);
        expect(isFullScan("SCAN t USING COVERING INDEX t_a")).toBe(false);
        expect(isFullScan("SCAN CONSTANT ROW")).toBe(false);
        expect(isFullScan("SEARCH t USING INDEX t_a (a=?)")).toBe(false);
        expect(isFullScan("SCAN items")).toBe(true);
    });

    it("keep compound queries nested", () => {
        const plan = fixturePlan("sqlite-compound");
        const compound = plan.nodes.find((n) => n.label === "COMPOUND QUERY") as PlanNode;
        expect(compound.children).toHaveLength(2);
        expect(plan.nodes.filter((n) => n.depth === 3).map((n) => n.label)).toEqual(["SCAN items", "SCAN tags"]);
    });

    it("hang steps with an unknown parent off the root", () => {
        const plan = parsePlan(JSON.stringify([{ id: 3, parent: 99, detail: "SCAN t" }]), "sqlite", false);
        expect(plan.nodes[1]?.parent).toBe(0);
        expect(parsePlan("[]", "sqlite", false).nodes).toHaveLength(1);
    });
});
