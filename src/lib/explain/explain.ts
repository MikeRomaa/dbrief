import { exportFileName } from "@/lib/image";
import type {
    ExplainOptions,
    ExplainRun_Serialize,
    ExplainRunSummary_Serialize,
    Origin,
    StatementKind,
} from "@/lib/ipc/bindings";
import { tabTitle } from "@/lib/scripts/scratchpad";
import { Store } from "@/lib/util/store";

export type ExplainRun = ExplainRun_Serialize;
export type ExplainRunSummary = ExplainRunSummary_Serialize;

export const DEFAULT_EXPLAIN_OPTIONS: ExplainOptions = { analyze: true, verbose: false };

// ---- Tab keys ----

const PREFIX = "/explain/";

/** An explain tab's key: `/explain/<run id>`. Like table tabs, it starts with "/", which no script path can. */
export function explainKey(runId: string): string {
    return `${PREFIX}${runId}`;
}

export function isExplainKey(key: string): boolean {
    return key.startsWith(PREFIX);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The run id a tab key names; `null` for other tabs or a malformed key. */
export function parseExplainKey(key: string): string | null {
    if (!isExplainKey(key)) return null;
    const rest = key.slice(PREFIX.length);
    return UUID.test(rest) ? rest.toLowerCase() : null;
}

/** A new run id. */
export function newRunId(): string {
    return crypto.randomUUID();
}

// ---- Titles ----

/** Where a run came from: "report.sql:12", "Scratchpad:3", "entry 412". */
export function sourceName(origin: Origin): string {
    switch (origin.kind) {
        case "script": {
            const name = tabTitle(origin.path);
            return origin.line ? `${name}:${origin.line}` : name;
        }
        case "history":
            return `entry ${origin.entry}`;
        case "grid":
            return `${origin.schema}.${origin.table}`;
    }
}

/** "Explain · report.sql:12". */
export function explainTitle(origin: Origin): string {
    return `Explain · ${sourceName(origin)}`;
}

/** Tab titles of open explain tabs, by key, so the tab strip can name them before their run loads. */
export const explainTitles = new Store<ReadonlyMap<string, string>>(new Map());

export function setExplainTitle(key: string, title: string) {
    explainTitles.update((m) => new Map(m).set(key, title));
}

// ---- Starting an explain ----

/** What a new explain tab runs first. The tab key names only the run, so this carries the rest. */
export interface PendingExplain {
    connectionId: string;
    sql: string;
    options: ExplainOptions;
    schema: string | null;
    origin: Origin;
}

/** Explains waiting for their tab to mount, by run id. */
export const pendingExplains = new Map<string, PendingExplain>();

/** Ask the workspace to open an explain tab (as a preview) for this request. */
export const explainRequests = new Store<{ runId: string; at: number } | null>(null);

/** Opens a new explain tab that runs `pending`. Returns the new tab's key. */
export function requestExplain(pending: PendingExplain): string {
    const runId = newRunId();
    pendingExplains.set(runId, pending);
    setExplainTitle(explainKey(runId), explainTitle(pending.origin));
    explainRequests.set({ runId, at: Date.now() });
    return explainKey(runId);
}

/** Opens a saved run's tab (as a preview), e.g. Open plan in history. */
export function openExplainRun(runId: string) {
    explainRequests.set({ runId, at: Date.now() });
}

// ---- Messages ----

const KIND_NAMES: Record<StatementKind, string> = { read: "read", write: "write", ddl: "DDL" };

/** Why a run shows estimates: "explain analyze would run this DELETE, which RO doesn't allow". */
export function estimatesReason(keyword: string, kind: StatementKind, level: string): string {
    return `Showing estimates: explain analyze would run this ${keyword} (a ${KIND_NAMES[kind]} statement), which ${level.toUpperCase()} doesn't allow.`;
}

/** The confirmation before Explain analyze runs a write or DDL statement. */
export function confirmText(keyword: string, connection: string, level: string): string {
    return `Run this ${keyword} on ${connection} (${level.toUpperCase()}) and roll it back? Sequence values and anything sent outside the database (for example by triggers) aren't rolled back.`;
}

// ---- Export ----

/** `explain-report.sql-12-2026-11-29.json`, with `-compare` in Compare. */
export function explainFileName(
    run: Pick<ExplainRun, "origin" | "started_at">,
    extension: string,
    compare = false,
): string {
    const day = run.started_at.slice(0, 10);
    const source = sourceName(run.origin).replace(/[:\s]+/g, "-");
    return exportFileName(`explain-${source}-${day}${compare ? "-compare" : ""}`, extension, "explain");
}

/** The first line of a statement, cut at 120 characters, for the image header. */
export function firstLine(sql: string): string {
    const line = sql.trim().split("\n")[0]?.trim() ?? "";
    return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}
