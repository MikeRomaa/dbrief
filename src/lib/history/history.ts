import { plural } from "@/lib/connections/connectionFormat";
import { events, type HistoryEntry_Serialize } from "@/lib/ipc/bindings";
import { isScratchpad, tabTitle } from "@/lib/scripts/scratchpad";
import { Store } from "@/lib/util/store";

/**
 * A history entry as the UI uses it. Ids are SQLite row ids, which the bindings type as nullable
 * numbers (`f64`); they are never null.
 */
export type HistoryEntry = Omit<HistoryEntry_Serialize, "id"> & { id: number };

export function toEntry(raw: HistoryEntry_Serialize): HistoryEntry {
    return { ...raw, id: raw.id ?? 0 };
}

// ---- Tab keys ----

const PREFIX = "/history/";

/** A history tab's key. Like table tabs, it starts with "/", which no script path can. */
export function historyKey(id: number): string {
    return `${PREFIX}${id}`;
}

export function isHistoryKey(key: string): boolean {
    return key.startsWith(PREFIX);
}

/** The entry id a tab key names; `null` for other tabs or a malformed key. */
export function parseHistoryKey(key: string): number | null {
    if (!isHistoryKey(key)) return null;
    const rest = key.slice(PREFIX.length);
    return /^[1-9]\d*$/.test(rest) ? Number(rest) : null;
}

// ---- Days ----

const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** The local day an entry started, as `yyyy-mm-dd`. */
export function dayKey(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** "Today", "Yesterday", "Mon 23 Nov", or "Mon 23 Nov 2025" for another year. Local time. */
export function dayLabel(date: Date, now: Date = new Date()): string {
    if (sameDay(date, now)) return "Today";
    // Yesterday by calendar, not 24 hours: correct across DST changes.
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (sameDay(date, yesterday)) return "Yesterday";

    const weekday = date.toLocaleDateString("en-GB", { weekday: "short" });
    const month = date.toLocaleDateString("en-GB", { month: "short" });
    const year = date.getFullYear() === now.getFullYear() ? "" : ` ${date.getFullYear()}`;
    return `${weekday} ${date.getDate()} ${month}${year}`;
}

export interface DayGroup {
    key: string;
    label: string;
    entries: HistoryEntry[];
}

/** Entries (newest first) grouped by local day, keeping their order. */
export function groupByDay(entries: HistoryEntry[], now: Date = new Date()): DayGroup[] {
    const groups: DayGroup[] = [];
    for (const entry of entries) {
        const date = new Date(entry.started_at);
        const key = dayKey(date);
        const last = groups[groups.length - 1];
        if (last?.key === key) {
            last.entries.push(entry);
        } else {
            groups.push({ key, label: dayLabel(date, now), entries: [entry] });
        }
    }
    return groups;
}

/** "14:03" in local time. */
export function timeLabel(iso: string): string {
    const date = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** "Sun 29 Nov 2026, 14:03:05" in local time. */
export function dateTimeLabel(iso: string): string {
    const date = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, "0");
    const weekday = date.toLocaleDateString("en-GB", { weekday: "short" });
    const month = date.toLocaleDateString("en-GB", { month: "short" });
    return `${weekday} ${date.getDate()} ${month} ${date.getFullYear()}, ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// ---- Text ----

const PREVIEW_LENGTH = 200;

/** The SQL on one line, whitespace collapsed, cut at 200 characters. */
export function previewLine(sql: string): string {
    const line = sql.replace(/\s+/g, " ").trim();
    return line.length > PREVIEW_LENGTH ? `${line.slice(0, PREVIEW_LENGTH - 1)}…` : line;
}

export const STATUS_LABELS: Record<HistoryEntry["status"], string> = {
    ok: "Succeeded",
    error: "Failed",
    canceled: "Canceled",
    blocked: "Blocked",
};

export const TRANSACTION_LABELS: Record<HistoryEntry["txn_state"], string> = {
    "auto-commit": "Auto-commit",
    open: "Open",
    committed: "Committed",
    "rolled-back": "Rolled back",
    lost: "Lost with the connection",
};

/** Tags shown on an entry. */
export function entryTags(entry: HistoryEntry): string[] {
    const tags: string[] = [];
    if (entry.source === "grid") tags.push("Grid commit");
    if (entry.explain_run) tags.push("Explain");
    if (entry.kind === "ddl") tags.push("DDL");
    if (entry.status === "blocked") tags.push("Blocked");
    if (entry.txn_state === "rolled-back" || entry.txn_state === "lost") tags.push("Rolled back");
    return tags;
}

/** "50+ rows", "3 rows", "1 row affected", or "" when unknown. */
export function rowsLabel(entry: HistoryEntry): string {
    const rows = entry.rows;
    if (rows === null) return "";
    if (entry.kind === "read") return entry.rows_more ? `${rows}+ rows` : plural(rows, "row");
    return `${plural(rows, "row")} affected`;
}

/** "12 ms", "1.4 s", or "" when it never ran. */
export function durationLabel(ms: number | null): string {
    if (ms === null) return "";
    if (ms < 1000) return `${Math.round(ms)} ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
    return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** Rows and duration together: "3 rows · 12 ms". */
export function statsLabel(entry: HistoryEntry): string {
    return [rowsLabel(entry), durationLabel(entry.duration_ms)].filter(Boolean).join(" · ");
}

/** Where the statement ran from: "reports/daily.sql:12", "Scratchpad:3", "Grid commit on public.users". */
export function sourceLabel(entry: HistoryEntry): string {
    switch (entry.source) {
        case "script": {
            const path = entry.source_path ?? "";
            const name = isScratchpad(path) ? tabTitle(path) : path;
            return entry.source_line ? `${name}:${entry.source_line}` : name;
        }
        case "grid":
            return `Grid commit on ${entry.source_path ?? "a table"}`;
        case "history":
            return "Run again from history";
    }
}

/** Why the entry can't run again, or `null` when it can. */
export function runAgainBlocker(entry: HistoryEntry): string | null {
    if (entry.source === "grid") return "Grid commits depend on the rows loaded then; open it in a new script instead.";
    if (entry.masked) return "The password in this statement was masked.";
    if (entry.truncated) return "Only the first 64 kB of this statement were kept.";
    return null;
}

/** Why the entry can't open in a new script, or `null` when it can. */
export function openBlocker(entry: HistoryEntry): string | null {
    return entry.truncated ? "Only the first 64 kB of this statement were kept." : null;
}

/** File stem for Open in new script: `history-2026-11-29`. */
export function newScriptStem(now: Date = new Date()): string {
    return `history-${dayKey(now)}`;
}

/** The first word of the statement, uppercased, for confirmations: "UPDATE". */
export function leadingKeyword(sql: string): string {
    const text = sql.replace(/^(\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)+/, "");
    return /^[A-Za-z]+/.exec(text)?.[0].toUpperCase() ?? "statement";
}

// ---- Changes ----

/** Bumped whenever history changes (`history-changed`), so lists reload. */
export const historyVersion = new Store(0);

/** Listens for `history-changed`. Returns the unlisten function. */
export function listenForHistoryChanges(): () => void {
    const unlisten = events.historyChanged.listen(() => historyVersion.update((v) => v + 1));
    return () => void unlisten.then((off) => off());
}
