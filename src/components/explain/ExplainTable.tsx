import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import { nodeAriaLabel } from "@/lib/explain/graph";
import {
    formatBlocks,
    formatCost,
    formatMisestimate,
    formatMs,
    formatPercent,
    type Plan,
    type PlanNode,
} from "@/lib/explain/plan";
import { formatCount } from "@/lib/util/numbers";

import styles from "@/components/explain/ExplainTab.module.css";

/** The Table view: one row per node, sortable by every column, sorted by exclusive time at first. */

type Column = {
    key: string;
    label: string;
    value: (n: PlanNode) => number | string | null;
    show: (n: PlanNode, plan: Plan) => string;
    analyzed?: boolean;
};

const misestimateValue = (n: PlanNode) =>
    n.misestimate ? n.misestimate.factor * (n.misestimate.direction === "under" ? 1 : -1) : 0;

const COLUMNS: Column[] = [
    { key: "node", label: "Node", value: (n) => n.label, show: (n) => n.label },
    {
        key: "parent",
        label: "Parent",
        value: (n) => n.parent,
        show: (n, plan) => (n.parent === null ? "" : (plan.nodes[n.parent]?.label ?? "")),
    },
    {
        key: "exclusive",
        label: "Exclusive",
        value: (n) => n.exclusiveMs,
        show: (n) => formatMs(n.exclusiveMs),
        analyzed: true,
    },
    { key: "percent", label: "%", value: (n) => n.percent, show: (n) => formatPercent(n.percent), analyzed: true },
    {
        key: "inclusive",
        label: "Inclusive",
        value: (n) => n.inclusiveMs,
        show: (n) => formatMs(n.inclusiveMs),
        analyzed: true,
    },
    { key: "cost", label: "Cost", value: (n) => n.exclusiveCost, show: (n) => formatCost(n.exclusiveCost) },
    {
        key: "rows",
        label: "Rows",
        value: (n) => n.rows,
        show: (n) => (n.rows === null ? "" : formatCount(Math.round(n.rows))),
        analyzed: true,
    },
    {
        key: "planned",
        label: "Planned",
        value: (n) => n.planRows,
        show: (n) => (n.planRows === null ? "" : formatCount(n.planRows)),
    },
    {
        key: "estimate",
        label: "Estimate",
        value: misestimateValue,
        show: (n) => formatMisestimate(n.misestimate),
        analyzed: true,
    },
    {
        key: "loops",
        label: "Loops",
        value: (n) => n.loops,
        show: (n) => (n.loops === null ? "" : formatCount(n.loops)),
        analyzed: true,
    },
    {
        key: "buffers",
        label: "Buffers",
        value: (n) => n.exclusiveBuffers,
        show: (n) => formatBlocks(n.exclusiveBuffers),
        analyzed: true,
    },
];

interface ExplainTableProps {
    label: string;
    plan: Plan;
    selected: number | null;
    onSelect: (id: number) => void;
}

export function ExplainTable({ label, plan, selected, onSelect }: ExplainTableProps) {
    const columns = COLUMNS.filter((c) => !c.analyzed || plan.analyzed);
    const [sort, setSort] = useState<{ key: string; descending: boolean }>(() =>
        plan.analyzed ? { key: "exclusive", descending: true } : { key: "cost", descending: true },
    );
    const body = useRef<HTMLTableSectionElement>(null);
    const focusOnSelect = useRef(false);

    const column = columns.find((c) => c.key === sort.key) ?? columns[0];
    const rows = [...plan.nodes].sort((a, b) => {
        const va = column?.value(a) ?? null;
        const vb = column?.value(b) ?? null;
        if (va === vb) return a.id - b.id;
        if (va === null) return 1;
        if (vb === null) return -1;
        const order = typeof va === "string" ? va.localeCompare(String(vb)) : va - (vb as number);
        return sort.descending ? -order : order;
    });

    useEffect(() => {
        if (!focusOnSelect.current || selected === null) return;
        focusOnSelect.current = false;
        body.current?.querySelector<HTMLElement>(`[data-row="${selected}"]`)?.focus();
    }, [selected]);

    const onKeyDown = (e: KeyboardEvent<HTMLTableSectionElement>) => {
        const at = rows.findIndex((r) => r.id === selected);
        const next =
            e.key === "ArrowDown"
                ? at + 1
                : e.key === "ArrowUp"
                  ? at - 1
                  : e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? rows.length - 1
                      : null;
        if (next === null) return;
        e.preventDefault();
        const row = rows[Math.max(0, Math.min(rows.length - 1, next))];
        if (row) {
            focusOnSelect.current = true;
            onSelect(row.id);
        }
    };

    const tabStop = selected ?? rows[0]?.id ?? null;
    return (
        <table className={styles.table} aria-label={label}>
            <thead>
                <tr>
                    {columns.map((c) => (
                        <th
                            key={c.key}
                            scope="col"
                            aria-sort={sort.key === c.key ? (sort.descending ? "descending" : "ascending") : undefined}
                        >
                            <button
                                type="button"
                                className={styles.sortButton}
                                onClick={() =>
                                    setSort((s) =>
                                        s.key === c.key
                                            ? { key: c.key, descending: !s.descending }
                                            : { key: c.key, descending: c.key !== "node" && c.key !== "parent" },
                                    )
                                }
                            >
                                {c.label}
                                {sort.key === c.key && <span aria-hidden="true">{sort.descending ? " ↓" : " ↑"}</span>}
                            </button>
                        </th>
                    ))}
                </tr>
            </thead>
            <tbody ref={body} onKeyDown={onKeyDown}>
                {rows.map((n) => (
                    <tr
                        key={n.id}
                        data-row={n.id}
                        aria-selected={selected === n.id}
                        aria-label={nodeAriaLabel(plan, n)}
                        tabIndex={n.id === tabStop ? 0 : -1}
                        data-never={n.neverExecuted || undefined}
                        onClick={() => onSelect(n.id)}
                    >
                        {columns.map((c) => (
                            <td
                                key={c.key}
                                className={c.key === "node" || c.key === "parent" ? styles.labelCell : undefined}
                                data-emphasis={(c.key === "estimate" && n.misestimate?.emphasized) || undefined}
                                title={c.key === "node" || c.key === "parent" ? c.show(n, plan) : undefined}
                            >
                                {c.show(n, plan)}
                            </td>
                        ))}
                    </tr>
                ))}
            </tbody>
        </table>
    );
}
