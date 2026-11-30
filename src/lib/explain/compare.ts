import { formatMetric, type Metric, metricValue, type Plan, type PlanNode } from "@/lib/explain/plan";

/**
 * Comparing two plans. "Before" is the run picked in Compare and "after" is the tab's own run, so
 * changes read `before → after`.
 */

/** Same node types with the same parents, in pre-order: the plans line up node for node. */
export function sameShape(a: Plan, b: Plan): boolean {
    if (a.nodes.length !== b.nodes.length) return false;
    return a.nodes.every((n, i) => {
        const m = b.nodes[i] as PlanNode;
        return n.type === m.type && n.parent === m.parent;
    });
}

/** What identifies a node across plans of different shapes. */
function matchKey(node: PlanNode): string {
    const r = node.raw;
    return [node.type, r["Relation Name"], r["Index Name"], r.Alias, r.detail]
        .map((v) => String(v ?? ""))
        .join("\u0000");
}

export interface NodeMatch {
    /** Before node id → after node id. */
    forward: Map<number, number>;
    /** After node id → before node id. */
    back: Map<number, number>;
}

/**
 * Pairs nodes between two plans: identically when they have the same shape; otherwise each node
 * takes the first not-yet-matched node, in pre-order, with the same type, relation, index and alias.
 */
export function matchNodes(before: Plan, after: Plan): NodeMatch {
    const forward = new Map<number, number>();
    const back = new Map<number, number>();
    if (sameShape(before, after)) {
        for (const n of before.nodes) {
            forward.set(n.id, n.id);
            back.set(n.id, n.id);
        }
        return { forward, back };
    }
    const free = new Map<string, number[]>();
    for (const n of after.nodes) {
        const key = matchKey(n);
        const ids = free.get(key) ?? [];
        ids.push(n.id);
        free.set(key, ids);
    }
    for (const n of before.nodes) {
        const ids = free.get(matchKey(n));
        const id = ids?.shift();
        if (id === undefined) continue;
        forward.set(n.id, id);
        back.set(id, n.id);
    }
    return { forward, back };
}

export interface Change {
    before: number | null;
    after: number | null;
    /** after − before. */
    delta: number | null;
    /** after / before − 1, when before isn't 0. */
    ratio: number | null;
}

export function change(before: number | null, after: number | null): Change {
    const delta = before !== null && after !== null ? after - before : null;
    const ratio = before !== null && after !== null && before !== 0 ? after / before - 1 : null;
    return { before, after, delta, ratio };
}

/** The change in a node's metric between runs. */
export function nodeChange(before: Plan, b: PlanNode, after: Plan, a: PlanNode, metric: Metric): Change {
    return change(metricValue(b, metric, before.analyzed), metricValue(a, metric, after.analyzed));
}

/** `−62%`, `+140%`, `±0%`; `""` without a ratio. */
export function formatRatio(ratio: number | null): string {
    if (ratio === null) return "";
    const p = Math.round(ratio * 100);
    if (p === 0) return "±0%";
    return p > 0 ? `+${p}%` : `−${Math.abs(p)}%`;
}

/** `312 ms → 120 ms (−62%)`. */
export function changeText(metric: Metric, c: Change): string {
    const from = formatMetric(metric, c.before) || "–";
    const to = formatMetric(metric, c.after) || "–";
    const ratio = formatRatio(c.ratio);
    return ratio ? `${from} → ${to} (${ratio})` : `${from} → ${to}`;
}

export interface Tint {
    /** More of the metric is worse for every metric: time, rows, cost and buffers. */
    direction: "worse" | "better" | "same";
    /** 0 to 1; 1 at 8 times more or less. */
    strength: number;
    /** ▲ or ▼, or "" when about the same. */
    arrow: string;
}

/** Changes within 5% count as the same. */
const SAME = 0.05;

export function changeTint(c: Change): Tint {
    if (c.before === null || c.after === null) return { direction: "same", strength: 0, arrow: "" };
    const before = Math.max(c.before, 1e-9);
    const after = Math.max(c.after, 1e-9);
    const ratio = after / before;
    if (Math.abs(ratio - 1) < SAME) return { direction: "same", strength: 0, arrow: "" };
    const strength = Math.min(1, Math.abs(Math.log2(ratio)) / 3);
    return ratio > 1
        ? { direction: "worse", strength: Math.max(strength, 0.15), arrow: "▲" }
        : { direction: "better", strength: Math.max(strength, 0.15), arrow: "▼" };
}

export interface SummaryChange {
    label: string;
    metric: Metric;
    change: Change;
}

/** The summary strip's figures for both runs. */
export function summaryChanges(before: Plan, after: Plan): SummaryChange[] {
    const buffers = (p: Plan) => (p.buffers ? p.buffers.hit + p.buffers.read : null);
    const rootCost = (p: Plan) => p.nodes[0]?.totalCost ?? null;
    const rows: SummaryChange[] = [
        { label: "Planning", metric: "duration", change: change(before.planningMs, after.planningMs) },
        { label: "Execution", metric: "duration", change: change(before.executionMs, after.executionMs) },
        { label: "Rows", metric: "rows", change: change(before.rows, after.rows) },
        { label: "Shared buffers", metric: "buffers", change: change(buffers(before), buffers(after)) },
        { label: "Cost", metric: "cost", change: change(rootCost(before), rootCost(after)) },
    ];
    return rows.filter((r) => r.change.before !== null || r.change.after !== null);
}
