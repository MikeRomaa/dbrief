import { Plus } from "lucide-react";

import type { DiagramSelection } from "@/components/diagrams/DiagramCanvas";
import { plural } from "@/lib/connections/connectionFormat";
import { type Relation, splitTableKey, type TableBox, type TableKey, tableKeyOf } from "@/lib/diagrams/geometry";
import type { DiagramGroup, ForeignKey, TableName } from "@/lib/ipc/bindings";

import styles from "@/components/diagrams/DiagramInspector.module.css";
import controls from "@/components/ui/controls.module.css";

interface DiagramInspectorProps {
    name: string;
    connectionName: string;
    selection: DiagramSelection;
    tables: readonly TableBox[];
    relations: readonly Relation[];
    keys: readonly ForeignKey[];
    groups: readonly DiagramGroup[];
    labelOf: (key: TableKey) => string;
    onSelectTable: (key: TableKey) => void;
    onSelectRelation: (id: string) => void;
    onSelectGroup: (id: string) => void;
    onAddTable: (table: TableName) => void;
    onEditGroup: (id: string) => void;
    onUngroup: (id: string) => void;
}

const childKey = (k: ForeignKey) => tableKeyOf(k.schema, k.table);
const parentKey = (k: ForeignKey) => tableKeyOf(k.ref_schema, k.ref_table);

/**
 * The inspector's Diagram view: the selected table's foreign keys and what references it, a
 * relation's key, a group's tables and the keys crossing its edge, or the diagram's summary.
 * Table names are links that select and center the table; tables off the canvas can be added.
 */
export function DiagramInspector(props: DiagramInspectorProps) {
    const { selection, tables, keys, labelOf } = props;
    const onDiagram = new Set(tables.map((t) => t.key));
    const relationOf = (key: ForeignKey) => props.relations.find((r) => r.key === key);

    const tableLink = (tableKey: TableKey) => {
        const label = labelOf(tableKey);
        if (onDiagram.has(tableKey)) {
            return (
                <button type="button" className={styles.link} onClick={() => props.onSelectTable(tableKey)}>
                    {label}
                </button>
            );
        }
        return (
            <span className={styles.offCanvas}>
                {label}
                <span className={styles.note}> (not on the diagram)</span>
                <button
                    type="button"
                    className={controls.iconButton}
                    aria-label={`Add ${label} to the diagram`}
                    title="Add to the diagram"
                    onClick={() => props.onAddTable(splitTableKey(tableKey))}
                >
                    <Plus size={12} />
                </button>
            </span>
        );
    };

    const keyItem = (fk: ForeignKey, side: "out" | "in", key: number | string) => {
        const relation = relationOf(fk);
        const other = side === "out" ? parentKey(fk) : childKey(fk);
        return (
            <li key={key} className={styles.key}>
                <div className={styles.keyLine}>
                    <span className={styles.columns}>
                        {side === "out" ? fk.columns.join(", ") : fk.ref_columns.join(", ")}
                    </span>
                    <span className={styles.arrow} aria-hidden="true">
                        {side === "out" ? "→" : "←"}
                    </span>
                    <span className="visually-hidden">{side === "out" ? "references" : "referenced by"}</span>
                    {tableLink(other)}
                    <span className={styles.columns}>
                        ({side === "out" ? fk.ref_columns.join(", ") : fk.columns.join(", ")})
                    </span>
                </div>
                <div className={styles.rules}>
                    <span>{fk.one_to_one ? "One to one" : "One to many"}</span>
                    <span>ON DELETE {fk.on_delete}</span>
                    <span>ON UPDATE {fk.on_update}</span>
                </div>
                {(fk.name || relation) && (
                    <div className={styles.rules}>
                        {fk.name && <span className={styles.mono}>{fk.name}</span>}
                        {relation && (
                            <button
                                type="button"
                                className={styles.link}
                                onClick={() => props.onSelectRelation(relation.id)}
                            >
                                Show on the canvas
                            </button>
                        )}
                    </div>
                )}
            </li>
        );
    };

    const keyList = (title: string, list: ForeignKey[], side: "out" | "in") => (
        <section className={styles.section} aria-label={title}>
            <h3 className={controls.sectionLabel}>{title}</h3>
            {list.length === 0 ? (
                <p className={styles.note}>None</p>
            ) : (
                <ul className={styles.keys}>{list.map((fk, i) => keyItem(fk, side, i))}</ul>
            )}
        </section>
    );

    const relation = selection.relation ? props.relations.find((r) => r.id === selection.relation) : undefined;
    if (relation) {
        return (
            <div className={styles.inspector}>
                <h2 className={styles.title}>Foreign key</h2>
                <p className={styles.subtitle}>
                    {tableLink(relation.child)} references {tableLink(relation.parent)}
                </p>
                <ul className={styles.keys}>{keyItem(relation.key, "out", "only")}</ul>
                <p className={styles.note}>
                    {relation.optional ? "Optional: a column of the key can be NULL." : "Required."}
                </p>
            </div>
        );
    }

    const group = selection.group ? props.groups.find((g) => g.id === selection.group) : undefined;
    if (group) {
        const members = tables.filter((t) => t.groupId === group.id);
        const inside = new Set(members.map((t) => t.key));
        const crossing = keys.filter(
            (k) =>
                inside.has(childKey(k)) !== inside.has(parentKey(k)) &&
                (inside.has(childKey(k)) || inside.has(parentKey(k))),
        );
        return (
            <div className={styles.inspector}>
                <h2 className={styles.title}>
                    <span
                        className={styles.swatch}
                        style={{ background: `var(--group-${group.color})` }}
                        aria-hidden="true"
                    />
                    {group.name}
                </h2>
                <p className={styles.subtitle}>Group of {plural(members.length, "table")}</p>
                <div className={styles.actions}>
                    <button type="button" className={controls.button} onClick={() => props.onEditGroup(group.id)}>
                        Edit group…
                    </button>
                    <button type="button" className={controls.button} onClick={() => props.onUngroup(group.id)}>
                        Ungroup
                    </button>
                </div>
                <section className={styles.section} aria-label="Tables">
                    <h3 className={controls.sectionLabel}>Tables</h3>
                    <ul className={styles.plain}>
                        {members.map((t) => (
                            <li key={t.key}>{tableLink(t.key)}</li>
                        ))}
                    </ul>
                </section>
                {keyList(
                    "Keys out of the group",
                    crossing.filter((k) => inside.has(childKey(k))),
                    "out",
                )}
                {keyList(
                    "Keys into the group",
                    crossing.filter((k) => inside.has(parentKey(k))),
                    "in",
                )}
            </div>
        );
    }

    const selected = tables.filter((t) => selection.tables.has(t.key));
    const [only] = selected;
    if (selected.length === 1 && only) {
        const outgoing = keys.filter((k) => childKey(k) === only.key);
        const incoming = keys.filter((k) => parentKey(k) === only.key);
        const groupOf = props.groups.find((g) => g.id === only.groupId);
        return (
            <div className={styles.inspector}>
                <h2 className={styles.title}>{only.label}</h2>
                <p className={styles.subtitle}>
                    {only.missing ? "Missing from the schema" : plural(only.columnCount, "column")}
                    {groupOf && (
                        <>
                            {" · "}
                            <button
                                type="button"
                                className={styles.link}
                                onClick={() => props.onSelectGroup(groupOf.id)}
                            >
                                {groupOf.name}
                            </button>
                        </>
                    )}
                </p>
                {keyList("Foreign keys", outgoing, "out")}
                {keyList("Referenced by", incoming, "in")}
            </div>
        );
    }

    if (selected.length > 1) {
        const inside = new Set(selected.map((t) => t.key));
        const among = keys.filter((k) => inside.has(childKey(k)) && inside.has(parentKey(k)));
        return (
            <div className={styles.inspector}>
                <h2 className={styles.title}>{plural(selected.length, "table")} selected</h2>
                <section className={styles.section} aria-label="Selected tables">
                    <ul className={styles.plain}>
                        {selected.map((t) => (
                            <li key={t.key}>{tableLink(t.key)}</li>
                        ))}
                    </ul>
                </section>
                {keyList("Keys among them", among, "out")}
            </div>
        );
    }

    return (
        <div className={styles.inspector}>
            <h2 className={styles.title}>{props.name}</h2>
            <p className={styles.subtitle}>
                {props.connectionName} · {plural(tables.length, "table")} · {plural(props.relations.length, "relation")}
            </p>
            <section className={styles.section} aria-label="Groups">
                <h3 className={controls.sectionLabel}>Groups</h3>
                {props.groups.length === 0 ? (
                    <p className={styles.note}>Select tables and press ⌘G to group them.</p>
                ) : (
                    <ul className={styles.plain}>
                        {props.groups.map((g) => {
                            const count = tables.filter((t) => t.groupId === g.id).length;
                            return (
                                <li key={g.id} className={styles.groupRow}>
                                    <span
                                        className={styles.swatch}
                                        style={{ background: `var(--group-${g.color})` }}
                                        aria-hidden="true"
                                    />
                                    {count > 0 ? (
                                        <button
                                            type="button"
                                            className={styles.link}
                                            onClick={() => props.onSelectGroup(g.id)}
                                        >
                                            {g.name}
                                        </button>
                                    ) : (
                                        <span>{g.name}</span>
                                    )}
                                    <span className={styles.note}>{count > 0 ? plural(count, "table") : "empty"}</span>
                                    <span className={styles.spacer} />
                                    <button
                                        type="button"
                                        className={controls.ghost}
                                        onClick={() => props.onEditGroup(g.id)}
                                    >
                                        Edit
                                    </button>
                                    <button
                                        type="button"
                                        className={controls.ghost}
                                        onClick={() => props.onUngroup(g.id)}
                                    >
                                        {count > 0 ? "Ungroup" : "Delete"}
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </section>
            <p className={styles.note}>Select a table or relation to see its keys.</p>
        </div>
    );
}
