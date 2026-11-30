import { Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { HistoryList } from "@/components/history/HistoryList";
import { useHistoryMenu } from "@/components/history/useHistoryActions";
import { Segmented } from "@/components/ui/Segmented";
import { Select } from "@/components/ui/Select";
import type { ConnectionsState } from "@/hooks/useConnections";
import { useStore } from "@/hooks/useStore";
import { folderPath } from "@/lib/connections/connectionTree";
import { historyRemoved } from "@/lib/history/actions";
import { type HistoryEntry, historyVersion, toEntry } from "@/lib/history/history";
import { backend, errorMessage } from "@/lib/ipc/backend";
import type { KindFilter } from "@/lib/ipc/bindings";

import styles from "@/components/history/HistoryPanel.module.css";
import controls from "@/components/ui/controls.module.css";

const KINDS = [
    { value: "all", label: "All" },
    { value: "reads", label: "Reads" },
    { value: "writes", label: "Writes" },
    { value: "errors", label: "Errors" },
] as const;

/** Entries per page; matches the backend's page. */
const PAGE = 200;
const SEARCH_MS = 200;
const RELOAD_MS = 300;

/**
 * The History side panel: every statement, newest first, grouped by day, with search and filters.
 * New runs reload the first page and keep the pages already loaded below it.
 */
interface HistoryPanelProps {
    connections: ConnectionsState;
    activeId: number | null;
    onOpen: (entry: HistoryEntry, preview: boolean) => void;
    onOpenScript: (path: string) => void;
}

export function HistoryPanel({ connections, activeId, onOpen, onOpenScript }: HistoryPanelProps) {
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState("");
    const [kind, setKind] = useState<KindFilter>("all");
    const [connectionId, setConnectionId] = useState("");
    const [entries, setEntries] = useState<HistoryEntry[]>([]);
    const [done, setDone] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const [announcement, setAnnouncement] = useState("");
    const loading = useRef(false);
    const version = useStore(historyVersion);
    const filter = useMemo(
        () => ({ search: query || null, kind, connection_id: connectionId || null }),
        [query, kind, connectionId],
    );

    const menu = useHistoryMenu({ onOpen, onOpenScript, onProblem: setProblem, onAnnounce: setAnnouncement });

    useEffect(() => {
        const timer = setTimeout(() => setQuery(search.trim()), SEARCH_MS);
        return () => clearTimeout(timer);
    }, [search]);

    // A filter change starts over.
    useEffect(() => {
        let cancelled = false;
        loading.current = true;
        backend
            .listHistory(filter, null)
            .then((page) => {
                if (cancelled) return;
                setEntries(page.map(toEntry));
                setDone(page.length < PAGE);
                setProblem(null);
            })
            .catch((e) => !cancelled && setProblem(errorMessage(e)))
            .finally(() => {
                loading.current = false;
            });
        return () => {
            cancelled = true;
        };
    }, [filter]);

    // New runs: reload the first page, keeping older pages already loaded.
    // biome-ignore lint/correctness/useExhaustiveDependencies: reload only when history changes
    useEffect(() => {
        if (version === 0) return;
        let cancelled = false;
        const timer = setTimeout(() => {
            backend
                .listHistory(filter, null)
                .then((raw) => {
                    if (cancelled) return;
                    const page = raw.map(toEntry);
                    setEntries((old) => {
                        const last = page[page.length - 1];
                        if (!last || page.length < PAGE) return page;
                        const older = old.filter(
                            (e) =>
                                e.started_at < last.started_at || (e.started_at === last.started_at && e.id < last.id),
                        );
                        return [...page, ...older];
                    });
                    if (page.length < PAGE) setDone(true);
                })
                .catch(() => {});
        }, RELOAD_MS);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [version]);

    // Removed elsewhere (a history tab): drop it here too.
    useEffect(
        () =>
            historyRemoved.subscribe(() => {
                const id = historyRemoved.get();
                setEntries((old) => old.filter((e) => e.id !== id));
            }),
        [],
    );

    const loadMore = useCallback(() => {
        const last = entries[entries.length - 1];
        if (done || loading.current || !last) return;
        loading.current = true;
        backend
            .listHistory(filter, { started_at: last.started_at, id: last.id })
            .then((page) => {
                setEntries((old) => [...old, ...page.map(toEntry)]);
                setDone(page.length < PAGE);
            })
            .catch((e) => setProblem(errorMessage(e)))
            .finally(() => {
                loading.current = false;
            });
    }, [entries, done, filter]);

    const connectionOptions = useMemo(() => {
        const list = [...connections.index.connections.values()].map((c) => {
            const folder = folderPath(connections.index, c.folder_id).join(" / ");
            return { value: c.id, label: folder ? `${folder} / ${c.name}` : c.name };
        });
        list.sort((a, b) => a.label.localeCompare(b.label));
        return [{ value: "", label: "All connections", muted: true }, ...list];
    }, [connections.index]);

    const filtered = query !== "" || kind !== "all" || connectionId !== "";

    return (
        <div className={styles.panel}>
            <div className={styles.header}>
                <h2 className={controls.sectionLabel}>History</h2>
            </div>

            <label className={styles.filter}>
                <Search size={13} aria-hidden="true" />
                <input
                    type="search"
                    value={search}
                    placeholder="Search SQL"
                    aria-label="Search history"
                    spellCheck={false}
                    onChange={(e) => setSearch(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Escape" && search) {
                            e.stopPropagation();
                            setSearch("");
                        }
                    }}
                />
                {search && (
                    <button
                        type="button"
                        className={controls.iconButton}
                        aria-label="Clear search"
                        onClick={() => setSearch("")}
                    >
                        <X size={12} />
                    </button>
                )}
            </label>

            <div className={styles.filters}>
                <Segmented value={kind} options={KINDS} label="Show" fill onChange={setKind} />
                <span id="history-connection-label" className="visually-hidden">
                    Connection
                </span>
                <Select
                    value={connectionId}
                    options={connectionOptions}
                    labelledBy="history-connection-label"
                    onChange={setConnectionId}
                />
            </div>

            {problem && (
                <p className={styles.problem} role="alert">
                    {problem}
                </p>
            )}
            <span className="visually-hidden" aria-live="polite">
                {announcement}
            </span>

            {entries.length === 0 && !problem ? (
                <p className={styles.empty}>
                    {filtered ? "No entries match." : "Statements you run will appear here."}
                </p>
            ) : (
                <HistoryList
                    label="History"
                    entries={entries}
                    index={connections.index}
                    grouped
                    activeId={activeId}
                    onOpen={onOpen}
                    onRemove={menu.remove}
                    onCopy={menu.copy}
                    menuEntries={menu.entries}
                    onLoadMore={loadMore}
                />
            )}
        </div>
    );
}
