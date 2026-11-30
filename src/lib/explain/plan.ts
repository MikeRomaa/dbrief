import { z } from "zod";

import type { Engine } from "@/lib/ipc/bindings";
import { compactCount, formatCount } from "@/lib/util/numbers";

/**
 * The plan model: a saved run's plan (PostgreSQL's EXPLAIN JSON, or SQLite's EXPLAIN QUERY PLAN rows)
 * as a flat list of nodes in pre-order, with the metrics the views show. A node's id is its index in
 * that list, so ids are stable for a plan and comparable between plans of the same shape.
 */

export type Metric = "duration" | "rows" | "cost" | "buffers";

export const METRICS: readonly Metric[] = ["duration", "rows", "cost", "buffers"];

export const METRIC_LABELS: Record<Metric, string> = {
    duration: "Duration",
    rows: "Rows",
    cost: "Cost",
    buffers: "Buffers",
};

export interface Buffers {
    hit: number;
    read: number;
    dirtied: number;
    written: number;
}

export interface Misestimate {
    /** How many times more (or fewer) rows came than planned; at least 1. */
    factor: number;
    /** "under": more rows than planned (the planner underestimated). */
    direction: "under" | "over";
    /** ×10 or more. */
    emphasized: boolean;
}

export interface PlanNode {
    id: number;
    parent: number | null;
    children: number[];
    depth: number;
    /** PostgreSQL's `Node Type`, or "Step" for SQLite. */
    type: string;
    /** As in PostgreSQL's text format: `Index Scan using orders_pkey on orders o`. */
    label: string;
    /** `Parent Relationship`: Outer, Inner, InitPlan, SubPlan, Member… */
    relationship: string | null;
    /** `InitPlan 1`, `SubPlan 2`, `CTE big`. */
    subplanName: string | null;
    /** For CTE Scans: the CTE they read. */
    cteName: string | null;
    /** The node's own JSON fields (without `Plans`), or `{ detail }` for SQLite. */
    raw: Record<string, unknown>;

    planRows: number | null;
    startupCost: number | null;
    totalCost: number | null;
    loops: number | null;
    /** Actual rows per loop. */
    actualRows: number | null;
    /** Actual rows over all loops. */
    rows: number | null;
    neverExecuted: boolean;
    /** Under a Gather or Gather Merge. */
    parallel: boolean;

    inclusiveMs: number | null;
    exclusiveMs: number | null;
    /** Exclusive time as a share of execution time, 0 to 1. */
    percent: number | null;
    exclusiveCost: number | null;
    buffers: Buffers | null;
    /** Shared hit + read, minus the children's. */
    exclusiveBuffers: number | null;
    misestimate: Misestimate | null;

    /** SQLite: a step that reads a whole table. */
    fullScan: boolean;
    /** SQLite: a note on the step, e.g. for temporary B-trees. */
    note: string | null;
}

export interface Trigger {
    name: string;
    relation: string | null;
    timeMs: number | null;
    calls: number | null;
}

export interface Jit {
    functions: number | null;
    totalMs: number | null;
    raw: Record<string, unknown>;
}

export interface Plan {
    engine: Engine;
    analyzed: boolean;
    verbose: boolean;
    nodes: PlanNode[];
    planningMs: number | null;
    executionMs: number | null;
    /** Rows the statement returned (the root's actual rows), when analyzed. */
    rows: number | null;
    /** Shared buffers over the whole plan (the root's, which include its children's). */
    buffers: Buffers | null;
    triggers: Trigger[];
    jit: Jit | null;
    settings: Record<string, string> | null;
    /** The plan's own top-level fields, for the inspector's "Other fields". */
    raw: Record<string, unknown>;
}

// ---- Parsing ----

type Json = Record<string, unknown>;

const record = z.record(z.string(), z.unknown());

const postgresPlan = z
    .array(
        z.looseObject({
            Plan: record,
            "Planning Time": z.number().optional(),
            "Execution Time": z.number().optional(),
            Triggers: z.array(record).optional(),
            JIT: record.optional(),
            Settings: z.record(z.string(), z.unknown()).optional(),
        }),
    )
    .min(1);

const sqlitePlan = z.array(z.object({ id: z.number(), parent: z.number(), detail: z.string() }));

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function buffersOf(node: Json): Buffers | null {
    const hit = num(node["Shared Hit Blocks"]);
    const read = num(node["Shared Read Blocks"]);
    if (hit === null && read === null) return null;
    return {
        hit: hit ?? 0,
        read: read ?? 0,
        dirtied: num(node["Shared Dirtied Blocks"]) ?? 0,
        written: num(node["Shared Written Blocks"]) ?? 0,
    };
}

/** How many times more or fewer rows came than planned, from ×2; per loop, with 0 counted as 1. */
export function misestimate(planned: number | null, actual: number | null): Misestimate | null {
    if (planned === null || actual === null) return null;
    const p = Math.max(planned, 1);
    const a = Math.max(actual, 1);
    const factor = Math.max(p, a) / Math.min(p, a);
    if (factor < 2) return null;
    return { factor, direction: a > p ? "under" : "over", emphasized: factor >= 10 };
}

// ---- Labels ----

const AGGREGATE_NAMES: Record<string, string> = {
    Plain: "Aggregate",
    Sorted: "GroupAggregate",
    Hashed: "HashAggregate",
    Mixed: "MixedAggregate",
};

const JOIN_TYPES = new Set(["Nested Loop", "Hash Join", "Merge Join"]);

/** The relation a scan reads, as PostgreSQL's text format names it, with its alias. */
function scanTarget(node: Json, verbose: boolean): string | null {
    const alias = str(node.Alias);
    const withAlias = (name: string) => (alias && alias !== name ? `${name} ${alias}` : name);
    const relation = str(node["Relation Name"]);
    if (relation) {
        const schema = str(node.Schema);
        return withAlias(verbose && schema ? `${schema}.${relation}` : relation);
    }
    const cte = str(node["CTE Name"]);
    if (cte) return withAlias(cte);
    const fn = str(node["Function Name"]);
    if (fn) {
        const schema = str(node.Schema);
        return withAlias(verbose && schema ? `${schema}.${fn}` : fn);
    }
    const table = str(node["Table Function Name"]);
    if (table) return withAlias(table);
    if (
        alias &&
        ["Subquery Scan", "Values Scan", "Named Tuplestore Scan", "Result"].includes(String(node["Node Type"]))
    )
        return alias;
    return null;
}

/** A node's label in PostgreSQL's text format: `Parallel Index Scan Backward using orders_pkey on orders o`. */
export function postgresLabel(node: Json, verbose = false): string {
    const type = String(node["Node Type"] ?? "Node");
    let name = type;

    if (type === "Aggregate") {
        name = AGGREGATE_NAMES[String(node.Strategy)] ?? "Aggregate";
        const partial = str(node["Partial Mode"]);
        if (partial && partial !== "Simple") name = `${partial} ${name}`;
    } else if (type === "SetOp") {
        name = node.Strategy === "Hashed" ? "HashSetOp" : "SetOp";
        const command = str(node.Command);
        if (command) name = `${name} ${command}`;
    } else if (type === "ModifyTable") {
        name = str(node.Operation) ?? "ModifyTable";
    } else if (JOIN_TYPES.has(type)) {
        const join = str(node["Join Type"]);
        if (join && join !== "Inner") {
            name = type === "Nested Loop" ? `Nested Loop ${join} Join` : `${type.replace(" Join", "")} ${join} Join`;
        }
    }

    if (node["Parallel Aware"] === true) name = `Parallel ${name}`;
    if (node["Async Capable"] === true) name = `Async ${name}`;

    const index = str(node["Index Name"]);
    if (index && type !== "Bitmap Index Scan") {
        if (node["Scan Direction"] === "Backward") name = `${name} Backward`;
        name = `${name} using ${index}`;
    }

    const target = type === "Bitmap Index Scan" ? index : scanTarget(node, verbose);
    return target ? `${name} on ${target}` : name;
}

// ---- PostgreSQL ----

interface Walked {
    json: Json;
    parent: number | null;
    depth: number;
    processes: number;
}

function parsePostgres(text: string, analyzed: boolean, verbose: boolean): Plan {
    const top = postgresPlan.parse(JSON.parse(text))[0] as z.infer<typeof postgresPlan>[number];

    const walked: Walked[] = [];
    const visit = (json: Json, parent: number | null, depth: number, processes: number) => {
        const id = walked.length;
        walked.push({ json, parent, depth, processes });
        const type = json["Node Type"];
        const childProcesses =
            type === "Gather" || type === "Gather Merge"
                ? (num(json["Workers Launched"]) ?? num(json["Workers Planned"]) ?? 0) + 1
                : processes;
        const children = Array.isArray(json.Plans) ? json.Plans : [];
        for (const child of children) {
            if (child && typeof child === "object") visit(child as Json, id, depth + 1, childProcesses);
        }
    };
    visit(top.Plan, null, 0, 1);

    const nodes: PlanNode[] = walked.map((w, id) => {
        const { Plans: _children, ...raw } = w.json;
        const loops = num(w.json["Actual Loops"]);
        const actualRows = num(w.json["Actual Rows"]);
        const total = num(w.json["Actual Total Time"]);
        const neverExecuted = analyzed && loops === 0;
        // Under a Gather, loops count every process: divide by them so the time is wall time.
        const inclusiveMs =
            analyzed && total !== null && loops !== null
                ? loops === 0
                    ? 0
                    : total * Math.max(1, loops / w.processes)
                : null;
        const planRows = num(w.json["Plan Rows"]);
        return {
            id,
            parent: w.parent,
            children: [],
            depth: w.depth,
            type: String(w.json["Node Type"] ?? "Node"),
            label: postgresLabel(w.json, verbose),
            relationship: str(w.json["Parent Relationship"]),
            subplanName: str(w.json["Subplan Name"]),
            cteName: w.json["Node Type"] === "CTE Scan" ? str(w.json["CTE Name"]) : null,
            raw,
            planRows,
            startupCost: num(w.json["Startup Cost"]),
            totalCost: num(w.json["Total Cost"]),
            loops,
            actualRows,
            rows: actualRows !== null && loops !== null ? actualRows * loops : null,
            neverExecuted,
            parallel: w.processes > 1,
            inclusiveMs,
            exclusiveMs: null,
            percent: null,
            exclusiveCost: null,
            buffers: buffersOf(w.json),
            exclusiveBuffers: null,
            misestimate: analyzed && !neverExecuted ? misestimate(planRows, actualRows) : null,
            fullScan: false,
            note: null,
        };
    });
    for (const node of nodes) {
        if (node.parent !== null) nodes[node.parent]?.children.push(node.id);
    }

    const executionMs = top["Execution Time"] ?? null;
    for (const node of nodes) {
        const kids = node.children.map((c) => nodes[c] as PlanNode);
        if (node.inclusiveMs !== null) {
            const childMs = kids.reduce((sum, k) => sum + (k.inclusiveMs ?? 0), 0);
            node.exclusiveMs = Math.max(0, node.inclusiveMs - childMs);
            node.percent = executionMs ? node.exclusiveMs / executionMs : null;
        }
        if (node.totalCost !== null) {
            const childCost = kids.reduce((sum, k) => sum + (k.totalCost ?? 0), 0);
            node.exclusiveCost = Math.max(0, node.totalCost - childCost);
        }
        if (node.buffers) {
            const own = node.buffers.hit + node.buffers.read;
            const childBuffers = kids.reduce((sum, k) => sum + (k.buffers ? k.buffers.hit + k.buffers.read : 0), 0);
            node.exclusiveBuffers = Math.max(0, own - childBuffers);
        }
    }

    const root = nodes[0];
    const { Plan: _plan, ...rawTop } = top;
    const jit = top.JIT
        ? {
              functions: num(top.JIT.Functions),
              totalMs: num((top.JIT.Timing as Json | undefined)?.Total),
              raw: top.JIT,
          }
        : null;
    return {
        engine: "postgres",
        analyzed,
        verbose,
        nodes,
        planningMs: top["Planning Time"] ?? null,
        executionMs,
        rows: analyzed ? (root?.rows ?? null) : null,
        buffers: root?.buffers ?? null,
        triggers: (top.Triggers ?? []).map((t) => ({
            name: str(t["Trigger Name"]) ?? "trigger",
            relation: str(t.Relation),
            timeMs: num(t.Time),
            calls: num(t.Calls),
        })),
        jit,
        settings: top.Settings
            ? Object.fromEntries(Object.entries(top.Settings).map(([k, v]) => [k, String(v)]))
            : null,
        raw: rawTop,
    };
}

// ---- SQLite ----

/** A step that reads a whole table: `SCAN orders`, but not a covering index, a constant row, or a subquery's result. */
export function isFullScan(detail: string): boolean {
    if (!/^SCAN /.test(detail)) return false;
    return !/COVERING INDEX|CONSTANT ROW|^SCAN \(|^SCAN CTE |^SCAN SUBQUERY/i.test(detail);
}

function sqliteNote(detail: string): string | null {
    if (/TEMP B-TREE/.test(detail)) return "Builds a temporary B-tree; an index in this order could avoid it.";
    if (isFullScan(detail)) return "Reads every row of the table.";
    return null;
}

function parseSqlite(text: string): Plan {
    const rows = sqlitePlan.parse(JSON.parse(text));
    const nodes: PlanNode[] = [];
    const base = (
        id: number,
        parent: number | null,
        depth: number,
        label: string,
        detail: string | null,
    ): PlanNode => ({
        id,
        parent,
        children: [],
        depth,
        type: detail === null ? "Query Plan" : "Step",
        label,
        relationship: null,
        subplanName: null,
        cteName: null,
        raw: detail === null ? {} : { detail },
        planRows: null,
        startupCost: null,
        totalCost: null,
        loops: null,
        actualRows: null,
        rows: null,
        neverExecuted: false,
        parallel: false,
        inclusiveMs: null,
        exclusiveMs: null,
        percent: null,
        exclusiveCost: null,
        buffers: null,
        exclusiveBuffers: null,
        misestimate: null,
        fullScan: detail !== null && isFullScan(detail),
        note: detail === null ? null : sqliteNote(detail),
    });

    // A synthetic root holds the top-level steps, so the plan is always one tree.
    nodes.push(base(0, null, 0, "QUERY PLAN", null));
    const byStep = new Map<number, number>();
    const childrenOf = new Map<number, typeof rows>();
    for (const row of rows) {
        const list = childrenOf.get(row.parent) ?? [];
        list.push(row);
        childrenOf.set(row.parent, list);
    }
    const known = new Set(rows.map((r) => r.id));
    const visit = (step: number, parent: number, depth: number) => {
        for (const row of childrenOf.get(step) ?? []) {
            if (byStep.has(row.id)) continue;
            const id = nodes.length;
            byStep.set(row.id, id);
            nodes.push(base(id, parent, depth, row.detail, row.detail));
            (nodes[parent] as PlanNode).children.push(id);
            visit(row.id, id, depth + 1);
        }
    };
    visit(0, 0, 1);
    // Steps whose parent isn't listed hang off the root.
    for (const row of rows) {
        if (!byStep.has(row.id) && !known.has(row.parent)) {
            const id = nodes.length;
            byStep.set(row.id, id);
            nodes.push(base(id, 0, 1, row.detail, row.detail));
            (nodes[0] as PlanNode).children.push(id);
            visit(row.id, id, 2);
        }
    }

    return {
        engine: "sqlite",
        analyzed: false,
        verbose: false,
        nodes,
        planningMs: null,
        executionMs: null,
        rows: null,
        buffers: null,
        triggers: [],
        jit: null,
        settings: null,
        raw: {},
    };
}

/** Parses a saved run's plan. Throws when the plan isn't the shape its engine writes. */
export function parsePlan(text: string, engine: Engine, analyzed: boolean, verbose = false): Plan {
    return engine === "postgres" ? parsePostgres(text, analyzed, verbose) : parseSqlite(text);
}

// ---- Metrics ----

/** Which highlight metrics a plan can show: Duration and Buffers need Analyze; SQLite has none. */
export function availableMetrics(plan: Plan): Metric[] {
    if (plan.engine === "sqlite") return [];
    return plan.analyzed ? [...METRICS] : ["rows", "cost"];
}

/** The value a node's highlight bar shows for `metric`. */
export function metricValue(node: PlanNode, metric: Metric, analyzed: boolean): number | null {
    switch (metric) {
        case "duration":
            return node.exclusiveMs;
        case "rows":
            return analyzed ? node.rows : node.planRows;
        case "cost":
            return node.exclusiveCost;
        case "buffers":
            return node.exclusiveBuffers;
    }
}

/** Each node's metric as a share of the largest in the plan, 0 to 1. */
export function metricShares(plan: Plan, metric: Metric): number[] {
    const values = plan.nodes.map((n) => metricValue(n, metric, plan.analyzed) ?? 0);
    const max = Math.max(0, ...values);
    return values.map((v) => (max > 0 ? v / max : 0));
}

// ---- Formatting ----

/** `0.012 ms`, `4.2 ms`, `312 ms`, `1.4 s`. */
export function formatMs(ms: number | null): string {
    if (ms === null) return "";
    if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 1 : 2)} s`;
    if (ms >= 100) return `${Math.round(ms)} ms`;
    if (ms >= 1) return `${ms.toFixed(1)} ms`;
    return `${ms.toFixed(3)} ms`;
}

/** `41%`, `0.4%`, `<0.1%`. */
export function formatPercent(share: number | null): string {
    if (share === null) return "";
    const p = share * 100;
    if (p === 0) return "0%";
    if (p < 0.1) return "<0.1%";
    return p < 10 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`;
}

/** `1,204 rows`. */
export function formatRows(rows: number | null): string {
    if (rows === null) return "";
    const rounded = Math.round(rows);
    return `${formatCount(rounded)} ${rounded === 1 ? "row" : "rows"}`;
}

/** `×12 under`, or `""` below ×2. */
export function formatMisestimate(m: Misestimate | null): string {
    if (!m) return "";
    const factor =
        m.factor >= 100 ? compactCount(m.factor) : m.factor >= 10 ? Math.round(m.factor) : m.factor.toFixed(1);
    return `×${factor} ${m.direction}`;
}

/** `1,234.5`. */
export function formatCost(cost: number | null): string {
    if (cost === null) return "";
    return cost >= 100 ? formatCount(Math.round(cost)) : String(Math.round(cost * 100) / 100);
}

/** Buffers as `8.2k blocks`. */
export function formatBlocks(blocks: number | null): string {
    if (blocks === null) return "";
    return `${compactCount(blocks)} ${blocks === 1 ? "block" : "blocks"}`;
}

/** A metric's value as text, for bars and boxes. */
export function formatMetric(metric: Metric, value: number | null): string {
    switch (metric) {
        case "duration":
            return formatMs(value);
        case "rows":
            return formatRows(value);
        case "cost":
            return formatCost(value);
        case "buffers":
            return formatBlocks(value);
    }
}

/** Every descendant of `id`, not including it. */
export function descendants(plan: Plan, id: number): number[] {
    const out: number[] = [];
    const stack = [...(plan.nodes[id]?.children ?? [])];
    while (stack.length) {
        const next = stack.pop() as number;
        out.push(next);
        stack.push(...(plan.nodes[next]?.children ?? []));
    }
    return out;
}

/** The node a CTE Scan reads: the subplan named `CTE <name>`. */
export function cteSource(plan: Plan, node: PlanNode): PlanNode | null {
    if (!node.cteName) return null;
    return plan.nodes.find((n) => n.subplanName === `CTE ${node.cteName}`) ?? null;
}
