import { save as chooseSaveFile } from "@tauri-apps/plugin-dialog";
import { ChevronDown, ChevronRight, Copy, Download, GitCompareArrows, Play, Square, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";

import { ExplainGraph } from "@/components/explain/ExplainGraph";
import { ExplainInspector } from "@/components/explain/ExplainInspector";
import {
    ExplainScene,
    ExportHeader,
    HEADER_LINE,
    type Overlay,
    resolvedExplainPalette,
} from "@/components/explain/ExplainScene";
import { ExplainTable } from "@/components/explain/ExplainTable";
import { ExplainTree } from "@/components/explain/ExplainTree";
import type { TabRuntime } from "@/components/scripts/ScriptTab";
import { JsonCode } from "@/components/shell/JsonCode";
import { Dialog } from "@/components/ui/Dialog";
import { MenuButton, type MenuEntry } from "@/components/ui/Menu";
import { Segmented } from "@/components/ui/Segmented";
import { useConnectFlow } from "@/hooks/useConnectFlow";
import type { ConnectionsState } from "@/hooks/useConnections";
import { useSessionClosed } from "@/hooks/useSessionClosed";
import { useStore } from "@/hooks/useStore";
import { activeConnection } from "@/lib/connections/activeConnection";
import { ACCESS_LABELS } from "@/lib/connections/connectionFormat";
import { inspectorOwner, inspectorSlot } from "@/lib/diagrams/diagrams";
import { inflate, type Rect, type View } from "@/lib/diagrams/geometry";
import { createSqlViewer } from "@/lib/editor/sqlEditor";
import { changeText, changeTint, matchNodes, type NodeMatch, sameShape, summaryChanges } from "@/lib/explain/compare";
import {
    confirmText,
    DEFAULT_EXPLAIN_OPTIONS,
    type ExplainRun,
    type ExplainRunSummary,
    estimatesReason,
    explainFileName,
    explainKey,
    explainTitle,
    firstLine,
    newRunId,
    pendingExplains,
    setExplainTitle,
} from "@/lib/explain/explain";
import { type GraphLayout, layoutGraph, nodeAriaLabel, overlayAriaLabel } from "@/lib/explain/graph";
import {
    availableMetrics,
    formatBlocks,
    formatCost,
    formatMs,
    formatRows,
    METRIC_LABELS,
    type Metric,
    type Plan,
    parsePlan,
} from "@/lib/explain/plan";
import { planText } from "@/lib/explain/text";
import { dateTimeLabel, leadingKeyword } from "@/lib/history/history";
import { measureText, PNG_SCALE, pngDataUrl, renderPng, svgDocument } from "@/lib/image";
import { backend, errorMessage, RunFailure } from "@/lib/ipc/backend";
import type { ExplainOptions, Origin, SessionInfo } from "@/lib/ipc/bindings";
import { log } from "@/lib/shell/log";
import { tooltip } from "@/lib/shell/tooltip";

import styles from "@/components/explain/ExplainTab.module.css";
import scriptStyles from "@/components/scripts/ScriptTab.module.css";
import controls from "@/components/ui/controls.module.css";

/**
 * An explain tab: one statement's plan, from its latest saved run. The tab's own session runs the
 * explain (on PostgreSQL with Analyze, inside a transaction that is always rolled back); Re-run runs
 * it again and the tab takes the new run's key. Compare puts another saved run of the same statement
 * beside it. The plan shows as a tree, a graph, a table or the raw output, and the selected node's
 * details go to the inspector.
 */
interface ExplainTabProps {
    runId: string;
    active: boolean;
    connections: ConnectionsState;
    onRuntime: (runtime: TabRuntime) => void;
    /** A new run saved under `runId`: the tab's key follows it. */
    onRunSaved: (runId: string) => void;
    onPin: () => void;
}

type View3 = "plan" | "graph" | "table" | "raw";

/** What to explain: the statement and how. Kept so Re-run can run it again. */
interface Request {
    connectionId: string;
    sql: string;
    options: ExplainOptions;
    schema: string | null;
    origin: Origin;
}

interface Compared {
    run: ExplainRun;
    plan: Plan;
    match: NodeMatch;
    same: boolean;
}

/** Which side a selection was made on, in Compare. */
type Selection = { side: "after" | "before"; id: number } | null;

type Pending =
    | { kind: "confirm"; request: Request; runId: string }
    | { kind: "compare"; runs: ExplainRunSummary[] | null; error: string | null };

const SOURCE = "Explain";

function requestOf(run: ExplainRun): Request {
    return {
        connectionId: run.connection_id,
        sql: run.sql,
        options: run.options,
        schema: run.schema,
        origin: run.origin,
    };
}

function SqlStrip({ sql, dialect }: { sql: string; dialect: "postgres" | "sqlite" }) {
    const [open, setOpen] = useState(false);
    const host = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!open || !host.current) return;
        const view = createSqlViewer(host.current, sql, dialect);
        view.contentDOM.setAttribute("aria-label", "Explained statement");
        return () => view.destroy();
    }, [open, sql, dialect]);
    return (
        <div className={styles.statement}>
            <button
                type="button"
                className={styles.statementToggle}
                aria-expanded={open}
                onClick={() => setOpen((o) => !o)}
            >
                {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span className={styles.statementLine}>{firstLine(sql) || "(empty)"}</span>
            </button>
            {open && <div ref={host} className={styles.statementSql} />}
        </div>
    );
}

function parse(run: ExplainRun): Plan | string {
    try {
        return parsePlan(run.plan, run.engine, run.options.analyze, run.options.verbose);
    } catch (e) {
        return `The saved plan couldn't be read: ${errorMessage(e)}`;
    }
}

export function ExplainTab({ runId, active, connections, onRuntime, onRunSaved, onPin }: ExplainTabProps) {
    // `undefined` while loading, `null` once known to be gone.
    const [run, setRun] = useState<ExplainRun | null | undefined>(undefined);
    const [request, setRequest] = useState<Request | null>(() => pendingExplains.get(runId) ?? null);
    const [options, setOptions] = useState<ExplainOptions>(
        () => pendingExplains.get(runId)?.options ?? DEFAULT_EXPLAIN_OPTIONS,
    );
    const [session, setSession] = useState<SessionInfo | null>(null);
    const [running, setRunning] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [announcement, setAnnouncement] = useState("");
    const [pending, setPending] = useState<Pending | null>(null);
    const [view, setView] = useState<View3>("plan");
    const [metric, setMetric] = useState<Metric>("duration");
    const [selection, setSelection] = useState<Selection>(null);
    const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(new Set());
    const [collapsedBefore, setCollapsedBefore] = useState<ReadonlySet<number>>(new Set());
    const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
    const [hiddenBefore, setHiddenBefore] = useState<ReadonlySet<number>>(new Set());
    const [graphView, setGraphView] = useState<View | null>(null);
    const [beforeView, setBeforeView] = useState<View | null>(null);
    const [compared, setCompared] = useState<Compared | null>(null);
    const [compareMode, setCompareMode] = useState<"overlay" | "side">("overlay");
    const idBase = useId().replace(/:/g, "");
    const owner = `explain:${idBase}`;
    const slot = useStore(inspectorSlot);
    const currentOwner = useStore(inspectorOwner);

    const connectionId = request?.connectionId ?? run?.connection_id ?? null;
    const connection = connectionId ? connections.index.connections.get(connectionId) : undefined;
    const connectFlow = useConnectFlow(connections.persistentSecrets, setProblem);

    const parsed = useMemo(() => (run ? parse(run) : null), [run]);
    const plan = parsed && typeof parsed !== "string" ? parsed : null;
    const metrics = plan ? availableMetrics(plan) : [];
    const shownMetric: Metric = metrics.includes(metric) ? metric : (metrics[0] ?? "rows");

    // ---- Loading ----

    // biome-ignore lint/correctness/useExhaustiveDependencies: loads once per mount; later runs come from this tab
    useEffect(() => {
        const queued = pendingExplains.get(runId);
        if (queued) {
            pendingExplains.delete(runId);
            setRun(null);
            void start(queued, runId);
            return;
        }
        let cancelled = false;
        backend
            .getExplainRun(runId)
            .then((saved) => {
                if (cancelled) return;
                // A run this tab started meanwhile wins (React runs this effect twice in development).
                setRun((current) => current ?? saved);
                if (saved) {
                    setRequest(requestOf(saved));
                    setOptions(saved.options);
                }
            })
            .catch((e) => !cancelled && setProblem(errorMessage(e)));
        return () => {
            cancelled = true;
        };
    }, []);

    useEffect(() => {
        if (active && connectionId) activeConnection.set(connectionId);
    }, [active, connectionId]);

    // Restored tabs learn their title from the saved run.
    const origin = request?.origin ?? run?.origin ?? null;
    useEffect(() => {
        if (origin) setExplainTitle(explainKey(runId), explainTitle(origin));
    }, [origin, runId]);

    // ---- Running ----

    const ensureSession = async (): Promise<SessionInfo | null> => {
        if (session) return session;
        if (!connection) {
            setProblem("This plan's connection was removed.");
            return null;
        }
        const opened = await connectFlow.connect(connection);
        if (!opened) return null;
        setSession(opened);
        void connections.reload();
        return opened;
    };

    const execute = async (req: Request, id: string, chosen: ExplainOptions) => {
        const current = await ensureSession();
        if (!current) return;
        setRunning(true);
        setProblem(null);
        try {
            if (current.engine === "postgres") {
                await backend.setSessionSchema(current.id, req.schema?.trim() || null);
            }
            const analyzed = current.engine === "postgres" && chosen.analyze;
            if (analyzed) log({ kind: "transaction", source: SOURCE, text: "BEGIN (explain)" });
            const result = await backend.explainStatement(current.id, {
                id,
                sql: req.sql,
                options: chosen,
                schema: req.schema,
                origin: req.origin,
            });
            if (analyzed) log({ kind: "transaction", source: SOURCE, text: "ROLLBACK (explain)" });
            setRun(result.run);
            setRequest({ ...req, options: chosen });
            setNotice(
                result.analyze_blocked
                    ? estimatesReason(leadingKeyword(req.sql), result.analyze_blocked, current.access_level)
                    : null,
            );
            setSelection(null);
            setHidden(new Set());
            setCollapsed(new Set());
            setGraphView(null);
            log({
                kind: "statement",
                source: SOURCE,
                text: `EXPLAIN ${firstLine(req.sql)}`,
                detail: `${Math.round(result.run.duration_ms ?? 0)} ms${result.run.options.analyze ? ", rolled back" : ""}`,
            });
            if (id !== runId) onRunSaved(id);
            setAnnouncement("Plan ready");
        } catch (e) {
            if (current.engine === "postgres" && chosen.analyze) {
                log({ kind: "transaction", source: SOURCE, text: "ROLLBACK (explain)" });
            }
            const error = e instanceof RunFailure ? e.error : null;
            const message = error ? (error.kind === "query" ? error.error.message : error.message) : errorMessage(e);
            setProblem(message);
            log({ kind: "error", source: SOURCE, text: `${message} — EXPLAIN ${firstLine(req.sql)}` });
        } finally {
            setRunning(false);
        }
    };

    /** Checks the statement, asks before Analyze runs a write, then explains. */
    const start = async (req: Request, id: string) => {
        const target = connections.index.connections.get(req.connectionId);
        if (!target) {
            setRequest(req);
            setProblem("This plan's connection was removed.");
            return;
        }
        setRequest(req);
        const check = await backend.checkExplain(req.sql, target.engine, target.access_level);
        if (check.refused) {
            setProblem(`Can't explain this statement: ${check.refused}.`);
            return;
        }
        if (target.engine === "postgres" && req.options.analyze && check.kind !== "read" && check.analyze_allowed) {
            setPending({ kind: "confirm", request: req, runId: id });
            return;
        }
        await execute(req, id, req.options);
    };

    const rerun = () => {
        if (!request || running) return;
        onPin();
        void start({ ...request, options }, newRunId());
    };
    const rerunRef = useRef(rerun);
    rerunRef.current = rerun;

    const cancel = () => {
        if (session) void backend.cancelStatement(session.id).catch((e) => setProblem(errorMessage(e)));
    };

    useSessionClosed(session, connections.sessions, () => setSession(null));

    const sessionId = session?.id ?? null;
    useEffect(() => {
        onRuntime({
            connectionId,
            sessionId,
            inTransaction: false,
            flush: async () => {},
            reloadFromDisk: async () => {},
        });
    }, [connectionId, sessionId, onRuntime]);

    const sessionRef = useRef(session);
    sessionRef.current = session;
    useEffect(
        () => () => {
            if (sessionRef.current) void backend.disconnect(sessionRef.current.id).catch(() => {});
            if (inspectorOwner.get() === owner) inspectorOwner.set(null);
        },
        [owner],
    );

    // ⌘⏎ re-runs while this tab is showing.
    useEffect(() => {
        if (!active) return;
        const onKey = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !document.querySelector("dialog[open]")) {
                e.preventDefault();
                rerunRef.current();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [active]);

    // The inspector shows this tab's node while it is the active tab.
    useEffect(() => {
        if (active) inspectorOwner.set(owner);
        else if (inspectorOwner.get() === owner) inspectorOwner.set(null);
    }, [active, owner]);

    // ---- Compare ----

    const openCompare = async () => {
        if (!run) return;
        setPending({ kind: "compare", runs: null, error: null });
        try {
            const runs = await backend.explainRunsLike(run.id);
            setPending({ kind: "compare", runs, error: null });
        } catch (e) {
            setPending({ kind: "compare", runs: [], error: errorMessage(e) });
        }
    };

    const pickCompare = async (id: string) => {
        setPending(null);
        if (!plan) return;
        try {
            const other = await backend.getExplainRun(id);
            if (!other) return setProblem("That run is no longer saved.");
            const otherPlan = parse(other);
            if (typeof otherPlan === "string") return setProblem(otherPlan);
            onPin();
            setCompared({
                run: other,
                plan: otherPlan,
                match: matchNodes(otherPlan, plan),
                same: sameShape(otherPlan, plan),
            });
            setCollapsedBefore(new Set());
            setHiddenBefore(new Set());
            setBeforeView(null);
            setCompareMode("overlay");
        } catch (e) {
            setProblem(errorMessage(e));
        }
    };

    // The comparison refers to the shown run; a new run ends it.
    const comparedFor = useRef<string | null>(null);
    useEffect(() => {
        if (!run || comparedFor.current === run.id) return;
        if (comparedFor.current !== null) setCompared(null);
        comparedFor.current = run.id;
    }, [run]);

    // ---- Selection ----

    const afterId =
        selection === null
            ? null
            : selection.side === "after"
              ? selection.id
              : (compared?.match.forward.get(selection.id) ?? null);
    const beforeId =
        selection === null || !compared
            ? null
            : selection.side === "before"
              ? selection.id
              : (compared.match.back.get(selection.id) ?? null);

    const selectAfter = useCallback((id: number) => setSelection({ side: "after", id }), []);
    const selectBefore = useCallback((id: number) => setSelection({ side: "before", id }), []);
    const toggle = (set: ReadonlySet<number>, id: number) => {
        const next = new Set(set);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
    };

    // ---- Derived views ----

    const layout = useMemo(() => (plan ? layoutGraph(plan, hidden) : null), [plan, hidden]);
    const beforeHidden = compared?.same ? hidden : hiddenBefore;
    const beforeLayout = useMemo(
        () => (compared ? layoutGraph(compared.plan, beforeHidden) : null),
        [compared, beforeHidden],
    );
    const overlay: Overlay | null = compared?.same ? { before: compared.plan, match: compared.match } : null;
    const unmatchedAfter = useMemo(
        () =>
            compared && !compared.same && plan
                ? new Set(plan.nodes.filter((n) => !compared.match.back.has(n.id)).map((n) => n.id))
                : null,
        [compared, plan],
    );
    const unmatchedBefore = useMemo(
        () =>
            compared && !compared.same
                ? new Set(compared.plan.nodes.filter((n) => !compared.match.forward.has(n.id)).map((n) => n.id))
                : null,
        [compared],
    );
    const ariaAfter = useMemo(() => {
        const labels = new Map<number, string>();
        if (!plan) return labels;
        for (const n of plan.nodes) {
            const b = overlay ? overlay.before.nodes[overlay.match.back.get(n.id) ?? -1] : undefined;
            labels.set(n.id, overlay && b ? overlayAriaLabel(overlay.before, b, plan, n) : nodeAriaLabel(plan, n));
        }
        return labels;
    }, [plan, overlay]);
    const ariaBefore = useMemo(() => {
        const labels = new Map<number, string>();
        if (compared) for (const n of compared.plan.nodes) labels.set(n.id, nodeAriaLabel(compared.plan, n));
        return labels;
    }, [compared]);

    const connectionName = (id: string) => connections.index.connections.get(id)?.name ?? "Removed connection";
    const runLabel = (r: ExplainRun) =>
        `${connectionName(r.connection_id)} · ${dateTimeLabel(r.started_at)}${r.execution_ms !== null ? ` · ${formatMs(r.execution_ms)}` : ""}`;
    const runSummary = (r: ExplainRun) =>
        [
            connectionName(r.connection_id),
            dateTimeLabel(r.started_at),
            r.planning_ms !== null ? `planning ${formatMs(r.planning_ms)}` : "",
            r.execution_ms !== null
                ? `execution ${formatMs(r.execution_ms)}`
                : r.options.analyze
                  ? ""
                  : "estimates only",
        ]
            .filter(Boolean)
            .join(" · ");

    // ---- Export ----

    const exportText = async (kind: "json" | "text") => {
        if (!run || !plan) return;
        const extension = kind === "json" ? "json" : "txt";
        const path = await chooseSaveFile({
            defaultPath: explainFileName(run, extension),
            filters: [{ name: kind === "json" ? "JSON plan" : "Text plan", extensions: [extension] }],
        });
        if (!path) return;
        try {
            const body = kind === "json" ? `${JSON.stringify(JSON.parse(run.plan), null, 2)}\n` : planText(plan);
            await backend.writeTextFile(path, body);
            setAnnouncement(`Exported the plan as ${kind === "json" ? "JSON" : "text"}`);
        } catch (e) {
            setProblem(errorMessage(e));
        }
    };

    /** The graph (or both graphs in a side-by-side Compare) as one SVG scene, with a header. */
    const imageScene = (): { markup: string; area: Rect; background: string } | null => {
        if (!plan || !layout?.bounds || !run) return null;
        const palette = resolvedExplainPalette();
        const header = [firstLine(run.sql)];
        const parts: { plan: Plan; layout: GraphLayout; overlay: Overlay | null; dx: number }[] = [];
        if (compared && beforeLayout?.bounds && (compareMode === "side" || !compared.same)) {
            header.push(`This run: ${runSummary(run)}`, `Compared with: ${runSummary(compared.run)}`);
            const gap = 96;
            parts.push({ plan, layout, overlay: null, dx: 0 });
            parts.push({
                plan: compared.plan,
                layout: beforeLayout,
                overlay: null,
                dx: layout.bounds.x + layout.bounds.width + gap - beforeLayout.bounds.x,
            });
        } else if (compared && overlay) {
            header.push(`This run: ${runSummary(run)}`, `Compared with: ${runSummary(compared.run)}`);
            parts.push({ plan, layout, overlay, dx: 0 });
        } else {
            header.push(runSummary(run));
            parts.push({ plan, layout, overlay: null, dx: 0 });
        }
        const bounds = parts
            .map((p) => ({ ...(p.layout.bounds as Rect), x: (p.layout.bounds as Rect).x + p.dx }))
            .reduce((a, b) => {
                const x = Math.min(a.x, b.x);
                const y = Math.min(a.y, b.y);
                return {
                    x,
                    y,
                    width: Math.max(a.x + a.width, b.x + b.width) - x,
                    height: Math.max(a.y + a.height, b.y + b.height) - y,
                };
            });
        const headerHeight = 24 + header.length * HEADER_LINE;
        const inflated = inflate(bounds, 24);
        const area = {
            x: inflated.x,
            y: inflated.y - headerHeight,
            width: Math.max(inflated.width, 640),
            height: inflated.height + headerHeight,
        };
        const markup = renderToStaticMarkup(
            <>
                <ExportHeader area={area} lines={header} palette={palette} />
                {parts.map((p, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: one or two graphs, in order
                    <g key={i} transform={`translate(${p.dx} 0)`}>
                        <ExplainScene
                            plan={p.plan}
                            layout={p.layout}
                            metric={shownMetric}
                            palette={palette}
                            measure={measureText}
                            overlay={p.overlay}
                        />
                    </g>
                ))}
            </>,
        );
        return { markup, area, background: palette.bg };
    };

    const exportImage = async (kind: "png" | "svg" | "copy") => {
        if (!run) return;
        const scene = imageScene();
        if (!scene) return;
        const title = explainTitle(run.origin);
        const comparing = compared !== null;
        try {
            if (kind === "svg") {
                const path = await chooseSaveFile({
                    defaultPath: explainFileName(run, "svg", comparing),
                    filters: [{ name: "SVG image", extensions: ["svg"] }],
                });
                if (path) {
                    await backend.writeTextFile(
                        path,
                        await svgDocument(scene.markup, scene.area, scene.background, title),
                    );
                    setAnnouncement("Exported the graph as SVG");
                }
                return;
            }
            const path =
                kind === "png"
                    ? await chooseSaveFile({
                          defaultPath: explainFileName(run, "png", comparing),
                          filters: [{ name: "PNG image", extensions: ["png"] }],
                      })
                    : null;
            if (kind === "png" && !path) return;
            setNotice("Drawing the image…");
            const { png: bytes, scale } = await renderPng(scene.markup, scene.area, scene.background, title, (done) =>
                setNotice(`Drawing the image… ${Math.round(done * 100)}%`),
            );
            const png = await pngDataUrl(bytes);
            if (path) await backend.writePngFile(path, png);
            else await backend.copyPng(png);
            setNotice(
                scale < PNG_SCALE
                    ? `The graph is very large, so the image was drawn at ${scale.toFixed(2)}x instead of ${PNG_SCALE}x.`
                    : null,
            );
            setAnnouncement(path ? "Exported the graph as PNG" : "Copied the graph as an image");
        } catch (e) {
            setNotice(null);
            setProblem(errorMessage(e));
        }
    };

    const graphOnly = view === "graph" ? undefined : "Switch to the Graph view to export an image";
    const exportEntries: MenuEntry[] = [
        { label: "JSON plan…", onSelect: () => void exportText("json") },
        { label: "Text plan…", onSelect: () => void exportText("text") },
        "separator",
        {
            label: "PNG image…",
            hint: graphOnly ? "Graph view" : undefined,
            disabled: !!graphOnly,
            onSelect: () => void exportImage("png"),
        },
        {
            label: "SVG image…",
            hint: graphOnly ? "Graph view" : undefined,
            disabled: !!graphOnly,
            onSelect: () => void exportImage("svg"),
        },
        {
            label: "Copy as image",
            hint: graphOnly ? "Graph view" : undefined,
            disabled: !!graphOnly,
            onSelect: () => void exportImage("copy"),
        },
    ];

    // ---- Rendering ----

    const dialect = run?.engine === "sqlite" || connection?.engine === "sqlite" ? "sqlite" : "postgres";
    const postgres = dialect === "postgres";
    const viewOptions: { value: View3; label: string }[] = postgres
        ? [
              { value: "plan", label: "Plan" },
              { value: "graph", label: "Graph" },
              { value: "table", label: "Table" },
              { value: "raw", label: "Raw" },
          ]
        : [
              { value: "plan", label: "Plan" },
              { value: "graph", label: "Graph" },
              { value: "raw", label: "Raw" },
          ];
    const shownView: View3 = viewOptions.some((o) => o.value === view) ? view : "plan";

    const toolbar = (
        <div className={scriptStyles.toolbar} role="toolbar" aria-label="Explain">
            <button
                type="button"
                className={controls.primary}
                disabled={running || !request}
                onClick={rerun}
                {...tooltip(run ? "Re-run" : "Explain", { shortcut: "⌘⏎" })}
            >
                <Play size={12} />
                {run ? "Re-run" : "Explain"}
            </button>
            <button type="button" className={controls.button} disabled={!running} onClick={cancel}>
                <Square size={11} />
                Stop
            </button>
            {connection && (
                <span className={styles.connection}>
                    {connection.name}{" "}
                    <span className={controls.badge} data-level={connection.access_level}>
                        {ACCESS_LABELS[connection.access_level]}
                    </span>
                </span>
            )}
            {postgres && (
                <>
                    <span className={scriptStyles.divider} />
                    <label
                        className={styles.check}
                        {...tooltip("Run the statement (rolled back) for actual times and rows")}
                    >
                        <input
                            type="checkbox"
                            checked={options.analyze}
                            onChange={(e) => setOptions((o) => ({ ...o, analyze: e.target.checked }))}
                        />
                        Analyze
                    </label>
                    <label className={styles.check} {...tooltip("Output columns and schema-qualified names")}>
                        <input
                            type="checkbox"
                            checked={options.verbose}
                            onChange={(e) => setOptions((o) => ({ ...o, verbose: e.target.checked }))}
                        />
                        Verbose
                    </label>
                </>
            )}
            <span className={scriptStyles.divider} />
            <Segmented label="View" value={shownView} options={viewOptions} onChange={setView} />
            {plan && metrics.length > 0 && (shownView === "plan" || shownView === "graph") && (
                <>
                    <span className={styles.toolbarLabel} id={`${idBase}-highlight`}>
                        Highlight
                    </span>
                    <Segmented
                        labelledBy={`${idBase}-highlight`}
                        value={shownMetric}
                        options={metrics.map((m) => ({ value: m, label: METRIC_LABELS[m] }))}
                        onChange={setMetric}
                    />
                </>
            )}
            <span className={scriptStyles.spacer} />
            {compared ? (
                <button type="button" className={controls.button} onClick={() => setCompared(null)}>
                    <X size={12} />
                    Close compare
                </button>
            ) : (
                <button
                    type="button"
                    className={controls.button}
                    disabled={!run || running}
                    onClick={() => void openCompare()}
                    {...tooltip("Compare with another run of this statement")}
                >
                    <GitCompareArrows size={12} />
                    Compare
                </button>
            )}
            <MenuButton label="Export" entries={exportEntries} align="end" className={controls.button}>
                <Download size={12} />
                Export
            </MenuButton>
        </div>
    );

    const summary = plan && run && (
        <section className={styles.summary} aria-label="Summary">
            {compared ? (
                <dl className={styles.figures}>
                    {summaryChanges(compared.plan, plan).map((s) => {
                        const tint = changeTint(s.change);
                        return (
                            <div key={s.label}>
                                <dt>{s.label}</dt>
                                <dd data-change={tint.direction}>
                                    {tint.arrow && <span aria-hidden="true">{tint.arrow} </span>}
                                    {changeText(s.metric, s.change)}
                                </dd>
                            </div>
                        );
                    })}
                </dl>
            ) : plan.engine === "sqlite" ? (
                <p className={styles.muted}>SQLite's query plan: the steps it takes, without timings or costs.</p>
            ) : (
                <dl className={styles.figures}>
                    {plan.planningMs !== null && (
                        <div>
                            <dt>Planning</dt>
                            <dd>{formatMs(plan.planningMs)}</dd>
                        </div>
                    )}
                    {plan.executionMs !== null && (
                        <div>
                            <dt>Execution</dt>
                            <dd>{formatMs(plan.executionMs)}</dd>
                        </div>
                    )}
                    {plan.rows !== null && (
                        <div>
                            <dt>Rows</dt>
                            <dd>{formatRows(plan.rows)}</dd>
                        </div>
                    )}
                    {plan.buffers && (
                        <div>
                            <dt>Shared buffers</dt>
                            <dd>
                                {formatBlocks(plan.buffers.hit)} hit, {formatBlocks(plan.buffers.read)} read
                            </dd>
                        </div>
                    )}
                    {!plan.analyzed && plan.nodes[0]?.totalCost != null && (
                        <div>
                            <dt>Cost</dt>
                            <dd>{formatCost(plan.nodes[0].totalCost)}</dd>
                        </div>
                    )}
                    {plan.triggers.map((t) => (
                        <div key={t.name}>
                            <dt>Trigger {t.name}</dt>
                            <dd>
                                {formatMs(t.timeMs)}, {t.calls ?? 0} {t.calls === 1 ? "call" : "calls"}
                            </dd>
                        </div>
                    ))}
                    {plan.jit && (
                        <div>
                            <dt>JIT</dt>
                            <dd>
                                {plan.jit.functions ?? 0} functions, {formatMs(plan.jit.totalMs)}
                            </dd>
                        </div>
                    )}
                </dl>
            )}
            <p className={styles.runNote}>
                {plan.engine === "postgres" &&
                    (plan.analyzed ? "Ran and rolled back. " : "Estimates only: the statement didn't run. ")}
                {compared ? `This run: ${runLabel(run)}. Compared with: ${runLabel(compared.run)}.` : runLabel(run)}
            </p>
        </section>
    );

    const treeLabel = `Plan of ${firstLine(run?.sql ?? "")}`;
    const renderPlan = () => {
        if (!plan) return null;
        if (compared?.same) {
            return (
                <ExplainTree
                    label={treeLabel}
                    plan={plan}
                    metric={shownMetric}
                    selected={afterId}
                    onSelect={selectAfter}
                    collapsed={collapsed}
                    onToggle={(id) => setCollapsed((s) => toggle(s, id))}
                    compare={{ kind: "aligned", before: compared.plan }}
                    idPrefix={`${idBase}-tree`}
                />
            );
        }
        if (compared) {
            return (
                <div className={styles.sides}>
                    <section aria-label={`This run, ${runLabel(run as ExplainRun)}`}>
                        <p className={styles.sideLabel}>This run · {runLabel(run as ExplainRun)}</p>
                        <p className={styles.muted}>The plans differ in shape, so their rows don't line up.</p>
                        <ExplainTree
                            label={`${treeLabel}, this run`}
                            plan={plan}
                            metric={shownMetric}
                            selected={afterId}
                            onSelect={selectAfter}
                            collapsed={collapsed}
                            onToggle={(id) => setCollapsed((s) => toggle(s, id))}
                            compare={{ kind: "unmatched", unmatched: unmatchedAfter ?? new Set() }}
                            idPrefix={`${idBase}-tree`}
                        />
                    </section>
                    <section aria-label={`Compared run, ${runLabel(compared.run)}`}>
                        <p className={styles.sideLabel}>Compared · {runLabel(compared.run)}</p>
                        <p className={styles.muted}>&nbsp;</p>
                        <ExplainTree
                            label={`${treeLabel}, compared run`}
                            plan={compared.plan}
                            metric={shownMetric}
                            selected={beforeId}
                            onSelect={selectBefore}
                            collapsed={collapsedBefore}
                            onToggle={(id) => setCollapsedBefore((s) => toggle(s, id))}
                            compare={{ kind: "unmatched", unmatched: unmatchedBefore ?? new Set() }}
                            idPrefix={`${idBase}-tree-before`}
                        />
                    </section>
                </div>
            );
        }
        return (
            <ExplainTree
                label={treeLabel}
                plan={plan}
                metric={shownMetric}
                selected={afterId}
                onSelect={selectAfter}
                collapsed={collapsed}
                onToggle={(id) => setCollapsed((s) => toggle(s, id))}
                idPrefix={`${idBase}-tree`}
            />
        );
    };

    const graphLabel = (p: Plan, which: string) =>
        `Plan graph${which}, ${p.nodes.length} ${p.nodes.length === 1 ? "node" : "nodes"}. Arrow keys move between nodes, Shift+Enter hides or shows a subtree.`;
    const renderGraph = () => {
        if (!plan || !layout) return null;
        if (compared && beforeLayout && (compareMode === "side" || !compared.same)) {
            const linked = compared.same;
            return (
                <div className={styles.sides}>
                    <section aria-label="This run">
                        <p className={styles.sideLabel}>This run · {runLabel(run as ExplainRun)}</p>
                        <ExplainGraph
                            label={graphLabel(plan, ", this run")}
                            plan={plan}
                            layout={layout}
                            metric={shownMetric}
                            unmatched={unmatchedAfter}
                            ariaLabels={ariaAfter}
                            hidden={hidden}
                            selected={afterId}
                            onSelect={selectAfter}
                            onToggleHidden={(id) => setHidden((s) => toggle(s, id))}
                            view={graphView}
                            onView={setGraphView}
                            idPrefix={`${idBase}-graph`}
                        />
                    </section>
                    <section aria-label="Compared run">
                        <p className={styles.sideLabel}>Compared · {runLabel(compared.run)}</p>
                        <ExplainGraph
                            label={graphLabel(compared.plan, ", compared run")}
                            plan={compared.plan}
                            layout={beforeLayout}
                            metric={shownMetric}
                            unmatched={unmatchedBefore}
                            ariaLabels={ariaBefore}
                            hidden={beforeHidden}
                            selected={beforeId}
                            onSelect={selectBefore}
                            onToggleHidden={(id) =>
                                linked ? setHidden((s) => toggle(s, id)) : setHiddenBefore((s) => toggle(s, id))
                            }
                            view={linked ? graphView : beforeView}
                            onView={linked ? setGraphView : setBeforeView}
                            idPrefix={`${idBase}-graph-before`}
                        />
                    </section>
                </div>
            );
        }
        return (
            <ExplainGraph
                label={graphLabel(plan, compared ? ", compared overlay" : "")}
                plan={plan}
                layout={layout}
                metric={shownMetric}
                overlay={overlay}
                ariaLabels={ariaAfter}
                hidden={hidden}
                selected={afterId}
                onSelect={selectAfter}
                onToggleHidden={(id) => setHidden((s) => toggle(s, id))}
                view={graphView}
                onView={setGraphView}
                idPrefix={`${idBase}-graph`}
            />
        );
    };

    const renderRaw = () => {
        if (!run) return null;
        if (run.engine === "sqlite") {
            let rows: { id: number; parent: number; detail: string }[] = [];
            try {
                rows = JSON.parse(run.plan);
            } catch {
                rows = [];
            }
            return (
                <table className={styles.table} aria-label="EXPLAIN QUERY PLAN rows">
                    <thead>
                        <tr>
                            <th scope="col">id</th>
                            <th scope="col">parent</th>
                            <th scope="col">detail</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((r) => (
                            <tr key={r.id}>
                                <td>{r.id}</td>
                                <td>{r.parent}</td>
                                <td className={styles.labelCell}>{r.detail}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            );
        }
        let pretty = run.plan;
        try {
            pretty = JSON.stringify(JSON.parse(run.plan), null, 2);
        } catch {
            // Shown as stored.
        }
        return (
            <div className={styles.raw}>
                <div className={styles.rawBar}>
                    <span className={styles.muted}>The JSON as PostgreSQL returned it</span>
                    <button
                        type="button"
                        className={controls.ghost}
                        onClick={() =>
                            void navigator.clipboard
                                .writeText(pretty)
                                .then(() => setAnnouncement("Plan copied"))
                                .catch((e) => setProblem(errorMessage(e)))
                        }
                    >
                        <Copy size={13} />
                        Copy
                    </button>
                </div>
                <JsonCode text={pretty} baseline={null} label="Raw plan JSON" />
            </div>
        );
    };

    const afterNode = plan && afterId !== null ? (plan.nodes[afterId] ?? null) : null;
    const beforeNode = compared && beforeId !== null ? (compared.plan.nodes[beforeId] ?? null) : null;
    const inspector =
        active && slot && currentOwner === owner && plan
            ? createPortal(
                  compared && !afterNode && beforeNode ? (
                      // A node only the compared run has.
                      <ExplainInspector plan={compared.plan} node={beforeNode} compare={null} label="Compared" />
                  ) : (
                      <ExplainInspector
                          plan={plan}
                          node={afterNode}
                          compare={compared ? { plan: compared.plan, node: beforeNode, label: "Compared" } : null}
                          label="This run"
                      />
                  ),
                  slot,
              )
            : null;

    const body = () => {
        if (run === undefined && !problem) return <p className={styles.gone}>Loading…</p>;
        if (run === null && !request) return <p className={styles.gone}>This plan is no longer saved.</p>;
        if (parsed && typeof parsed === "string") return <p className={styles.gone}>{parsed}</p>;
        if (!plan) {
            return running ? (
                <p className={styles.gone}>Explaining…</p>
            ) : (
                <p className={styles.gone}>{problem ? "" : "Not explained yet. Use Explain to run it."}</p>
            );
        }
        return (
            <>
                {summary}
                {compared?.same && shownView === "graph" && (
                    <div className={styles.compareBar}>
                        <Segmented
                            label="Compare layout"
                            value={compareMode}
                            options={[
                                { value: "overlay", label: "Overlay" },
                                { value: "side", label: "Side by side" },
                            ]}
                            onChange={setCompareMode}
                        />
                        {compareMode === "overlay" && (
                            <span className={styles.muted}>
                                Each box shows the compared run → this run. ▲ worse, ▼ better in{" "}
                                {METRIC_LABELS[shownMetric].toLowerCase()}.
                            </span>
                        )}
                    </div>
                )}
                {compared && shownView === "table" && (
                    <p className={styles.muted}>Compare shows in the Plan and Graph views; this is this run's table.</p>
                )}
                <div className={styles.view} data-view={shownView}>
                    {shownView === "plan" && renderPlan()}
                    {shownView === "graph" && renderGraph()}
                    {shownView === "table" && (
                        <ExplainTable label={treeLabel} plan={plan} selected={afterId} onSelect={selectAfter} />
                    )}
                    {shownView === "raw" && renderRaw()}
                </div>
            </>
        );
    };

    return (
        <div className={scriptStyles.tab} hidden={!active}>
            {toolbar}
            {problem && (
                <div className={scriptStyles.problem} role="alert">
                    <span>{problem}</span>
                    <button type="button" className={controls.ghost} onClick={() => setProblem(null)}>
                        Dismiss
                    </button>
                </div>
            )}
            {notice && (
                <div className={styles.notice} role="status">
                    {notice}
                </div>
            )}
            <span className="visually-hidden" aria-live="polite">
                {announcement}
            </span>
            {(run || request) && <SqlStrip sql={run?.sql ?? request?.sql ?? ""} dialect={dialect} />}
            <div className={styles.body}>{body()}</div>
            {inspector}
            {connectFlow.prompt}

            {pending?.kind === "confirm" && (
                <Dialog
                    title={`Explain analyze this ${leadingKeyword(pending.request.sql)}?`}
                    onClose={() => setPending(null)}
                    onSubmit={() => {
                        const p = pending;
                        setPending(null);
                        void execute(p.request, p.runId, p.request.options);
                    }}
                    footer={
                        <>
                            <button type="button" className={controls.button} onClick={() => setPending(null)}>
                                Cancel
                            </button>
                            <button
                                type="button"
                                className={controls.button}
                                onClick={() => {
                                    const p = pending;
                                    setPending(null);
                                    setOptions((o) => ({ ...o, analyze: false }));
                                    void execute(p.request, p.runId, { ...p.request.options, analyze: false });
                                }}
                            >
                                Estimates only
                            </button>
                            <button type="submit" className={controls.primary}>
                                Run and roll back
                            </button>
                        </>
                    }
                >
                    <p className={scriptStyles.note}>
                        {confirmText(
                            leadingKeyword(pending.request.sql),
                            connection?.name ?? "this connection",
                            connection?.access_level ?? "",
                        )}
                    </p>
                </Dialog>
            )}

            {pending?.kind === "compare" && (
                <Dialog
                    title="Compare with another run"
                    width={520}
                    onClose={() => setPending(null)}
                    footer={
                        <button type="button" className={controls.button} onClick={() => setPending(null)}>
                            Cancel
                        </button>
                    }
                >
                    {pending.error && (
                        <p className={controls.error} role="alert">
                            {pending.error}
                        </p>
                    )}
                    {pending.runs === null ? (
                        <p className={scriptStyles.note}>Loading…</p>
                    ) : pending.runs.length === 0 ? (
                        <p className={scriptStyles.note}>
                            No other saved runs of this statement yet. Re-run it, or explain it on another connection.
                        </p>
                    ) : (
                        <ul className={styles.pickList} aria-label="Saved runs of this statement">
                            {pending.runs.map((r) => (
                                <li key={r.id}>
                                    <button
                                        type="button"
                                        className={styles.pick}
                                        onClick={() => void pickCompare(r.id)}
                                    >
                                        <span className={styles.pickName}>{connectionName(r.connection_id)}</span>
                                        <span>{dateTimeLabel(r.started_at)}</span>
                                        <span className={styles.muted}>
                                            {r.execution_ms !== null
                                                ? `execution ${formatMs(r.execution_ms)}`
                                                : r.options.analyze
                                                  ? ""
                                                  : "estimates only"}
                                        </span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                </Dialog>
            )}
        </div>
    );
}
