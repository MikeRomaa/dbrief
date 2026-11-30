import { Network, Plus } from "lucide-react";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";

import { ConfirmDialog, DiagramNameDialog, NewDiagramDialog } from "@/components/diagrams/DiagramDialogs";
import { ContextMenu, type MenuEntry } from "@/components/ui/Menu";
import type { ConnectionsState } from "@/hooks/useConnections";
import { useStore } from "@/hooks/useStore";
import { activeConnection } from "@/lib/connections/activeConnection";
import { colorTagVar, plural } from "@/lib/connections/connectionFormat";
import { copyName, type Diagram, diagramDeleted, diagramsStore } from "@/lib/diagrams/diagrams";
import { backend } from "@/lib/ipc/backend";
import { tooltip } from "@/lib/shell/tooltip";

import styles from "@/components/diagrams/DiagramsPanel.module.css";
import controls from "@/components/ui/controls.module.css";

interface DiagramsPanelProps {
    connections: ConnectionsState;
    activeId: string | null;
    onOpen: (id: string, preview: boolean) => void;
}

type Edit =
    | { kind: "new" }
    | { kind: "rename"; diagram: Diagram }
    | { kind: "duplicate"; diagram: Diagram }
    | { kind: "delete"; diagram: Diagram };

/**
 * The Diagrams side panel: saved diagrams grouped by connection (WAI-ARIA listbox with roving
 * focus). Single click or Space previews, double click or Enter pins, F2 renames, Delete asks to
 * delete, and the context menu has every action.
 */
export function DiagramsPanel({ connections, activeId, onOpen }: DiagramsPanelProps) {
    const { diagrams, loaded, error } = useStore(diagramsStore);
    const active = useStore(activeConnection);
    const [edit, setEdit] = useState<Edit | null>(null);
    const [focused, setFocused] = useState<string | null>(null);
    const [menu, setMenu] = useState<{ x: number; y: number; diagram: Diagram } | null>(null);
    const listRef = useRef<HTMLDivElement>(null);

    const sections = useMemo(() => {
        const byConnection = new Map<string, Diagram[]>();
        for (const d of diagrams) byConnection.set(d.connection_id, [...(byConnection.get(d.connection_id) ?? []), d]);
        return [...byConnection.entries()]
            .map(([id, list]) => ({ id, connection: connections.index.connections.get(id), list }))
            .sort((a, b) => (a.connection?.name ?? "").localeCompare(b.connection?.name ?? ""));
    }, [diagrams, connections.index]);
    const ordered = sections.flatMap((s) => s.list);
    const tabStop =
        (focused && ordered.some((d) => d.id === focused) ? focused : null) ??
        (activeId && ordered.some((d) => d.id === activeId) ? activeId : null) ??
        ordered[0]?.id ??
        null;

    const focusAt = (i: number) => {
        const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]');
        const target = options?.[Math.max(0, Math.min(i, (options?.length ?? 1) - 1))];
        target?.focus();
        target?.scrollIntoView({ block: "nearest" });
    };

    const entries = (d: Diagram): MenuEntry[] => [
        { label: "Open", onSelect: () => onOpen(d.id, false) },
        "separator",
        { label: "Rename…", hint: "F2", onSelect: () => setEdit({ kind: "rename", diagram: d }) },
        { label: "Duplicate…", onSelect: () => setEdit({ kind: "duplicate", diagram: d }) },
        "separator",
        { label: "Delete…", danger: true, onSelect: () => setEdit({ kind: "delete", diagram: d }) },
    ];

    const onKeyDown = (d: Diagram, i: number, e: KeyboardEvent<HTMLDivElement>) => {
        switch (e.key) {
            case "ArrowDown":
                e.preventDefault();
                return focusAt(i + 1);
            case "ArrowUp":
                e.preventDefault();
                return focusAt(i - 1);
            case "Home":
                e.preventDefault();
                return focusAt(0);
            case "End":
                e.preventDefault();
                return focusAt(ordered.length - 1);
            case "Enter":
                e.preventDefault();
                return onOpen(d.id, false);
            case " ":
                e.preventDefault();
                return onOpen(d.id, true);
            case "F2":
                e.preventDefault();
                return setEdit({ kind: "rename", diagram: d });
            case "Delete":
            case "Backspace":
                e.preventDefault();
                return setEdit({ kind: "delete", diagram: d });
            case "ContextMenu":
            case "F10": {
                if (e.key === "F10" && !e.shiftKey) return;
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                return setMenu({ x: rect.left + 24, y: rect.bottom, diagram: d });
            }
        }
    };

    const taken = (connectionId: string) => diagrams.filter((d) => d.connection_id === connectionId).map((d) => d.name);
    let position = -1;

    return (
        <div className={styles.panel}>
            <div className={styles.header}>
                <h2 className={controls.sectionLabel}>Diagrams</h2>
                <span className={styles.spacer} />
                <button
                    type="button"
                    className={controls.iconButton}
                    aria-label="New diagram"
                    onClick={() => setEdit({ kind: "new" })}
                    {...tooltip("New diagram")}
                >
                    <Plus size={14} />
                </button>
            </div>

            {error && (
                <p className={styles.problem} role="alert">
                    {error}
                </p>
            )}

            {loaded && diagrams.length === 0 ? (
                <div className={styles.empty}>
                    <p>ER diagrams of a connection's tables, drawn from its schema.</p>
                    <button type="button" className={controls.button} onClick={() => setEdit({ kind: "new" })}>
                        <Network size={14} />
                        New diagram
                    </button>
                </div>
            ) : (
                <div ref={listRef} role="listbox" aria-label="Diagrams" className={styles.list}>
                    {sections.map((section) => (
                        // biome-ignore lint/a11y/useSemanticElements: a group of options inside a listbox (WAI-ARIA)
                        <div
                            key={section.id}
                            role="group"
                            aria-label={section.connection?.name ?? "Removed connection"}
                        >
                            <div className={styles.connection} aria-hidden="true">
                                <span
                                    className={styles.dot}
                                    style={{ background: colorTagVar(section.connection?.color_tag ?? null) }}
                                />
                                {section.connection?.name ?? "Removed connection"}
                            </div>
                            {section.list.map((d) => {
                                position += 1;
                                const i = position;
                                return (
                                    <div
                                        key={d.id}
                                        role="option"
                                        aria-selected={d.id === activeId}
                                        tabIndex={d.id === tabStop ? 0 : -1}
                                        className={styles.row}
                                        onFocus={() => setFocused(d.id)}
                                        onClick={() => onOpen(d.id, true)}
                                        onDoubleClick={() => onOpen(d.id, false)}
                                        onKeyDown={(e) => onKeyDown(d, i, e)}
                                        onContextMenu={(e) => {
                                            e.preventDefault();
                                            e.currentTarget.focus();
                                            setMenu({ x: e.clientX, y: e.clientY, diagram: d });
                                        }}
                                    >
                                        <Network size={13} aria-hidden="true" />
                                        <span className={styles.name}>{d.name}</span>
                                        <span className={styles.count}>{plural(d.table_count, "table")}</span>
                                    </div>
                                );
                            })}
                        </div>
                    ))}
                </div>
            )}

            {menu && (
                <ContextMenu
                    label="Diagram"
                    at={menu}
                    entries={entries(menu.diagram)}
                    onClose={() => setMenu(null)}
                    returnFocus={listRef.current?.querySelector<HTMLElement>('[role="option"][tabindex="0"]')}
                />
            )}

            {edit?.kind === "new" && (
                <NewDiagramDialog
                    connections={connections}
                    diagrams={diagrams}
                    initialConnection={active}
                    onCreate={async (connectionId, name) => {
                        const id = await backend.createDiagram(connectionId, name, []);
                        onOpen(id, false);
                    }}
                    onClose={() => setEdit(null)}
                />
            )}
            {edit?.kind === "rename" && (
                <DiagramNameDialog
                    title="Rename diagram"
                    action="Rename"
                    initial={edit.diagram.name}
                    onSave={async (name) => {
                        await backend.renameDiagram(edit.diagram.id, name);
                    }}
                    onClose={() => setEdit(null)}
                />
            )}
            {edit?.kind === "duplicate" && (
                <DiagramNameDialog
                    title="Duplicate diagram"
                    action="Duplicate"
                    initial={copyName(edit.diagram.name, taken(edit.diagram.connection_id))}
                    onSave={async (name) => {
                        const id = await backend.duplicateDiagram(edit.diagram.id, name);
                        onOpen(id, false);
                    }}
                    onClose={() => setEdit(null)}
                />
            )}
            {edit?.kind === "delete" && (
                <ConfirmDialog
                    title={`Delete ${edit.diagram.name}?`}
                    text={`The diagram's layout and groups are deleted. The tables themselves are not touched.`}
                    action="Delete"
                    danger
                    onConfirm={async () => {
                        await backend.deleteDiagram(edit.diagram.id);
                        diagramDeleted.set(edit.diagram.id);
                    }}
                    onClose={() => setEdit(null)}
                />
            )}
        </div>
    );
}
