import { useEffect, useState } from "react";

import { HistoryList } from "@/components/history/HistoryList";
import { useHistoryMenu } from "@/components/history/useHistoryActions";
import type { ConnectionsState } from "@/hooks/useConnections";
import { useStore } from "@/hooks/useStore";
import { type HistoryEntry, historyVersion, isHistoryKey, toEntry } from "@/lib/history/history";
import { backend, errorMessage } from "@/lib/ipc/backend";
import type { HistorySource } from "@/lib/ipc/bindings";
import { tabTitle } from "@/lib/scripts/scratchpad";
import { displayName, parseTableKey } from "@/lib/tabs/tableTabs";

import styles from "@/components/shell/StagedPanel.module.css";

/** Which runs belong to a tab: a script's (any connection), or grid commits on a table of its connection. */
function sourceOf(
    key: string | null,
): { source: HistorySource; path: string; connectionId: string | null; name: string } | null {
    if (!key || isHistoryKey(key)) return null;
    const table = parseTableKey(key);
    if (table) {
        return {
            source: "grid",
            path: `${table.schema}.${table.name}`,
            connectionId: table.connectionId,
            name: displayName(table.schema, table.name),
        };
    }
    return { source: "script", path: key, connectionId: null, name: tabTitle(key) };
}

/** The bottom panel's History tab: the active script or table tab's own runs, newest first. */
interface TabHistoryProps {
    activeTab: string | null;
    connections: ConnectionsState;
    onOpen: (entry: HistoryEntry, preview: boolean) => void;
    onOpenScript: (path: string) => void;
}

export function TabHistory({ activeTab, connections, onOpen, onOpenScript }: TabHistoryProps) {
    const [entries, setEntries] = useState<HistoryEntry[]>([]);
    const [problem, setProblem] = useState<string | null>(null);
    const [announcement, setAnnouncement] = useState("");
    const version = useStore(historyVersion);
    const source = sourceOf(activeTab);
    const menu = useHistoryMenu({ onOpen, onOpenScript, onProblem: setProblem, onAnnounce: setAnnouncement });

    const kind = source?.source;
    const path = source?.path;
    const connectionId = source?.connectionId ?? null;
    // biome-ignore lint/correctness/useExhaustiveDependencies: history changes reload the list
    useEffect(() => {
        if (!kind || !path) {
            setEntries([]);
            return;
        }
        let cancelled = false;
        backend
            .historyForSource(kind, path, connectionId)
            .then((raw) => {
                if (cancelled) return;
                setEntries(raw.map(toEntry));
                setProblem(null);
            })
            .catch((e) => !cancelled && setProblem(errorMessage(e)));
        return () => {
            cancelled = true;
        };
    }, [kind, path, connectionId, version]);

    if (!source) return <p className={styles.empty}>Open a script or table to see its runs here.</p>;

    return (
        <div className={styles.panel}>
            {problem && (
                <p className={styles.empty} role="alert">
                    {problem}
                </p>
            )}
            <span className="visually-hidden" aria-live="polite">
                {announcement}
            </span>
            {entries.length === 0 ? (
                <p className={styles.empty}>
                    {source.source === "grid"
                        ? `No grid commits on ${source.name} yet.`
                        : `Statements you run in ${source.name} will appear here.`}
                </p>
            ) : (
                <HistoryList
                    label={`Runs from ${source.name}`}
                    entries={entries}
                    index={connections.index}
                    grouped
                    onOpen={onOpen}
                    onRemove={menu.remove}
                    onCopy={menu.copy}
                    menuEntries={menu.entries}
                />
            )}
        </div>
    );
}
