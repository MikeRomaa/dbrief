import { Graph, layout } from "@dagrejs/dagre";

import { GRID, type Point, snap, type TableKey } from "@/lib/diagrams/geometry";

export interface LayoutTable {
    key: TableKey;
    width: number;
    height: number;
    groupId: string | null;
}

type Relations = readonly { child: TableKey; parent: TableKey }[];

/** Space between packed clusters: room for group padding (24) and a group title (24) on each side. */
const CLUSTER_GAP = GRID * 4;

/** The shape packing aims for: wider than tall, like a screen. */
const ASPECT = 16 / 10;

/**
 * Places every table. Tables joined by foreign keys (or in the same group) form a cluster, laid out
 * with dagre: layered, parents above children, each group a compound node so its tables stay
 * together. Clusters, biggest first, and then single tables by name, are packed into rows, at the
 * row width that comes closest to a 16:10 shape, so tables without keys don't end up in one long
 * row. Positions are top-left corners on the grid, with the layout's top-left at `origin`.
 */
export function autoLayout(
    tables: readonly LayoutTable[],
    relations: Relations,
    origin: Point = { x: 0, y: 0 },
): Map<TableKey, Point> {
    const clusters = clustersOf(tables, relations).map((members) => layoutCluster(members, relations));
    clusters.sort(
        (a, b) =>
            Math.min(b.size, 2) - Math.min(a.size, 2) ||
            b.size - a.size ||
            (a.first < b.first ? -1 : a.first > b.first ? 1 : 0),
    );

    // Try every row width at which a row would break, and keep the packing closest to 16:10.
    const widest = Math.max(0, ...clusters.map((c) => c.width));
    let best = pack(clusters, widest);
    let total = 0;
    for (const c of clusters) {
        total += c.width + CLUSTER_GAP;
        if (total <= widest) continue;
        const candidate = pack(clusters, total);
        if (shapeError(candidate) < shapeError(best)) best = candidate;
    }

    const positions = new Map<TableKey, Point>();
    for (const [i, c] of clusters.entries()) {
        const at = best.offsets[i] as Point;
        for (const [key, p] of c.positions) {
            positions.set(key, { x: snap(origin.x + at.x + p.x), y: snap(origin.y + at.y + p.y) });
        }
    }
    return positions;
}

interface Packing {
    offsets: Point[];
    width: number;
    height: number;
}

/** How far a packing's shape is from 16:10, either way. */
function shapeError(p: Packing): number {
    return Math.abs(Math.log(p.width / Math.max(p.height, 1) / ASPECT));
}

/** Clusters in rows, left to right, starting a new row past `rowWidth`. */
function pack(clusters: readonly Cluster[], rowWidth: number): Packing {
    const offsets: Point[] = [];
    let x = 0;
    let y = 0;
    let rowHeight = 0;
    let width = 0;
    for (const c of clusters) {
        if (x > 0 && x + c.width > rowWidth) {
            x = 0;
            y += rowHeight + CLUSTER_GAP;
            rowHeight = 0;
        }
        offsets.push({ x, y });
        width = Math.max(width, x + c.width);
        x += Math.ceil((c.width + CLUSTER_GAP) / GRID) * GRID;
        rowHeight = Math.max(rowHeight, c.height);
    }
    return { offsets, width, height: y + rowHeight };
}

/** Tables joined by relations or by sharing a group, each list in input order. */
function clustersOf(tables: readonly LayoutTable[], relations: Relations): LayoutTable[][] {
    const parent = new Map<string, string>();
    const find = (k: string): string => {
        let root = k;
        while (parent.get(root) !== root) root = parent.get(root) as string;
        parent.set(k, root);
        return root;
    };
    const join = (a: string, b: string) => {
        if (!parent.has(a) || !parent.has(b)) return;
        parent.set(find(a), find(b));
    };
    for (const t of tables) parent.set(t.key, t.key);
    for (const t of tables) if (t.groupId) parent.set(`group:${t.groupId}`, `group:${t.groupId}`);
    for (const t of tables) if (t.groupId) join(t.key, `group:${t.groupId}`);
    for (const r of relations) join(r.child, r.parent);

    const clusters = new Map<string, LayoutTable[]>();
    for (const t of tables) {
        const root = find(t.key);
        clusters.set(root, [...(clusters.get(root) ?? []), t]);
    }
    return [...clusters.values()];
}

interface Cluster {
    positions: Map<TableKey, Point>;
    width: number;
    height: number;
    size: number;
    /** The smallest key, so single tables pack in name order. */
    first: TableKey;
}

/** One cluster laid out with dagre, its top-left at the origin. */
function layoutCluster(tables: readonly LayoutTable[], relations: Relations): Cluster {
    const first = tables.map((t) => t.key).sort()[0] as TableKey;
    const only = tables[0];
    if (tables.length === 1 && only) {
        return {
            positions: new Map([[only.key, { x: 0, y: 0 }]]),
            width: only.width,
            height: only.height,
            size: 1,
            first,
        };
    }

    const g = new Graph({ compound: true });
    g.setGraph({ rankdir: "TB", nodesep: GRID * 4, ranksep: GRID * 5, marginx: 0, marginy: 0 });
    g.setDefaultEdgeLabel(() => ({}));

    const keys = new Set(tables.map((t) => t.key));
    const groups = new Set(tables.map((t) => t.groupId).filter((id): id is string => id !== null));
    for (const group of groups) g.setNode(`group:${group}`, {});
    for (const t of tables) {
        g.setNode(t.key, { width: t.width, height: t.height });
        if (t.groupId) g.setParent(t.key, `group:${t.groupId}`);
    }
    for (const r of relations) {
        if (r.child === r.parent || !keys.has(r.child) || !keys.has(r.parent)) continue;
        if (g.hasEdge(r.parent, r.child) || g.hasEdge(r.child, r.parent)) continue;
        g.setEdge(r.parent, r.child);
    }

    layout(g);

    const placed = new Map<TableKey, Point>();
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    for (const t of tables) {
        const node = g.node(t.key) as { x?: number; y?: number } | undefined;
        const x = (node?.x ?? 0) - t.width / 2;
        const y = (node?.y ?? 0) - t.height / 2;
        placed.set(t.key, { x, y });
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
    }
    const positions = new Map<TableKey, Point>();
    let width = 0;
    let height = 0;
    for (const t of tables) {
        const p = placed.get(t.key) as Point;
        const at = { x: snap(p.x - minX), y: snap(p.y - minY) };
        positions.set(t.key, at);
        width = Math.max(width, at.x + t.width);
        height = Math.max(height, at.y + t.height);
    }
    return { positions, width, height, size: tables.length, first };
}
