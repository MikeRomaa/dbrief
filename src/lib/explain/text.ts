import type { Plan, PlanNode } from "@/lib/explain/plan";

/**
 * Plans as text: PostgreSQL plans in the indented style of `EXPLAIN (FORMAT TEXT)`, rebuilt from the
 * JSON, and SQLite plans as the sqlite3 shell prints them.
 */

type Json = Record<string, unknown>;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const fixed = (v: unknown, digits: number) => (num(v) ?? 0).toFixed(digits);
const list = (v: unknown): string | null =>
    Array.isArray(v) ? v.map(String).join(", ") : typeof v === "string" && v !== "" ? v : null;

function costPart(raw: Json): string {
    return `(cost=${fixed(raw["Startup Cost"], 2)}..${fixed(raw["Total Cost"], 2)} rows=${raw["Plan Rows"] ?? 0} width=${raw["Plan Width"] ?? 0})`;
}

function actualPart(node: PlanNode, analyzed: boolean): string {
    if (!analyzed) return "";
    if (node.neverExecuted) return " (never executed)";
    const raw = node.raw;
    return ` (actual time=${fixed(raw["Actual Startup Time"], 3)}..${fixed(raw["Actual Total Time"], 3)} rows=${raw["Actual Rows"] ?? 0} loops=${raw["Actual Loops"] ?? 0})`;
}

function buffersLine(raw: Json): string | null {
    const parts: string[] = [];
    const group = (name: string, prefix: string) => {
        const fields: [string, string][] = [
            ["hit", `${prefix} Hit Blocks`],
            ["read", `${prefix} Read Blocks`],
            ["dirtied", `${prefix} Dirtied Blocks`],
            ["written", `${prefix} Written Blocks`],
        ];
        const values = fields.map(([label, key]) => [label, num(raw[key]) ?? 0] as const).filter(([, v]) => v > 0);
        if (values.length) parts.push(`${name} ${values.map(([label, v]) => `${label}=${v}`).join(" ")}`);
    };
    group("shared", "Shared");
    group("local", "Local");
    group("temp", "Temp");
    return parts.length ? `Buffers: ${parts.join(", ")}` : null;
}

/** The detail lines PostgreSQL prints under a node, in its order. */
export function detailLines(raw: Json): string[] {
    const lines: string[] = [];
    const add = (label: string, value: string | null) => {
        if (value !== null) lines.push(`${label}: ${value}`);
    };
    const count = (label: string, key: string) => {
        const v = num(raw[key]);
        if (v !== null) lines.push(`${label}: ${v}`);
    };

    add("Output", list(raw.Output));
    add("Group Key", list(raw["Group Key"]));
    add("Sort Key", list(raw["Sort Key"]));
    add("Presorted Key", list(raw["Presorted Key"]));
    add("Cache Key", list(raw["Cache Key"]));
    add("Hash Cond", list(raw["Hash Cond"]));
    add("Merge Cond", list(raw["Merge Cond"]));
    add("Join Filter", list(raw["Join Filter"]));
    count("Rows Removed by Join Filter", "Rows Removed by Join Filter");
    add("Index Cond", list(raw["Index Cond"]));
    add("Recheck Cond", list(raw["Recheck Cond"]));
    count("Rows Removed by Index Recheck", "Rows Removed by Index Recheck");
    add("Filter", list(raw.Filter));
    count("Rows Removed by Filter", "Rows Removed by Filter");
    count("Heap Fetches", "Heap Fetches");
    if (typeof raw["Sort Method"] === "string") {
        const space = raw["Sort Space Type"] === "Disk" ? "Disk" : "Memory";
        lines.push(`Sort Method: ${raw["Sort Method"]}  ${space}: ${raw["Sort Space Used"] ?? 0}kB`);
    }
    if (num(raw["Hash Buckets"]) !== null) {
        lines.push(
            `Buckets: ${raw["Hash Buckets"]}  Batches: ${raw["Hash Batches"] ?? 1}  Memory Usage: ${raw["Peak Memory Usage"] ?? 0}kB`,
        );
    }
    if (num(raw["Cache Hits"]) !== null) {
        lines.push(
            `Hits: ${raw["Cache Hits"]}  Misses: ${raw["Cache Misses"] ?? 0}  Evictions: ${raw["Cache Evictions"] ?? 0}  Overflows: ${raw["Cache Overflows"] ?? 0}  Memory Usage: ${raw["Peak Memory Usage"] ?? 0}kB`,
        );
    }
    count("Workers Planned", "Workers Planned");
    count("Workers Launched", "Workers Launched");
    const buffers = buffersLine(raw);
    if (buffers) lines.push(buffers);
    return lines;
}

function postgresText(plan: Plan): string {
    const out: string[] = [];
    const visit = (node: PlanNode, depth: number, extra: number) => {
        const arrow = depth === 0 ? "" : `${" ".repeat(6 * (depth - 1) + 2 + extra)}->  `;
        const detail = " ".repeat(depth === 0 ? 2 : 6 * depth + 2 + extra);
        if (node.subplanName && depth > 0)
            out.push(`${" ".repeat(6 * (depth - 1) + 2 + extra - 2)}${node.subplanName}`);
        out.push(`${arrow}${node.label}  ${costPart(node.raw)}${actualPart(node, plan.analyzed)}`);
        for (const line of detailLines(node.raw)) out.push(`${detail}${line}`);
        for (const child of node.children) {
            const kid = plan.nodes[child] as PlanNode;
            visit(kid, depth + 1, extra + (kid.subplanName ? 2 : 0));
        }
    };
    const root = plan.nodes[0];
    if (root) visit(root, 0, 0);

    if (plan.settings && Object.keys(plan.settings).length) {
        out.push(
            `Settings: ${Object.entries(plan.settings)
                .map(([k, v]) => `${k} = '${v}'`)
                .join(", ")}`,
        );
    }
    if (plan.planningMs !== null) out.push(`Planning Time: ${plan.planningMs.toFixed(3)} ms`);
    for (const t of plan.triggers) {
        out.push(`Trigger ${t.name}: time=${(t.timeMs ?? 0).toFixed(3)} calls=${t.calls ?? 0}`);
    }
    if (plan.jit) {
        out.push("JIT:");
        if (plan.jit.functions !== null) out.push(`  Functions: ${plan.jit.functions}`);
        const timing = plan.jit.raw.Timing;
        if (timing && typeof timing === "object") {
            const parts = Object.entries(timing as Json)
                .filter(([, v]) => typeof v === "number")
                .map(([k, v]) => `${k} ${(v as number).toFixed(3)} ms`);
            if (parts.length) out.push(`  Timing: ${parts.join(", ")}`);
        }
    }
    if (plan.executionMs !== null) out.push(`Execution Time: ${plan.executionMs.toFixed(3)} ms`);
    return `${out.join("\n")}\n`;
}

function sqliteText(plan: Plan): string {
    const out = ["QUERY PLAN"];
    const visit = (node: PlanNode, prefix: string) => {
        node.children.forEach((child, i) => {
            const last = i === node.children.length - 1;
            const kid = plan.nodes[child] as PlanNode;
            out.push(`${prefix}${last ? "`--" : "|--"}${kid.label}`);
            visit(kid, `${prefix}${last ? "   " : "|  "}`);
        });
    };
    const root = plan.nodes[0];
    if (root) visit(root, "");
    return `${out.join("\n")}\n`;
}

/** The plan as text, as each engine prints it. */
export function planText(plan: Plan): string {
    return plan.engine === "postgres" ? postgresText(plan) : sqliteText(plan);
}
