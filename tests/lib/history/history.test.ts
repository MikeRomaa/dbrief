import { describe, expect, it } from "vitest";

import {
    dayLabel,
    durationLabel,
    entryTags,
    groupByDay,
    type HistoryEntry,
    historyKey,
    isHistoryKey,
    leadingKeyword,
    newScriptStem,
    openBlocker,
    parseHistoryKey,
    previewLine,
    rowsLabel,
    runAgainBlocker,
    sourceLabel,
} from "@/lib/history/history";
import { parseTableKey } from "@/lib/tabs/tableTabs";

function entry(patch: Partial<HistoryEntry> = {}): HistoryEntry {
    return {
        id: 1,
        connection_id: "c1",
        started_at: new Date(2026, 10, 29, 14, 3).toISOString(),
        duration_ms: 12,
        sql: "SELECT 1",
        truncated: false,
        masked: false,
        kind: "read",
        status: "ok",
        error_code: null,
        error_message: null,
        rows: 1,
        rows_more: false,
        source: "script",
        source_path: "reports/daily.sql",
        source_line: 4,
        source_entry: null,
        txn_state: "auto-commit",
        explain_run: null,
        ...patch,
    };
}

describe("history tab keys", () => {
    it("round-trip ids", () => {
        expect(parseHistoryKey(historyKey(42))).toBe(42);
        expect(isHistoryKey(historyKey(42))).toBe(true);
    });

    it("never match scripts or tables", () => {
        expect(parseHistoryKey("history/1.sql")).toBeNull();
        expect(parseHistoryKey("/scratchpad")).toBeNull();
        expect(parseHistoryKey("/history/")).toBeNull();
        expect(parseHistoryKey("/history/01")).toBeNull();
        expect(parseHistoryKey("/history/1/x")).toBeNull();
        expect(parseTableKey(historyKey(1))).toBeNull();
    });
});

describe("days", () => {
    const now = new Date(2026, 10, 29, 9, 0);

    it("label today, yesterday and older days", () => {
        expect(dayLabel(new Date(2026, 10, 29, 0, 0), now)).toBe("Today");
        expect(dayLabel(new Date(2026, 10, 28, 23, 59), now)).toBe("Yesterday");
        expect(dayLabel(new Date(2026, 10, 23, 12), now)).toBe("Mon 23 Nov");
        expect(dayLabel(new Date(2025, 11, 31, 12), now)).toBe("Wed 31 Dec 2025");
    });

    it("count yesterday by the calendar across month starts and DST changes", () => {
        expect(dayLabel(new Date(2026, 9, 31, 22), new Date(2026, 10, 1, 1))).toBe("Yesterday");
        // 2026-03-29 and 2026-10-25 are DST changes in many zones; calendar days still hold.
        expect(dayLabel(new Date(2026, 2, 28, 23, 30), new Date(2026, 2, 29, 0, 30))).toBe("Yesterday");
        expect(dayLabel(new Date(2026, 9, 24, 23, 30), new Date(2026, 9, 25, 23, 30))).toBe("Yesterday");
    });

    it("group entries by local day, keeping their order", () => {
        const at = (d: number, h: number) => new Date(2026, 10, d, h).toISOString();
        const groups = groupByDay(
            [
                entry({ id: 4, started_at: at(29, 8) }),
                entry({ id: 3, started_at: at(29, 0) }),
                entry({ id: 2, started_at: at(28, 23) }),
                entry({ id: 1, started_at: at(20, 12) }),
            ],
            now,
        );
        expect(groups.map((g) => [g.label, g.entries.map((e) => e.id)])).toEqual([
            ["Today", [4, 3]],
            ["Yesterday", [2]],
            ["Fri 20 Nov", [1]],
        ]);
    });
});

describe("entry text", () => {
    it("previews SQL on one line", () => {
        expect(previewLine("SELECT *\n\tFROM   t\n")).toBe("SELECT * FROM t");
        const long = previewLine(`SELECT ${"x".repeat(300)}`);
        expect(long).toHaveLength(200);
        expect(long.endsWith("…")).toBe(true);
    });

    it("tags grid commits, DDL, blocked and rolled-back entries", () => {
        expect(entryTags(entry())).toEqual([]);
        expect(entryTags(entry({ source: "grid", kind: "write", txn_state: "committed" }))).toEqual(["Grid commit"]);
        expect(entryTags(entry({ kind: "ddl", status: "blocked" }))).toEqual(["DDL", "Blocked"]);
        expect(entryTags(entry({ kind: "write", txn_state: "rolled-back" }))).toEqual(["Rolled back"]);
        expect(entryTags(entry({ kind: "write", txn_state: "lost" }))).toEqual(["Rolled back"]);
        expect(entryTags(entry({ explain_run: "r1", txn_state: "rolled-back" }))).toEqual(["Explain", "Rolled back"]);
    });

    it("describe rows and durations", () => {
        expect(rowsLabel(entry({ rows: 50, rows_more: true }))).toBe("50+ rows");
        expect(rowsLabel(entry({ rows: 1 }))).toBe("1 row");
        expect(rowsLabel(entry({ kind: "write", rows: 3 }))).toBe("3 rows affected");
        expect(rowsLabel(entry({ rows: null }))).toBe("");
        expect(durationLabel(null)).toBe("");
        expect(durationLabel(12.4)).toBe("12 ms");
        expect(durationLabel(1420)).toBe("1.4 s");
        expect(durationLabel(125_000)).toBe("2 min 5 s");
    });

    it("name the source", () => {
        expect(sourceLabel(entry())).toBe("reports/daily.sql:4");
        expect(sourceLabel(entry({ source_path: "/scratchpad", source_line: 2 }))).toBe("Scratchpad:2");
        expect(sourceLabel(entry({ source: "grid", source_path: "public.users", source_line: null }))).toBe(
            "Grid commit on public.users",
        );
        expect(sourceLabel(entry({ source: "history", source_path: null }))).toBe("Run again from history");
    });

    it("find the leading keyword", () => {
        expect(leadingKeyword("update t set a = 1")).toBe("UPDATE");
        expect(leadingKeyword("-- note\n/* x */ DELETE FROM t")).toBe("DELETE");
        expect(leadingKeyword("(SELECT 1)")).toBe("statement");
    });
});

describe("actions", () => {
    it("block running grid, masked and truncated entries again", () => {
        expect(runAgainBlocker(entry())).toBeNull();
        expect(runAgainBlocker(entry({ source: "grid" }))).toMatch(/Grid commits/);
        expect(runAgainBlocker(entry({ masked: true }))).toMatch(/masked/);
        expect(runAgainBlocker(entry({ truncated: true }))).toMatch(/64 kB/);
        expect(openBlocker(entry({ source: "grid", masked: true }))).toBeNull();
        expect(openBlocker(entry({ truncated: true }))).toMatch(/64 kB/);
    });

    it("name new scripts by day", () => {
        expect(newScriptStem(new Date(2026, 0, 5, 23))).toBe("history-2026-01-05");
    });
});
