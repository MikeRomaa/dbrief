import { Eye, FileCode, History, Network, NotebookPen, ScanSearch, Table2, X } from "lucide-react";
import { type Dispatch, useCallback, useEffect, useRef, useState } from "react";

import { DiagramTab } from "@/components/diagrams/DiagramTab";
import { ExplainTab } from "@/components/explain/ExplainTab";
import { HistoryTab } from "@/components/history/HistoryTab";
import { ScriptTab, type TabRuntime } from "@/components/scripts/ScriptTab";
import { TableTab } from "@/components/tables/TableTab";
import { Dialog } from "@/components/ui/Dialog";
import type { ConnectionsState } from "@/hooks/useConnections";
import { useStore } from "@/hooks/useStore";
import { plural } from "@/lib/connections/connectionFormat";
import { setDisconnectGuard } from "@/lib/connections/disconnect";
import { diagramDeleted, diagramKey, diagramsStore, parseDiagramKey } from "@/lib/diagrams/diagrams";
import { explainKey, explainRequests, explainTitles, parseExplainKey } from "@/lib/explain/explain";
import { historyRemoved } from "@/lib/history/actions";
import { historyKey, parseHistoryKey } from "@/lib/history/history";
import { backend, errorMessage, type Settings } from "@/lib/ipc/backend";
import { isScratchpad, tabTitle as scriptTitle } from "@/lib/scripts/scratchpad";
import { log } from "@/lib/shell/log";
import { displayName, parseTableKey, tableKey } from "@/lib/tabs/tableTabs";
import type { TabsAction, TabsState } from "@/lib/tabs/tabs";
import { handleRovingKeyDown } from "@/lib/util/roving";
import type { Store } from "@/lib/util/store";

import styles from "@/components/scripts/ScriptsWorkspace.module.css";
import controls from "@/components/ui/controls.module.css";

/** A tab's name: the script's file name, the table's name, the history entry's number, the diagram's name, or the explain's source. */
function tabTitle(key: string): string {
    const table = parseTableKey(key);
    if (table) return table.name;
    const entry = parseHistoryKey(key);
    if (entry !== null) return `History #${entry}`;
    const diagram = parseDiagramKey(key);
    if (diagram !== null) return diagramsStore.get().diagrams.find((d) => d.id === diagram)?.name ?? "Diagram";
    if (parseExplainKey(key) !== null) return explainTitles.get().get(key) ?? "Explain";
    return scriptTitle(key);
}

/**
 * The editor area's tabs: scripts, tables and history entries. Every open tab stays mounted, so editors, results and sessions survive
 * switching. `changes` carries paths changed on disk, so open tabs can reload them.
 */
interface ScriptsWorkspaceProps {
    tabs: TabsState;
    dispatch: Dispatch<TabsAction>;
    connections: ConnectionsState;
    settings: Settings;
    changes: Store<string[]>;
    hidden: boolean;
}

export function ScriptsWorkspace({ tabs, dispatch, connections, settings, changes, hidden }: ScriptsWorkspaceProps) {
    // Diagram tab titles follow renames; explain tabs learn their source when their run loads.
    useStore(diagramsStore);
    useStore(explainTitles);
    // React keys of explain tabs, which keep their component (and session) when Re-run renames the tab.
    const reactKeys = useRef(new Map<string, string>());
    const runtimes = useRef(new Map<string, TabRuntime>());
    const [closing, setClosing] = useState<{ path: string; runtime: TabRuntime } | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [disconnecting, setDisconnecting] = useState<{
        paths: string[];
        resolve: (ok: boolean) => void;
    } | null>(null);

    // Disconnecting a connection asks about tabs with uncommitted work on it.
    useEffect(
        () =>
            setDisconnectGuard(async (connectionId) => {
                const open = [...runtimes.current.entries()]
                    .filter(([, r]) => r.connectionId === connectionId && r.sessionId && (r.inTransaction || r.staged))
                    .map(([path]) => path);
                if (open.length === 0) return true;
                return new Promise<boolean>((resolve) => setDisconnecting({ paths: open, resolve }));
            }),
        [],
    );

    const endAll = async (how: "commit" | "rollback" | "cancel") => {
        if (!disconnecting) return;
        const { paths, resolve } = disconnecting;
        setDisconnecting(null);
        if (how === "cancel") return resolve(false);
        try {
            for (const path of paths) {
                const runtime = runtimes.current.get(path);
                runtime?.discardStaged?.();
                const sessionId = runtime?.sessionId;
                if (!sessionId || !runtime?.inTransaction) continue;
                await (how === "commit" ? backend.commit(sessionId) : backend.rollback(sessionId));
                log({ kind: "transaction", source: tabTitle(path), text: how === "commit" ? "COMMIT" : "ROLLBACK" });
            }
            resolve(true);
        } catch (e) {
            setProblem(errorMessage(e));
            resolve(false);
        }
    };

    // One stable callback per path, so tabs don't re-report on every render.
    const reporters = useRef(new Map<string, (runtime: TabRuntime) => void>());
    const reporterFor = useCallback((path: string) => {
        let reporter = reporters.current.get(path);
        if (!reporter) {
            reporter = (runtime) => runtimes.current.set(path, runtime);
            reporters.current.set(path, reporter);
        }
        return reporter;
    }, []);

    useEffect(
        () =>
            changes.subscribe(() => {
                for (const path of changes.get()) {
                    void runtimes.current.get(path)?.reloadFromDisk();
                }
            }),
        [changes],
    );

    const finishClose = async (path: string) => {
        await runtimes.current.get(path)?.flush();
        runtimes.current.delete(path);
        reporters.current.delete(path);
        dispatch({ type: "close", path });
    };

    const close = (path: string) => {
        const runtime = runtimes.current.get(path);
        if ((runtime?.inTransaction || runtime?.staged) && runtime.sessionId) {
            setClosing({ path, runtime });
        } else {
            void finishClose(path);
        }
    };

    // Removing an entry from history closes its tab (asking first if it has a transaction).
    const closeRef = useRef(close);
    closeRef.current = close;
    const tabsRef = useRef(tabs);
    tabsRef.current = tabs;
    useEffect(
        () =>
            historyRemoved.subscribe(() => {
                const id = historyRemoved.get();
                if (id === null) return;
                const key = historyKey(id);
                if (tabsRef.current.tabs.some((t) => t.path === key)) closeRef.current(key);
            }),
        [],
    );

    // Deleting a diagram closes its tab.
    useEffect(
        () =>
            diagramDeleted.subscribe(() => {
                const id = diagramDeleted.get();
                if (id === null) return;
                const key = diagramKey(id);
                if (tabsRef.current.tabs.some((t) => t.path === key)) closeRef.current(key);
            }),
        [],
    );

    // Explain from a script, or from history, opens a preview tab for the new run.
    useEffect(
        () =>
            explainRequests.subscribe(() => {
                const request = explainRequests.get();
                if (request) dispatch({ type: "open", path: explainKey(request.runId), preview: true });
            }),
        [dispatch],
    );

    /** Re-run saved a new run: the tab takes its key, keeping its component and what it reported. */
    const renameExplain = (from: string, to: string) => {
        reactKeys.current.set(to, reactKeys.current.get(from) ?? from);
        reactKeys.current.delete(from);
        const runtime = runtimes.current.get(from);
        if (runtime) runtimes.current.set(to, runtime);
        runtimes.current.delete(from);
        reporters.current.delete(from);
        explainTitles.update((m) => {
            const next = new Map(m);
            const title = next.get(from);
            next.delete(from);
            if (title) next.set(to, title);
            return next;
        });
        dispatch({ type: "renamed", from, to });
    };

    const endAndClose = async (how: "commit" | "rollback" | "discard") => {
        if (!closing) return;
        const { path, runtime } = closing;
        setClosing(null);
        try {
            runtime.discardStaged?.();
            if (runtime.sessionId && runtime.inTransaction && how !== "discard") {
                await (how === "commit" ? backend.commit(runtime.sessionId) : backend.rollback(runtime.sessionId));
                log({ kind: "transaction", source: tabTitle(path), text: how === "commit" ? "COMMIT" : "ROLLBACK" });
            }
            await finishClose(path);
        } catch (e) {
            setProblem(errorMessage(e));
        }
    };

    // ⌘W closes the active tab.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "w" && !hidden && tabs.active) {
                e.preventDefault();
                close(tabs.active);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    });

    if (tabs.tabs.length === 0) {
        return (
            <div className={styles.empty} hidden={hidden}>
                <p>No open tabs</p>
                <p className={styles.hint}>Open a script from the Scripts panel, or a table from the Explorer.</p>
            </div>
        );
    }

    return (
        <div className={styles.workspace} hidden={hidden}>
            <div
                role="tablist"
                aria-label="Open tabs"
                className={styles.strip}
                onKeyDown={(e) => {
                    const el = handleRovingKeyDown(e, '[role="tab"]', "horizontal");
                    if (el?.dataset.path) dispatch({ type: "activate", path: el.dataset.path });
                }}
            >
                {tabs.tabs.map((tab) => {
                    const selected = tab.path === tabs.active;
                    const table = parseTableKey(tab.path);
                    const historyEntry = parseHistoryKey(tab.path);
                    const diagram = parseDiagramKey(tab.path);
                    const explain = parseExplainKey(tab.path);
                    const connection = table ? connections.index.connections.get(table.connectionId) : undefined;
                    const title = table
                        ? `${connection?.name ?? "Removed connection"} · ${table.schema}.${table.name}`
                        : historyEntry !== null
                          ? `History entry ${historyEntry}`
                          : diagram !== null
                            ? `Diagram ${tabTitle(tab.path)}`
                            : explain !== null
                              ? tabTitle(tab.path)
                              : isScratchpad(tab.path)
                                ? "Scratchpad (kept in DBrief, not a file)"
                                : tab.path;
                    const Icon = table
                        ? table.kind === "table"
                            ? Table2
                            : Eye
                        : historyEntry !== null
                          ? History
                          : diagram !== null
                            ? Network
                            : explain !== null
                              ? ScanSearch
                              : isScratchpad(tab.path)
                                ? NotebookPen
                                : FileCode;
                    return (
                        <div key={tab.path} className={styles.tab} data-selected={selected || undefined}>
                            <button
                                type="button"
                                role="tab"
                                data-path={tab.path}
                                aria-selected={selected}
                                tabIndex={selected ? 0 : -1}
                                className={styles.tabButton}
                                data-preview={tab.preview || undefined}
                                title={title}
                                onClick={() => dispatch({ type: "activate", path: tab.path })}
                                onDoubleClick={() => dispatch({ type: "pin", path: tab.path })}
                                onAuxClick={(e) => e.button === 1 && close(tab.path)}
                            >
                                <Icon size={13} />
                                <span className={styles.tabName}>
                                    {table ? displayName(table.schema, table.name) : tabTitle(tab.path)}
                                </span>
                            </button>
                            <button
                                type="button"
                                className={styles.close}
                                aria-label={`Close ${tabTitle(tab.path)}`}
                                tabIndex={-1}
                                onClick={() => close(tab.path)}
                            >
                                <X size={12} />
                            </button>
                        </div>
                    );
                })}
            </div>

            {problem && (
                <p className={controls.error} role="alert">
                    {problem}
                </p>
            )}

            {tabs.tabs.map((tab) => {
                const table = parseTableKey(tab.path);
                const historyEntry = parseHistoryKey(tab.path);
                const diagram = parseDiagramKey(tab.path);
                const explain = parseExplainKey(tab.path);
                const props = {
                    active: tab.path === tabs.active,
                    connections,
                    settings,
                    onEdited: () => tab.preview && dispatch({ type: "pin", path: tab.path }),
                    onRuntime: reporterFor(tab.path),
                };
                if (diagram !== null) {
                    return (
                        <DiagramTab
                            key={tab.path}
                            id={diagram}
                            active={props.active}
                            connections={connections}
                            onOpenTable={(ref) => dispatch({ type: "open", path: tableKey(ref), preview: false })}
                            onEdited={props.onEdited}
                        />
                    );
                }
                if (explain !== null) {
                    return (
                        <ExplainTab
                            key={reactKeys.current.get(tab.path) ?? tab.path}
                            runId={explain}
                            active={props.active}
                            connections={connections}
                            onRuntime={props.onRuntime}
                            onRunSaved={(runId) => renameExplain(tab.path, explainKey(runId))}
                            onPin={() => tab.preview && dispatch({ type: "pin", path: tab.path })}
                        />
                    );
                }
                if (historyEntry !== null) {
                    return (
                        <HistoryTab
                            key={tab.path}
                            id={historyEntry}
                            active={props.active}
                            connections={connections}
                            settings={settings}
                            onRuntime={props.onRuntime}
                            onOpenEntry={(entry, preview) =>
                                dispatch({ type: "open", path: historyKey(entry.id), preview })
                            }
                            onOpenScript={(path) => dispatch({ type: "open", path, preview: false })}
                        />
                    );
                }
                return table ? (
                    <TableTab key={tab.path} table={table} {...props} />
                ) : (
                    <ScriptTab key={tab.path} path={tab.path} {...props} />
                );
            })}

            {disconnecting && (
                <Dialog
                    title="Disconnect with uncommitted changes?"
                    onClose={() => void endAll("cancel")}
                    footer={
                        <>
                            <button type="button" className={controls.button} onClick={() => void endAll("cancel")}>
                                Cancel
                            </button>
                            <button type="button" className={controls.button} onClick={() => void endAll("rollback")}>
                                Roll back
                            </button>
                            <button type="button" className={controls.primary} onClick={() => void endAll("commit")}>
                                Commit
                            </button>
                        </>
                    }
                >
                    <p className={styles.hint}>
                        {disconnecting.paths.map(tabTitle).join(", ")}{" "}
                        {disconnecting.paths.length === 1 ? "has" : "have"} changes that aren't committed yet. Staged
                        grid changes that weren't applied are discarded.
                    </p>
                </Dialog>
            )}

            {closing && (
                <Dialog
                    title={`Close ${tabTitle(closing.path)}?`}
                    onClose={() => setClosing(null)}
                    footer={
                        closing.runtime.inTransaction ? (
                            <>
                                <button type="button" className={controls.button} onClick={() => setClosing(null)}>
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    className={controls.button}
                                    onClick={() => void endAndClose("rollback")}
                                >
                                    Roll back
                                </button>
                                <button
                                    type="button"
                                    className={controls.primary}
                                    onClick={() => void endAndClose("commit")}
                                >
                                    Commit
                                </button>
                            </>
                        ) : (
                            <>
                                <button type="button" className={controls.button} onClick={() => setClosing(null)}>
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    className={controls.danger}
                                    onClick={() => void endAndClose("discard")}
                                >
                                    Discard and close
                                </button>
                            </>
                        )
                    }
                >
                    <p className={styles.hint}>
                        {closing.runtime.inTransaction
                            ? "This tab has a transaction with changes that aren't committed yet."
                            : ""}
                        {closing.runtime.staged
                            ? ` ${plural(closing.runtime.staged, "staged change")} that weren't applied will be discarded.`
                            : ""}
                    </p>
                </Dialog>
            )}
        </div>
    );
}
