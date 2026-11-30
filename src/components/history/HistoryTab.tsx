import { save as chooseSaveFile } from "@tauri-apps/plugin-dialog";
import { Copy, FilePlus, Play, ScanSearch, Square, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { HistoryList } from "@/components/history/HistoryList";
import { useHistoryMenu } from "@/components/history/useHistoryActions";
import { ResultBlock } from "@/components/scripts/ResultBlock";
import type { TabRuntime } from "@/components/scripts/ScriptTab";
import { CommitDialog } from "@/components/ui/CommitDialog";
import { Dialog } from "@/components/ui/Dialog";
import { useConnectFlow } from "@/hooks/useConnectFlow";
import type { ConnectionsState } from "@/hooks/useConnections";
import { useSessionClosed } from "@/hooks/useSessionClosed";
import { useStore } from "@/hooks/useStore";
import { activeConnection } from "@/lib/connections/activeConnection";
import { ACCESS_LABELS, plural } from "@/lib/connections/connectionFormat";
import { folderPath } from "@/lib/connections/connectionTree";
import { createSqlViewer } from "@/lib/editor/sqlEditor";
import { DEFAULT_EXPLAIN_OPTIONS, openExplainRun, requestExplain } from "@/lib/explain/explain";
import { copyEntrySql, openInNewScript, removeEntry, runAgainRequest } from "@/lib/history/actions";
import {
    dateTimeLabel,
    durationLabel,
    entryTags,
    type HistoryEntry,
    historyVersion,
    leadingKeyword,
    openBlocker,
    rowsLabel,
    runAgainBlocker,
    STATUS_LABELS,
    sourceLabel,
    TRANSACTION_LABELS,
    toEntry,
} from "@/lib/history/history";
import { backend, errorMessage, RunFailure, type Settings } from "@/lib/ipc/backend";
import type { SessionInfo, TransactionStatement } from "@/lib/ipc/bindings";
import { createResultStore, dropResult, type ExportFormat, putResult, type ResultActions } from "@/lib/scripts/results";
import { isScratchpad } from "@/lib/scripts/scratchpad";
import { log } from "@/lib/shell/log";
import { tooltip } from "@/lib/shell/tooltip";

import styles from "@/components/history/HistoryTab.module.css";
import scriptStyles from "@/components/scripts/ScriptTab.module.css";
import controls from "@/components/ui/controls.module.css";

/**
 * A history entry's tab: the full SQL, its run details and other runs of the same statement. Run
 * again opens the tab's own session on the entry's connection (asking first for writes and DDL) and
 * shows the result below; the session follows the connection's transaction mode.
 */
interface HistoryTabProps {
    id: number;
    active: boolean;
    connections: ConnectionsState;
    settings: Settings;
    onRuntime: (runtime: TabRuntime) => void;
    onOpenEntry: (entry: HistoryEntry, preview: boolean) => void;
    onOpenScript: (path: string) => void;
}

const SOURCE = "History";
const RELOAD_MS = 300;
const RESULT_ID = "run";

type Pending =
    | { kind: "confirm-run" }
    | { kind: "confirm-commit"; statements: TransactionStatement[] }
    | { kind: "lost"; message: string };

function SqlView({ text, dialect }: { text: string; dialect: "postgres" | "sqlite" }) {
    const hostRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!hostRef.current) return;
        const view = createSqlViewer(hostRef.current, text, dialect);
        view.contentDOM.setAttribute("aria-label", "SQL");
        return () => view.destroy();
    }, [text, dialect]);
    return <div ref={hostRef} className={styles.sql} />;
}

export function HistoryTab({
    id,
    active,
    connections,
    settings,
    onRuntime,
    onOpenEntry,
    onOpenScript,
}: HistoryTabProps) {
    // `undefined` while loading, `null` once it is gone.
    const [entry, setEntry] = useState<HistoryEntry | null | undefined>(undefined);
    const [others, setOthers] = useState<HistoryEntry[]>([]);
    const [problem, setProblem] = useState<string | null>(null);
    const [announcement, setAnnouncement] = useState("");
    const [session, setSession] = useState<SessionInfo | null>(null);
    const [txOpen, setTxOpen] = useState(false);
    const [running, setRunning] = useState(false);
    const [hasResult, setHasResult] = useState(false);
    const [pending, setPending] = useState<Pending | null>(null);
    // For Explain entries: whether their saved plan is still there.
    const [planSaved, setPlanSaved] = useState(false);
    const results = useMemo(createResultStore, []);
    const runCount = useRef(0);
    const version = useStore(historyVersion);

    const connection = entry ? connections.index.connections.get(entry.connection_id) : undefined;
    const dialect = connection?.engine === "sqlite" ? "sqlite" : "postgres";
    const connectFlow = useConnectFlow(connections.persistentSecrets, setProblem);
    const menu = useHistoryMenu({
        onOpen: onOpenEntry,
        onOpenScript,
        onProblem: setProblem,
        onAnnounce: setAnnouncement,
    });

    const load = useCallback(async () => {
        try {
            const [raw, runs] = await Promise.all([backend.getHistory(id), backend.earlierRuns(id)]);
            setEntry(raw ? toEntry(raw) : null);
            setOthers(runs.map(toEntry));
        } catch (e) {
            setProblem(errorMessage(e));
        }
    }, [id]);

    useEffect(() => {
        void load();
    }, [load]);

    const explainRun = entry?.explain_run ?? null;
    useEffect(() => {
        if (!explainRun) return setPlanSaved(false);
        let cancelled = false;
        backend
            .explainRunExists(explainRun)
            .then((saved) => !cancelled && setPlanSaved(saved))
            .catch(() => !cancelled && setPlanSaved(false));
        return () => {
            cancelled = true;
        };
    }, [explainRun]);

    /** Explains the entry's statement in a new explain tab. */
    const explain = () => {
        if (!entry) return;
        const blocker = runAgainBlocker(entry);
        if (blocker) return setProblem(blocker);
        requestExplain({
            connectionId: entry.connection_id,
            sql: entry.sql,
            options: DEFAULT_EXPLAIN_OPTIONS,
            schema: null,
            origin: { kind: "history", entry: entry.id },
        });
    };

    /** Run again on an Explain entry: explains its statement again, with the same options and schema. */
    const explainAgain = async () => {
        if (!entry?.explain_run) return;
        try {
            const saved = await backend.getExplainRun(entry.explain_run);
            if (!saved)
                return setProblem("This explain's saved plan is gone, so its statement can't be explained again here.");
            requestExplain({
                connectionId: saved.connection_id,
                sql: saved.sql,
                options: saved.options,
                schema: saved.schema,
                origin: { kind: "history", entry: entry.id },
            });
        } catch (e) {
            setProblem(errorMessage(e));
        }
    };

    // Runs (here or elsewhere) and transaction ends change the details and the other runs.
    useEffect(() => {
        if (version === 0) return;
        const timer = setTimeout(() => void load(), RELOAD_MS);
        return () => clearTimeout(timer);
    }, [version, load]);

    useEffect(() => {
        if (active && entry) activeConnection.set(entry.connection_id);
    }, [active, entry]);

    const ensureSession = async (): Promise<SessionInfo | null> => {
        if (session) return session;
        if (!connection) {
            setProblem("This entry's connection was removed.");
            return null;
        }
        const opened = await connectFlow.connect(connection);
        if (!opened) return null;
        setSession(opened);
        void connections.reload();
        return opened;
    };

    const run = async () => {
        if (!entry || running) return;
        const current = await ensureSession();
        if (!current) return;

        setRunning(true);
        setProblem(null);
        const index = ++runCount.current;
        const sql = entry.sql;
        putResult(results, { id: RESULT_ID, index, sql, status: "running", started: Date.now() });
        setHasResult(true);
        try {
            const out = await backend.runStatement(current.id, sql, settings.data_grid.page_size, {
                kind: "history",
                entry: entry.id,
            });
            putResult(results, {
                id: RESULT_ID,
                index,
                sql,
                status: "done",
                output: out,
                columns: out.columns,
                rows: out.rows,
                more: out.more,
                rowsAffected: out.rows_affected,
                loadingMore: false,
            });
            log({
                kind: "statement",
                source: SOURCE,
                text: sql.replace(/\s+/g, " ").trim(),
                detail: `${Math.round(out.duration_ms ?? 0)} ms`,
            });
            if (out.in_transaction !== txOpen) {
                log({ kind: "transaction", source: SOURCE, text: out.in_transaction ? "BEGIN" : "Transaction ended" });
            }
            setTxOpen(out.in_transaction);
        } catch (e) {
            const error = e instanceof RunFailure ? e.error : { kind: "failed" as const, message: errorMessage(e) };
            putResult(results, { id: RESULT_ID, index, sql, status: "failed", error, offset: 0 });
            const message = error.kind === "query" ? error.error.message : error.message;
            log({ kind: "error", source: SOURCE, text: message });
            if (error.kind === "transaction-lost") {
                setTxOpen(false);
                setPending({ kind: "lost", message: error.message });
            }
        } finally {
            setRunning(false);
        }
    };

    /** Run again: writes and DDL ask first. Explain entries explain again in an explain tab. */
    const requestRun = () => {
        if (!entry || running) return;
        if (entry.explain_run) return void explainAgain();
        const blocker = runAgainBlocker(entry);
        if (blocker) return setProblem(blocker);
        if (entry.kind !== "read") return setPending({ kind: "confirm-run" });
        void run();
    };
    const requestRunRef = useRef(requestRun);
    requestRunRef.current = requestRun;

    // Run again from a list asks this tab, which may only just have opened.
    useEffect(() => {
        if (!entry) return;
        const take = () => {
            if (runAgainRequest.get() !== id) return;
            runAgainRequest.set(null);
            requestRunRef.current();
        };
        take();
        return runAgainRequest.subscribe(take);
    }, [entry, id]);

    const loadMore = async () => {
        const result = results.get().get(RESULT_ID);
        if (!session || result?.status !== "done") return;
        putResult(results, { ...result, loadingMore: true });
        try {
            const more = await backend.fetchMore(session.id);
            const latest = results.get().get(RESULT_ID);
            if (latest?.status !== "done") return;
            putResult(results, {
                ...latest,
                rows: [...latest.rows, ...more.rows],
                more: more.more,
                rowsAffected: more.rows_affected ?? latest.rowsAffected,
                loadingMore: false,
            });
        } catch (e) {
            putResult(results, { ...result, loadingMore: false, more: false });
            setProblem(errorMessage(e));
        }
    };

    const cancel = () => {
        if (session) void backend.cancelStatement(session.id).catch((e) => setProblem(errorMessage(e)));
    };

    const exportResult = async (format: ExportFormat) => {
        const result = results.get().get(RESULT_ID);
        if (!session || !result) return;
        const table = /\bfrom\s+([\w."]+)/i.exec(result.sql)?.[1]?.replaceAll('"', "") ?? "exported";
        const extension = { csv: "csv", json: "json", sql: "sql" }[format];
        const target = await chooseSaveFile({
            title: "Export result",
            defaultPath: `${table.split(".").pop()}.${extension}`,
            filters: [{ name: format.toUpperCase(), extensions: [extension] }],
        });
        if (!target) return;
        try {
            const rows = await backend.exportResult(session.id, result.sql, format, target, table);
            log({ kind: "statement", source: SOURCE, text: `Exported ${plural(rows, "row")} to ${target}` });
        } catch (e) {
            setProblem(`Export failed: ${errorMessage(e)}`);
        }
    };

    const actionsRef = useRef<ResultActions>(null as unknown as ResultActions);
    actionsRef.current = {
        loadMore: () => void loadMore(),
        cancel,
        close: () => {
            dropResult(results, RESULT_ID);
            setHasResult(false);
        },
        exportResult: (_, format) => void exportResult(format),
    };
    const actions = useMemo<ResultActions>(
        () => ({
            loadMore: (r) => actionsRef.current.loadMore(r),
            cancel: () => actionsRef.current.cancel(),
            close: (r) => actionsRef.current.close(r),
            exportResult: (r, f) => actionsRef.current.exportResult(r, f),
        }),
        [],
    );

    const commit = async (confirmed = false) => {
        if (!session || !txOpen) return;
        if (connection?.confirm_before_commit && !confirmed) {
            const state = await backend.transactionState(session.id).catch(() => null);
            setPending({ kind: "confirm-commit", statements: state?.statements ?? [] });
            return;
        }
        try {
            await backend.commit(session.id);
            log({ kind: "transaction", source: SOURCE, text: "COMMIT" });
        } catch (e) {
            setProblem(errorMessage(e));
        }
        setTxOpen(false);
    };

    const rollback = async () => {
        if (!session || !txOpen) return;
        try {
            await backend.rollback(session.id);
            log({ kind: "transaction", source: SOURCE, text: "ROLLBACK" });
        } catch (e) {
            setProblem(errorMessage(e));
        }
        setTxOpen(false);
    };

    useSessionClosed(session, connections.sessions, () => {
        setSession(null);
        setTxOpen(false);
    });

    const sessionId = session?.id ?? null;
    const connectionId = entry?.connection_id ?? null;
    useEffect(() => {
        onRuntime({
            connectionId,
            sessionId,
            inTransaction: txOpen,
            flush: async () => {},
            reloadFromDisk: async () => {},
        });
    }, [connectionId, sessionId, txOpen, onRuntime]);

    // Closing the tab closes its session (the tab strip has already asked about open transactions).
    const sessionRef = useRef(session);
    sessionRef.current = session;
    useEffect(
        () => () => {
            if (sessionRef.current) void backend.disconnect(sessionRef.current.id).catch(() => {});
        },
        [],
    );

    // ⌘⏎ runs again while this tab is showing (not from dialogs, which handle their own keys).
    useEffect(() => {
        if (!active) return;
        const onKey = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !document.querySelector("dialog[open]")) {
                e.preventDefault();
                requestRunRef.current();
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [active]);

    if (entry === undefined) {
        return <div className={scriptStyles.tab} hidden={!active} />;
    }

    if (entry === null) {
        return (
            <div className={scriptStyles.tab} hidden={!active}>
                <p className={styles.gone}>This entry is no longer in history.</p>
            </div>
        );
    }

    const runBlocker = entry.explain_run
        ? planSaved
            ? null
            : "This explain's saved plan is gone, so it can't be explained again here."
        : runAgainBlocker(entry);
    const explainBlocker = entry.explain_run
        ? "This entry is already an explain; use Run again or Open plan."
        : runAgainBlocker(entry);
    const scriptBlocker = openBlocker(entry);
    const folder = connection ? folderPath(connections.index, connection.folder_id).join(" / ") : "";
    const tags = entryTags(entry);
    const scriptPath =
        entry.source === "script" && entry.source_path && !isScratchpad(entry.source_path) ? entry.source_path : null;

    return (
        <div className={scriptStyles.tab} hidden={!active}>
            <div className={scriptStyles.toolbar} role="toolbar" aria-label="History entry">
                <button
                    type="button"
                    className={controls.primary}
                    disabled={running || runBlocker !== null}
                    onClick={requestRun}
                    {...tooltip(runBlocker ?? "Run again", { shortcut: runBlocker ? undefined : "⌘⏎" })}
                >
                    <Play size={12} />
                    Run again
                </button>
                <button type="button" className={controls.button} disabled={!running} onClick={cancel}>
                    <Square size={11} />
                    Stop
                </button>
                {entry.explain_run ? (
                    <button
                        type="button"
                        className={controls.button}
                        disabled={!planSaved}
                        onClick={() => entry.explain_run && openExplainRun(entry.explain_run)}
                        {...tooltip(planSaved ? "Open the saved plan" : "The saved plan is gone")}
                    >
                        <ScanSearch size={12} />
                        Open plan
                    </button>
                ) : (
                    <button
                        type="button"
                        className={controls.button}
                        disabled={explainBlocker !== null}
                        onClick={explain}
                        {...tooltip(explainBlocker ?? "Explain this statement")}
                    >
                        <ScanSearch size={12} />
                        Explain
                    </button>
                )}
                <span className={scriptStyles.divider} />
                <button
                    type="button"
                    className={controls.ghost}
                    disabled={scriptBlocker !== null}
                    onClick={() =>
                        void openInNewScript(entry)
                            .then(onOpenScript)
                            .catch((e) => setProblem(errorMessage(e)))
                    }
                    {...tooltip(scriptBlocker ?? "Open in new script")}
                >
                    <FilePlus size={13} />
                    Open in new script
                </button>
                <button
                    type="button"
                    className={controls.ghost}
                    onClick={() =>
                        void copyEntrySql(entry)
                            .then(() => setAnnouncement("SQL copied"))
                            .catch((e) => setProblem(errorMessage(e)))
                    }
                >
                    <Copy size={13} />
                    Copy SQL
                </button>
                <button
                    type="button"
                    className={controls.ghostDanger}
                    onClick={() => void removeEntry(entry).catch((e) => setProblem(errorMessage(e)))}
                >
                    <Trash2 size={13} />
                    Remove from history
                </button>

                <span className={scriptStyles.spacer} />
                {txOpen && (
                    <>
                        <span className={scriptStyles.txOpen}>Transaction open</span>
                        <button type="button" className={controls.button} onClick={() => void rollback()}>
                            Roll back
                        </button>
                        <button type="button" className={controls.primary} onClick={() => void commit()}>
                            Commit
                        </button>
                    </>
                )}
            </div>

            {problem && (
                <div className={scriptStyles.problem} role="alert">
                    <span>{problem}</span>
                    <button type="button" className={controls.ghost} onClick={() => setProblem(null)}>
                        Dismiss
                    </button>
                </div>
            )}
            <span className="visually-hidden" aria-live="polite">
                {announcement}
            </span>

            <div className={styles.body}>
                {(entry.masked || entry.truncated) && (
                    <p className={styles.notice}>
                        {entry.masked && "The password in this statement was masked before it was stored. "}
                        {entry.truncated && "Only the first 64 kB of this statement were kept."}
                    </p>
                )}
                <SqlView text={entry.sql} dialect={dialect} />

                {hasResult && (
                    <div className={styles.result}>
                        <ResultBlock store={results} id={RESULT_ID} actions={actions} maxRows={50} />
                    </div>
                )}

                <section className={styles.section} aria-labelledby={`history-${id}-details`}>
                    <h3 id={`history-${id}-details`} className={controls.sectionLabel}>
                        Run details
                    </h3>
                    <dl className={styles.details}>
                        <dt>Status</dt>
                        <dd data-status={entry.status}>
                            {STATUS_LABELS[entry.status]}
                            {entry.error_code && <span className={styles.mono}> {entry.error_code}</span>}
                            {entry.error_message && <span className={styles.error}>{entry.error_message}</span>}
                        </dd>
                        <dt>Connection</dt>
                        <dd>
                            {connection ? (
                                <>
                                    {connection.name}{" "}
                                    <span className={controls.badge} data-level={connection.access_level}>
                                        {ACCESS_LABELS[connection.access_level]}
                                    </span>
                                </>
                            ) : (
                                "Removed connection"
                            )}
                        </dd>
                        {folder && (
                            <>
                                <dt>Folder</dt>
                                <dd>{folder}</dd>
                            </>
                        )}
                        <dt>Started</dt>
                        <dd>{dateTimeLabel(entry.started_at)}</dd>
                        <dt>Duration</dt>
                        <dd>{durationLabel(entry.duration_ms) || "Didn't run"}</dd>
                        <dt>Rows</dt>
                        <dd>{rowsLabel(entry) || "—"}</dd>
                        <dt>Transaction</dt>
                        <dd>{TRANSACTION_LABELS[entry.txn_state]}</dd>
                        <dt>Source</dt>
                        <dd>
                            {scriptPath ? (
                                <button type="button" className={styles.link} onClick={() => onOpenScript(scriptPath)}>
                                    {sourceLabel(entry)}
                                </button>
                            ) : (
                                sourceLabel(entry)
                            )}
                        </dd>
                        {tags.length > 0 && (
                            <>
                                <dt>Tags</dt>
                                <dd>{tags.join(", ")}</dd>
                            </>
                        )}
                    </dl>
                </section>

                <section className={styles.section} aria-labelledby={`history-${id}-others`}>
                    <h3 id={`history-${id}-others`} className={controls.sectionLabel}>
                        Other runs of this statement
                    </h3>
                    {others.length === 0 ? (
                        <p className={styles.empty}>None yet.</p>
                    ) : (
                        <div className={styles.others}>
                            <HistoryList
                                label="Other runs of this statement"
                                entries={others}
                                index={connections.index}
                                onOpen={onOpenEntry}
                                onRemove={menu.remove}
                                onCopy={menu.copy}
                                menuEntries={menu.entries}
                            />
                        </div>
                    )}
                </section>
            </div>

            {connectFlow.prompt}

            {pending?.kind === "confirm-run" && (
                <Dialog
                    title={`Run this ${leadingKeyword(entry.sql)} again?`}
                    onClose={() => setPending(null)}
                    onSubmit={() => {
                        setPending(null);
                        void run();
                    }}
                    footer={
                        <>
                            <button type="button" className={controls.button} onClick={() => setPending(null)}>
                                Cancel
                            </button>
                            <button type="submit" className={controls.primary}>
                                Run again
                            </button>
                        </>
                    }
                >
                    <p className={scriptStyles.note}>
                        {connection
                            ? `It runs on ${connection.name} (${ACCESS_LABELS[connection.access_level]}) and ${
                                  connection.manual_transactions
                                      ? "opens a transaction you commit or roll back."
                                      : "commits right away."
                              }`
                            : "Its connection was removed."}
                    </p>
                </Dialog>
            )}
            {pending?.kind === "confirm-commit" && (
                <CommitDialog
                    statements={pending.statements}
                    onCancel={() => setPending(null)}
                    onRollback={() => {
                        setPending(null);
                        void rollback();
                    }}
                    onCommit={() => {
                        setPending(null);
                        void commit(true);
                    }}
                />
            )}
            {pending?.kind === "lost" && (
                <Dialog
                    title="Connection lost"
                    onClose={() => setPending(null)}
                    footer={
                        <button
                            type="button"
                            className={controls.primary}
                            onClick={() => {
                                setPending(null);
                                if (session) {
                                    void backend
                                        .acknowledgeLostTransaction(session.id)
                                        .catch((e) => setProblem(errorMessage(e)));
                                }
                            }}
                        >
                            Reconnect
                        </button>
                    }
                >
                    <p className={scriptStyles.note}>{pending.message}</p>
                </Dialog>
            )}
        </div>
    );
}
