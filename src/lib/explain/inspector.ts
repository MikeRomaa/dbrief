import {
    formatBlocks,
    formatCost,
    formatMisestimate,
    formatMs,
    formatRows,
    type Plan,
    type PlanNode,
} from "@/lib/explain/plan";
import { formatCount } from "@/lib/util/numbers";

/** The inspector's Explain view: a node's fields, in groups, as label and text. */

export interface Field {
    label: string;
    value: string;
}

export interface FieldGroup {
    title: string;
    fields: Field[];
}

type Json = Record<string, unknown>;

const text = (v: unknown): string | null => {
    if (v === null || v === undefined || v === "") return null;
    if (Array.isArray(v)) return v.map(String).join(", ");
    if (typeof v === "number") return Number.isInteger(v) ? formatCount(v) : String(Math.round(v * 1000) / 1000);
    if (typeof v === "boolean") return v ? "yes" : "no";
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
};

/** Keys shown in a named group, so "Other fields" leaves them out. */
const SHOWN = new Set([
    "Node Type",
    "Plans",
    "Parent Relationship",
    "Subplan Name",
    "Actual Startup Time",
    "Actual Total Time",
    "Actual Loops",
    "Actual Rows",
    "Plan Rows",
    "Startup Cost",
    "Total Cost",
    "Rows Removed by Filter",
    "Rows Removed by Join Filter",
    "Rows Removed by Index Recheck",
    "Filter",
    "Index Cond",
    "Recheck Cond",
    "Hash Cond",
    "Merge Cond",
    "Join Filter",
    "Sort Key",
    "Group Key",
    "Presorted Key",
    "Output",
    "Workers Planned",
    "Workers Launched",
    "Workers",
    "Sort Method",
    "Sort Space Used",
    "Sort Space Type",
    "Hash Buckets",
    "Original Hash Buckets",
    "Hash Batches",
    "Original Hash Batches",
    "Peak Memory Usage",
    "Heap Fetches",
    "Cache Key",
    "Cache Hits",
    "Cache Misses",
    "Cache Evictions",
    "Cache Overflows",
    "I/O Read Time",
    "I/O Write Time",
    "Shared I/O Read Time",
    "Shared I/O Write Time",
    "Local I/O Read Time",
    "Local I/O Write Time",
    "Temp I/O Read Time",
    "Temp I/O Write Time",
    "detail",
]);

const BLOCK_KEYS = ["Hit", "Read", "Dirtied", "Written"] as const;

function add(fields: Field[], label: string, value: string | null) {
    if (value !== null && value !== "") fields.push({ label, value });
}

function blocks(raw: Json, prefix: "Shared" | "Local" | "Temp"): string | null {
    const parts = BLOCK_KEYS.map((k) => [k.toLowerCase(), raw[`${prefix} ${k} Blocks`]] as const).filter(
        ([, v]) => typeof v === "number",
    );
    if (parts.length === 0) return null;
    if (prefix !== "Shared" && parts.every(([, v]) => v === 0)) return null;
    return parts.map(([k, v]) => `${k} ${formatCount(v as number)}`).join(", ");
}

function workerText(worker: Json): string {
    return Object.entries(worker)
        .filter(([k]) => k !== "Worker Number")
        .map(([k, v]) => `${k} ${text(v) ?? ""}`)
        .join(", ");
}

export function nodeFields(plan: Plan, node: PlanNode): FieldGroup[] {
    const raw = node.raw;
    const groups: FieldGroup[] = [];

    if (plan.engine === "sqlite") {
        const fields: Field[] = [{ label: "Step", value: node.label }];
        if (node.fullScan) fields.push({ label: "Full scan", value: "Reads every row of the table." });
        if (node.note && !node.fullScan) fields.push({ label: "Note", value: node.note });
        return [{ title: "Step", fields }];
    }

    const general: Field[] = [];
    add(general, "Node", node.label);
    add(general, "Relationship", node.relationship);
    add(general, "Subplan", node.subplanName);
    groups.push({ title: "Node", fields: general });

    if (plan.analyzed) {
        const timing: Field[] = [];
        if (node.neverExecuted) {
            timing.push({ label: "Ran", value: "Never executed" });
        } else {
            add(
                timing,
                "Startup per loop",
                formatMs(typeof raw["Actual Startup Time"] === "number" ? raw["Actual Startup Time"] : null),
            );
            add(
                timing,
                "Total per loop",
                formatMs(typeof raw["Actual Total Time"] === "number" ? raw["Actual Total Time"] : null),
            );
            add(timing, "Loops", text(node.loops));
            add(timing, "Inclusive", formatMs(node.inclusiveMs));
            add(timing, "Exclusive", formatMs(node.exclusiveMs));
            if (node.parallel)
                timing.push({ label: "Parallel", value: "Divided by the processes, so it shows wall time" });
        }
        groups.push({ title: "Timing", fields: timing });
    }

    const rows: Field[] = [];
    if (plan.analyzed) {
        add(rows, "Actual per loop", text(node.actualRows));
        add(rows, "Actual over all loops", node.rows === null ? null : formatRows(node.rows));
    }
    add(rows, "Planned per loop", text(node.planRows));
    add(rows, "Estimate", formatMisestimate(node.misestimate));
    add(rows, "Removed by filter", text(raw["Rows Removed by Filter"]));
    add(rows, "Removed by join filter", text(raw["Rows Removed by Join Filter"]));
    add(rows, "Removed by index recheck", text(raw["Rows Removed by Index Recheck"]));
    groups.push({ title: "Rows", fields: rows });

    const cost: Field[] = [];
    add(cost, "Startup", formatCost(typeof raw["Startup Cost"] === "number" ? raw["Startup Cost"] : null));
    add(cost, "Total", formatCost(node.totalCost));
    add(cost, "Exclusive", formatCost(node.exclusiveCost));
    groups.push({ title: "Cost", fields: cost });

    const conditions: Field[] = [];
    for (const key of [
        "Filter",
        "Index Cond",
        "Recheck Cond",
        "Hash Cond",
        "Merge Cond",
        "Join Filter",
        "Sort Key",
        "Group Key",
        "Presorted Key",
        "Cache Key",
    ]) {
        add(conditions, key, text(raw[key]));
    }
    groups.push({ title: "Conditions", fields: conditions });

    const buffers: Field[] = [];
    add(buffers, "Shared", blocks(raw, "Shared"));
    add(buffers, "Local", blocks(raw, "Local"));
    add(buffers, "Temp", blocks(raw, "Temp"));
    add(buffers, "Exclusive shared hit + read", formatBlocks(node.exclusiveBuffers));
    for (const key of Object.keys(raw).filter((k) => k.endsWith("I/O Read Time") || k.endsWith("I/O Write Time"))) {
        add(buffers, key, formatMs(typeof raw[key] === "number" ? (raw[key] as number) : null));
    }
    groups.push({ title: "Buffers", fields: buffers });

    if (Array.isArray(raw.Output)) {
        groups.push({
            title: "Output",
            fields: raw.Output.map((o, i) => ({ label: String(i + 1), value: String(o) })),
        });
    }

    const workers: Field[] = [];
    add(workers, "Planned", text(raw["Workers Planned"]));
    add(workers, "Launched", text(raw["Workers Launched"]));
    if (Array.isArray(raw.Workers)) {
        for (const w of raw.Workers as Json[]) {
            add(workers, `Worker ${text(w["Worker Number"]) ?? "?"}`, workerText(w));
        }
    }
    groups.push({ title: "Workers", fields: workers });

    const specific: Field[] = [];
    if (typeof raw["Sort Method"] === "string") {
        add(
            specific,
            "Sort method",
            `${raw["Sort Method"]}, ${raw["Sort Space Type"] ?? "Memory"} ${raw["Sort Space Used"] ?? 0} kB`,
        );
    }
    if (typeof raw["Hash Buckets"] === "number") {
        add(specific, "Hash buckets", text(raw["Hash Buckets"]));
        add(specific, "Hash batches", text(raw["Hash Batches"]));
    }
    add(
        specific,
        "Peak memory",
        typeof raw["Peak Memory Usage"] === "number" ? `${raw["Peak Memory Usage"]} kB` : null,
    );
    add(specific, "Heap fetches", text(raw["Heap Fetches"]));
    add(specific, "Cache hits", text(raw["Cache Hits"]));
    add(specific, "Cache misses", text(raw["Cache Misses"]));
    add(specific, "Cache evictions", text(raw["Cache Evictions"]));
    groups.push({ title: "Details", fields: specific });

    const other: Field[] = [];
    for (const [key, value] of Object.entries(raw)) {
        if (SHOWN.has(key) || /(Shared|Local|Temp) (Hit|Read|Dirtied|Written) Blocks/.test(key)) continue;
        add(other, key, text(value));
    }
    groups.push({ title: "Other fields", fields: other });

    return groups.filter((g) => g.fields.length > 0);
}

/** Two runs' fields side by side, by group and label, for Compare. */
export interface PairedGroup {
    title: string;
    rows: { label: string; after: string; before: string }[];
}

export function pairFields(after: FieldGroup[], before: FieldGroup[]): PairedGroup[] {
    const titles = [...new Set([...after.map((g) => g.title), ...before.map((g) => g.title)])];
    return titles.map((title) => {
        const a = after.find((g) => g.title === title)?.fields ?? [];
        const b = before.find((g) => g.title === title)?.fields ?? [];
        const labels = [...new Set([...a.map((f) => f.label), ...b.map((f) => f.label)])];
        return {
            title,
            rows: labels.map((label) => ({
                label,
                after: a.find((f) => f.label === label)?.value ?? "",
                before: b.find((f) => f.label === label)?.value ?? "",
            })),
        };
    });
}
