import { type Point, type Rect, union } from "@/lib/diagrams/geometry";
import { type Change, changeText, nodeChange } from "@/lib/explain/compare";
import {
    cteSource,
    descendants,
    formatBlocks,
    formatCost,
    formatMisestimate,
    formatMs,
    formatPercent,
    formatRows,
    type Metric,
    type Plan,
    type PlanNode,
} from "@/lib/explain/plan";
import { compactCount, formatCount } from "@/lib/util/numbers";

/**
 * The Graph view's layout: one box per node, root at the top, children in plan order from left to
 * right, and arrows from each child up to its parent. A plan is a tree, so a tidy tree layout does
 * it: each subtree gets a slot as wide as its children, and its node sits centered over the slot.
 */

export const BOX_WIDTH = 248;
export const BOX_HEIGHT = 98;
export const GAP_X = 28;
export const GAP_Y = 64;
/** Widest arrow, for the plan's largest row count. */
export const MAX_ARROW = 8;

export interface GraphBox extends Rect {
    id: number;
    /** Nodes hidden under this one (its subtree, when hidden). */
    hidden: number;
}

export interface GraphEdge {
    /** The child; data flows from it up to `to`. */
    from: number;
    to: number;
    points: Point[];
    width: number;
    /** Rows passed up, as text: `1.2k rows`. */
    rowsText: string;
    /** InitPlan and SubPlan children hang off a dashed arrow labeled with the subplan's name. */
    dashed: boolean;
    label: string | null;
}

export interface GraphLink {
    /** A CTE Scan, and the CTE subplan it reads. */
    from: number;
    to: number;
    points: Point[];
}

export interface GraphLayout {
    boxes: GraphBox[];
    edges: GraphEdge[];
    links: GraphLink[];
    bounds: Rect | null;
    /** Box by node id, for visible nodes. */
    byId: Map<number, GraphBox>;
}

/** Node ids not inside a hidden subtree, in pre-order. */
export function visibleNodes(plan: Plan, hidden: ReadonlySet<number>): number[] {
    const out: number[] = [];
    const visit = (id: number) => {
        out.push(id);
        if (hidden.has(id)) return;
        for (const child of plan.nodes[id]?.children ?? []) visit(child);
    };
    if (plan.nodes.length) visit(0);
    return out;
}

/** Rows passed up from a node: actual rows over all loops, or planned rows for estimates. */
export function passedRows(plan: Plan, node: PlanNode): number | null {
    return plan.analyzed ? node.rows : node.planRows;
}

/** An arrow's width: 1 to 8 px on a log scale of its rows against the plan's most. */
export function arrowWidth(rows: number | null, maxRows: number): number {
    if (rows === null || maxRows <= 0) return 1;
    const share = Math.log10(Math.max(rows, 0) + 1) / Math.log10(maxRows + 1);
    return Math.round((1 + (MAX_ARROW - 1) * Math.min(1, share)) * 10) / 10;
}

export function layoutGraph(plan: Plan, hidden: ReadonlySet<number> = new Set()): GraphLayout {
    const visible = new Set(visibleNodes(plan, hidden));
    const kids = (id: number) => (hidden.has(id) ? [] : (plan.nodes[id]?.children ?? []));

    const widths = new Map<number, number>();
    const measure = (id: number): number => {
        const children = kids(id);
        const inner = children.reduce((sum, c) => sum + measure(c), 0) + GAP_X * Math.max(0, children.length - 1);
        const width = Math.max(BOX_WIDTH, inner);
        widths.set(id, width);
        return width;
    };

    const boxes: GraphBox[] = [];
    const byId = new Map<number, GraphBox>();
    const place = (id: number, left: number, depth: number) => {
        const slot = widths.get(id) ?? BOX_WIDTH;
        const box: GraphBox = {
            id,
            x: left + (slot - BOX_WIDTH) / 2,
            y: depth * (BOX_HEIGHT + GAP_Y),
            width: BOX_WIDTH,
            height: BOX_HEIGHT,
            hidden: hidden.has(id) ? descendants(plan, id).length : 0,
        };
        boxes.push(box);
        byId.set(id, box);
        const children = kids(id);
        const inner =
            children.reduce((sum, c) => sum + (widths.get(c) ?? 0), 0) + GAP_X * Math.max(0, children.length - 1);
        let x = left + (slot - inner) / 2;
        for (const child of children) {
            place(child, x, depth + 1);
            x += (widths.get(child) ?? 0) + GAP_X;
        }
    };
    if (plan.nodes.length) {
        measure(0);
        place(0, 0, 0);
    }

    const maxRows = Math.max(0, ...plan.nodes.map((n) => passedRows(plan, n) ?? 0));
    const edges: GraphEdge[] = [];
    for (const box of boxes) {
        const node = plan.nodes[box.id] as PlanNode;
        if (node.parent === null) continue;
        const parent = byId.get(node.parent);
        if (!parent) continue;
        const from = { x: box.x + box.width / 2, y: box.y };
        const to = { x: parent.x + parent.width / 2, y: parent.y + parent.height };
        const mid = to.y + (from.y - to.y) / 2;
        const rows = passedRows(plan, node);
        const subplan = node.relationship === "InitPlan" || node.relationship === "SubPlan";
        edges.push({
            from: box.id,
            to: parent.id,
            points: from.x === to.x ? [from, to] : [from, { x: from.x, y: mid }, { x: to.x, y: mid }, to],
            width: arrowWidth(rows, maxRows),
            rowsText: rows === null ? "" : `${compactCount(rows)} ${Math.round(rows) === 1 ? "row" : "rows"}`,
            dashed: subplan,
            label: subplan ? node.subplanName : null,
        });
    }

    const links: GraphLink[] = [];
    for (const node of plan.nodes) {
        if (!visible.has(node.id)) continue;
        const source = cteSource(plan, node);
        const a = byId.get(node.id);
        const b = source ? byId.get(source.id) : undefined;
        if (!a || !b) continue;
        // From the scan's right side, curving to the CTE's left side.
        const from = { x: a.x + a.width, y: a.y + a.height / 2 };
        const to = { x: b.x, y: b.y + b.height / 2 };
        links.push({ from: node.id, to: b.id, points: [from, to] });
    }

    return { boxes, edges, links, bounds: union(boxes), byId };
}

// ---- Box text ----

export interface BoxText {
    title: string;
    lines: string[];
}

function metricLine(node: PlanNode, metric: Metric): string | null {
    if (metric === "cost") return node.exclusiveCost === null ? null : `cost ${formatCost(node.exclusiveCost)}`;
    if (metric === "buffers") return node.exclusiveBuffers === null ? null : formatBlocks(node.exclusiveBuffers);
    return null;
}

/** What a box shows under its label. */
export function boxText(plan: Plan, node: PlanNode, metric: Metric): BoxText {
    if (plan.engine === "sqlite") {
        const lines = [node.fullScan ? "Full scan" : "", node.note && !node.fullScan ? "Temporary B-tree" : ""];
        return { title: node.label, lines: lines.filter(Boolean) };
    }
    if (!plan.analyzed) {
        return {
            title: node.label,
            lines: [`cost ${formatCost(node.exclusiveCost)}`, `${formatRows(node.planRows)} planned`],
        };
    }
    if (node.neverExecuted) return { title: node.label, lines: ["Never executed"] };

    const lines = [
        [formatMs(node.exclusiveMs), formatPercent(node.percent)].filter(Boolean).join(" · "),
        [formatRows(node.rows), formatMisestimate(node.misestimate)].filter(Boolean).join(" · "),
    ];
    const third = [
        node.loops !== null && node.loops > 1 ? `${formatCount(node.loops)} loops` : "",
        metricLine(node, metric) ?? "",
    ]
        .filter(Boolean)
        .join(" · ");
    if (third) lines.push(third);
    return { title: node.label, lines };
}

/** A box in the Compare overlay: both runs' values with the change. */
export function overlayText(before: Plan, b: PlanNode, after: Plan, a: PlanNode, metric: Metric): BoxText {
    const lines = [
        changeText("duration", nodeChange(before, b, after, a, "duration")),
        changeText("rows", nodeChange(before, b, after, a, "rows")),
    ];
    if (metric === "cost" || metric === "buffers")
        lines.push(changeText(metric, nodeChange(before, b, after, a, metric)));
    return { title: a.label, lines };
}

// ---- Keyboard ----

export type GraphKey = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";

/** The node an arrow key moves to: Up the parent, Down the first child, Left and Right the siblings. */
export function graphMove(plan: Plan, hidden: ReadonlySet<number>, id: number, key: GraphKey): number {
    const node = plan.nodes[id];
    if (!node) return id;
    switch (key) {
        case "ArrowUp":
            return node.parent ?? id;
        case "ArrowDown":
            return hidden.has(id) ? id : (node.children[0] ?? id);
        case "ArrowLeft":
        case "ArrowRight": {
            const siblings = node.parent === null ? [id] : (plan.nodes[node.parent]?.children ?? [id]);
            const at = siblings.indexOf(id);
            const next = siblings[at + (key === "ArrowLeft" ? -1 : 1)];
            return next ?? id;
        }
    }
}

// ---- ARIA ----

/** "Hash Join, 312 ms, 41% of total, 1,204 rows, 12 times more than planned". */
export function nodeAriaLabel(plan: Plan, node: PlanNode): string {
    const parts = [node.label];
    if (plan.engine === "sqlite") {
        if (node.fullScan) parts.push("full scan");
    } else if (!plan.analyzed) {
        parts.push(`cost ${formatCost(node.exclusiveCost)}`, `${formatRows(node.planRows)} planned`);
    } else if (node.neverExecuted) {
        parts.push("never executed");
    } else {
        if (node.exclusiveMs !== null) parts.push(formatMs(node.exclusiveMs));
        if (node.percent !== null) parts.push(`${formatPercent(node.percent)} of total`);
        if (node.rows !== null) parts.push(formatRows(node.rows));
        const m = node.misestimate;
        if (m) {
            const times = m.factor >= 10 ? Math.round(m.factor) : Math.round(m.factor * 10) / 10;
            parts.push(`${times} times ${m.direction === "under" ? "more" : "fewer"} than planned`);
        }
        if (node.loops !== null && node.loops > 1) parts.push(`${formatCount(node.loops)} loops`);
    }
    return parts.join(", ");
}

/** The ARIA label of a box in the Compare overlay. */
export function overlayAriaLabel(before: Plan, b: PlanNode, after: Plan, a: PlanNode): string {
    const say = (metric: Metric, c: Change) => `${metric === "duration" ? "time" : "rows"} ${changeText(metric, c)}`;
    return [
        a.label,
        say("duration", nodeChange(before, b, after, a, "duration")),
        say("rows", nodeChange(before, b, after, a, "rows")),
    ].join(", ");
}
