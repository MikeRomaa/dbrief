import { Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Checkbox } from "@/components/ui/Checkbox";
import { plural } from "@/lib/connections/connectionFormat";
import { relatedTables, type TableKey, tableKeyOf } from "@/lib/diagrams/geometry";
import type { ForeignKey, TableName } from "@/lib/ipc/bindings";

import styles from "@/components/diagrams/DiagramTab.module.css";
import controls from "@/components/ui/controls.module.css";

interface DiagramChecklistProps {
    /** Every table of the connection, from the schema cache. */
    tables: readonly TableName[];
    onDiagram: ReadonlySet<TableKey>;
    keys: readonly ForeignKey[];
    onAdd: (tables: TableName[]) => void;
    onRemove: (tables: TableName[]) => void;
    onClose: () => void;
}

/**
 * Which tables are on the canvas: the connection's tables by schema, with a filter, all / none per
 * schema, and "Add related tables" (one foreign key away from the checked ones, either way).
 */
export function DiagramChecklist({ tables, onDiagram, keys, onAdd, onRemove, onClose }: DiagramChecklistProps) {
    const [filter, setFilter] = useState("");
    const filterRef = useRef<HTMLInputElement>(null);
    // The filter takes focus when the list opens.
    useEffect(() => filterRef.current?.focus(), []);
    const query = filter.trim().toLowerCase();
    const schemas = useMemo(() => {
        const map = new Map<string, TableName[]>();
        for (const t of tables) {
            if (query && !`${t.schema}.${t.table}`.toLowerCase().includes(query)) continue;
            map.set(t.schema, [...(map.get(t.schema) ?? []), t]);
        }
        for (const list of map.values()) list.sort((a, b) => a.table.localeCompare(b.table));
        return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
    }, [tables, query]);
    const related = useMemo(() => {
        const known = new Set(tables.map((t) => tableKeyOf(t.schema, t.table)));
        return [...relatedTables(onDiagram, keys)].filter((k) => known.has(k));
    }, [onDiagram, keys, tables]);
    const byKey = useMemo(() => new Map(tables.map((t) => [tableKeyOf(t.schema, t.table), t])), [tables]);

    return (
        <section className={styles.checklist} aria-label="Tables on the diagram">
            <div className={styles.checklistHeader}>
                <h3 className={controls.sectionLabel}>Tables</h3>
                <span className={styles.meta}>{plural(onDiagram.size, "table")} on the diagram</span>
                <span className={styles.spacer} />
                <button
                    type="button"
                    className={controls.iconButton}
                    aria-label="Close the table list"
                    onClick={onClose}
                >
                    <X size={13} />
                </button>
            </div>
            <label className={styles.filter}>
                <Search size={13} aria-hidden="true" />
                <input
                    type="search"
                    value={filter}
                    placeholder="Filter tables"
                    aria-label="Filter tables"
                    spellCheck={false}
                    ref={filterRef}
                    onChange={(e) => setFilter(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Escape") {
                            e.stopPropagation();
                            if (filter) setFilter("");
                            else onClose();
                        }
                    }}
                />
            </label>
            <button
                type="button"
                className={controls.button}
                disabled={related.length === 0}
                onClick={() => onAdd(related.map((k) => byKey.get(k)).filter((t): t is TableName => !!t))}
            >
                Add related tables{related.length ? ` (${related.length})` : ""}
            </button>
            <div className={styles.checklistBody}>
                {schemas.length === 0 && (
                    <p className={styles.hint}>{query ? "No tables match." : "This connection has no tables."}</p>
                )}
                {schemas.map(([schema, list]) => {
                    const checked = list.filter((t) => onDiagram.has(tableKeyOf(t.schema, t.table)));
                    return (
                        // biome-ignore lint/a11y/useSemanticElements: a labelled group of checkboxes
                        <div key={schema} role="group" aria-label={`Schema ${schema}`} className={styles.checkSchema}>
                            <div className={styles.checkSchemaHeader}>
                                <span className={styles.schemaName}>{schema}</span>
                                <span className={styles.meta}>
                                    {checked.length}/{list.length}
                                </span>
                                <span className={styles.spacer} />
                                <button
                                    type="button"
                                    className={controls.ghost}
                                    disabled={checked.length === list.length}
                                    aria-label={`Add all tables of ${schema}`}
                                    onClick={() =>
                                        onAdd(list.filter((t) => !onDiagram.has(tableKeyOf(t.schema, t.table))))
                                    }
                                >
                                    All
                                </button>
                                <button
                                    type="button"
                                    className={controls.ghost}
                                    disabled={checked.length === 0}
                                    aria-label={`Remove all tables of ${schema}`}
                                    onClick={() => onRemove(checked)}
                                >
                                    None
                                </button>
                            </div>
                            {list.map((t) => {
                                const on = onDiagram.has(tableKeyOf(t.schema, t.table));
                                return (
                                    <div key={t.table} className={styles.checkRow}>
                                        <Checkbox checked={on} onChange={(v) => (v ? onAdd([t]) : onRemove([t]))}>
                                            <span className={styles.checkName}>{t.table}</span>
                                        </Checkbox>
                                    </div>
                                );
                            })}
                        </div>
                    );
                })}
            </div>
        </section>
    );
}
