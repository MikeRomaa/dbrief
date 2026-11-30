import { ChevronDown, ChevronRight, TriangleAlert } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef } from "react";

import { change, changeText, changeTint } from "@/lib/explain/compare";
import { nodeAriaLabel } from "@/lib/explain/graph";
import {
    formatCost,
    formatMetric,
    formatMisestimate,
    formatMs,
    formatPercent,
    formatRows,
    METRIC_LABELS,
    type Metric,
    metricShares,
    metricValue,
    type Plan,
    type PlanNode,
} from "@/lib/explain/plan";
import { formatCount } from "@/lib/util/numbers";

import styles from "@/components/explain/ExplainTab.module.css";

/**
 * The Plan view: a `treegrid` of the plan's nodes with the metrics in fixed columns, so they line
 * up down the tree. Up and Down move, Right opens a node or moves to its first child, Left closes it
 * or moves to its parent, as in the Explorer.
 */

export type TreeCompare =
    /** Same shape: one tree, each row with both runs' time and rows. */
    | { kind: "aligned"; before: Plan }
    /** Different shapes: this run's tree, with the nodes the other run lacks marked. */
    | { kind: "unmatched"; unmatched: ReadonlySet<number> };

interface ExplainTreeProps {
    label: string;
    plan: Plan;
    metric: Metric;
    selected: number | null;
    onSelect: (id: number) => void;
    collapsed: ReadonlySet<number>;
    onToggle: (id: number) => void;
    compare?: TreeCompare | null;
    idPrefix: string;
}

/** Visible rows: pre-order, skipping the children of closed nodes. */
function visibleRows(plan: Plan, collapsed: ReadonlySet<number>): PlanNode[] {
    const out: PlanNode[] = [];
    const visit = (id: number) => {
        const node = plan.nodes[id];
        if (!node) return;
        out.push(node);
        if (!collapsed.has(id)) for (const child of node.children) visit(child);
    };
    if (plan.nodes.length) visit(0);
    return out;
}

function Delta({ metric, before, after }: { metric: Metric; before: number | null; after: number | null }) {
    const c = change(before, after);
    const tint = changeTint(c);
    return (
        <span data-change={tint.direction}>
            {tint.arrow && <span aria-hidden="true">{tint.arrow} </span>}
            {changeText(metric, c)}
        </span>
    );
}

export function ExplainTree({
    label,
    plan,
    metric,
    selected,
    onSelect,
    collapsed,
    onToggle,
    compare,
    idPrefix,
}: ExplainTreeProps) {
    const rows = visibleRows(plan, collapsed);
    const shares = plan.engine === "sqlite" ? [] : metricShares(plan, metric);
    const grid = useRef<HTMLTableElement>(null);
    const focusOnSelect = useRef(false);
    const aligned = compare?.kind === "aligned" ? compare.before : null;
    const unmatched = compare?.kind === "unmatched" ? compare.unmatched : null;
    const sqlite = plan.engine === "sqlite";

    useEffect(() => {
        if (!focusOnSelect.current || selected === null) return;
        focusOnSelect.current = false;
        grid.current?.querySelector<HTMLElement>(`[data-row="${selected}"]`)?.focus();
    }, [selected]);

    const move = (id: number) => {
        focusOnSelect.current = true;
        onSelect(id);
    };

    const onKeyDown = (e: KeyboardEvent<HTMLTableElement>) => {
        const current = selected ?? rows[0]?.id ?? null;
        if (current === null) return;
        const at = rows.findIndex((r) => r.id === current);
        const node = plan.nodes[current] as PlanNode;
        switch (e.key) {
            case "ArrowDown":
                e.preventDefault();
                return move(rows[Math.min(rows.length - 1, at + 1)]?.id ?? current);
            case "ArrowUp":
                e.preventDefault();
                return move(rows[Math.max(0, at - 1)]?.id ?? current);
            case "Home":
                e.preventDefault();
                return move(rows[0]?.id ?? current);
            case "End":
                e.preventDefault();
                return move(rows[rows.length - 1]?.id ?? current);
            case "ArrowRight":
                e.preventDefault();
                if (node.children.length === 0) return;
                if (collapsed.has(current)) return onToggle(current);
                return move(node.children[0] as number);
            case "ArrowLeft":
                e.preventDefault();
                if (node.children.length > 0 && !collapsed.has(current)) return onToggle(current);
                if (node.parent !== null) move(node.parent);
                return;
            case "Enter":
            case " ":
                e.preventDefault();
                return onSelect(current);
        }
    };

    const tabStop = selected ?? rows[0]?.id ?? null;

    return (
        // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: a table that follows the treegrid pattern, so the metric columns line up
        <table ref={grid} className={styles.tree} role="treegrid" aria-label={label} onKeyDown={onKeyDown}>
            <thead>
                <tr>
                    <th scope="col">Node</th>
                    {sqlite ? (
                        <th scope="col">Note</th>
                    ) : aligned ? (
                        <>
                            <th scope="col">Exclusive time</th>
                            <th scope="col">Rows</th>
                        </>
                    ) : plan.analyzed ? (
                        <>
                            <th scope="col" className={styles.barColumn}>
                                {METRIC_LABELS[metric]}
                            </th>
                            <th scope="col">Exclusive</th>
                            <th scope="col">%</th>
                            <th scope="col">Cost</th>
                            <th scope="col">Rows</th>
                            <th scope="col">Planned</th>
                            <th scope="col">Estimate</th>
                            <th scope="col">Loops</th>
                        </>
                    ) : (
                        <>
                            <th scope="col" className={styles.barColumn}>
                                {METRIC_LABELS[metric]}
                            </th>
                            <th scope="col">Cost</th>
                            <th scope="col">Planned rows</th>
                        </>
                    )}
                </tr>
            </thead>
            <tbody>
                {rows.map((node) => {
                    const open = !collapsed.has(node.id);
                    const parent = node.children.length > 0;
                    const share = shares[node.id] ?? 0;
                    const before = aligned?.nodes[node.id];
                    const isSelected = selected === node.id;
                    return (
                        <tr
                            key={node.id}
                            id={`${idPrefix}-${node.id}`}
                            data-row={node.id}
                            aria-level={node.depth + 1}
                            aria-expanded={parent ? open : undefined}
                            aria-selected={isSelected}
                            aria-label={nodeAriaLabel(plan, node)}
                            tabIndex={node.id === tabStop ? 0 : -1}
                            data-never={node.neverExecuted || undefined}
                            onClick={() => onSelect(node.id)}
                        >
                            <td className={styles.nodeCell}>
                                <span className={styles.nodeLabel} style={{ paddingLeft: node.depth * 16 }}>
                                    {parent ? (
                                        <button
                                            type="button"
                                            className={styles.toggle}
                                            tabIndex={-1}
                                            aria-label={open ? "Collapse" : "Expand"}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onToggle(node.id);
                                            }}
                                        >
                                            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                        </button>
                                    ) : (
                                        <span className={styles.toggleSpace} />
                                    )}
                                    {node.subplanName && <span className={styles.subplan}>{node.subplanName}</span>}
                                    <span className={styles.nodeName} title={node.label}>
                                        {node.label}
                                    </span>
                                    {node.neverExecuted && <span className={styles.never}>never executed</span>}
                                    {node.fullScan && (
                                        <span className={styles.fullScan}>
                                            <TriangleAlert size={11} aria-hidden="true" /> full scan
                                        </span>
                                    )}
                                    {unmatched?.has(node.id) && <span className={styles.only}>only in this run</span>}
                                </span>
                            </td>
                            {sqlite ? (
                                <td className={styles.muted}>{node.note ?? ""}</td>
                            ) : aligned && before ? (
                                <>
                                    <td>
                                        <Delta metric="duration" before={before.exclusiveMs} after={node.exclusiveMs} />
                                    </td>
                                    <td>
                                        <Delta
                                            metric="rows"
                                            before={metricValue(before, "rows", aligned.analyzed)}
                                            after={metricValue(node, "rows", plan.analyzed)}
                                        />
                                    </td>
                                </>
                            ) : (
                                <>
                                    <td className={styles.barColumn}>
                                        <span className={styles.bar}>
                                            <span className={styles.barFill} style={{ width: `${share * 100}%` }} />
                                        </span>
                                        <span className={styles.barValue}>
                                            {formatMetric(metric, metricValue(node, metric, plan.analyzed))}
                                        </span>
                                    </td>
                                    {plan.analyzed ? (
                                        <>
                                            <td>{formatMs(node.exclusiveMs)}</td>
                                            <td>{formatPercent(node.percent)}</td>
                                            <td>{formatCost(node.totalCost)}</td>
                                            <td>{node.neverExecuted ? "" : formatCount(Math.round(node.rows ?? 0))}</td>
                                            <td>{node.planRows === null ? "" : formatCount(node.planRows)}</td>
                                            <td data-emphasis={node.misestimate?.emphasized || undefined}>
                                                {formatMisestimate(node.misestimate)}
                                            </td>
                                            <td>{node.loops === null ? "" : formatCount(node.loops)}</td>
                                        </>
                                    ) : (
                                        <>
                                            <td>{formatCost(node.totalCost)}</td>
                                            <td>{formatRows(node.planRows)}</td>
                                        </>
                                    )}
                                </>
                            )}
                        </tr>
                    );
                })}
            </tbody>
        </table>
    );
}
