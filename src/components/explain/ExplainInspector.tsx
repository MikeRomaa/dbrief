import { nodeFields, pairFields } from "@/lib/explain/inspector";
import type { Plan, PlanNode } from "@/lib/explain/plan";

import styles from "@/components/explain/ExplainInspector.module.css";

/**
 * The inspector's Explain view for the selected node: its fields in groups. In Compare, both runs'
 * fields side by side (this run first), for the node and its match in the other run.
 */
interface ExplainInspectorProps {
    plan: Plan;
    node: PlanNode | null;
    compare: { plan: Plan; node: PlanNode | null; label: string } | null;
    label: string;
}

export function ExplainInspector({ plan, node, compare, label }: ExplainInspectorProps) {
    if (!node) {
        return <p className={styles.placeholder}>Select a node in the plan to see its details.</p>;
    }

    if (compare) {
        const groups = pairFields(nodeFields(plan, node), compare.node ? nodeFields(compare.plan, compare.node) : []);
        return (
            <div className={styles.inspector}>
                <p className={styles.title}>{node.label}</p>
                {!compare.node && <p className={styles.note}>This node is only in this run.</p>}
                {groups.map((g) => (
                    <table key={g.title} className={styles.pairs}>
                        <caption className={styles.group}>{g.title}</caption>
                        <thead>
                            <tr>
                                <th scope="col">
                                    <span className="visually-hidden">Field</span>
                                </th>
                                <th scope="col">{label}</th>
                                <th scope="col">{compare.label}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {g.rows.map((r) => (
                                <tr key={r.label} data-changed={r.after !== r.before || undefined}>
                                    <th scope="row">{r.label}</th>
                                    <td>{r.after || "—"}</td>
                                    <td>{r.before || "—"}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                ))}
            </div>
        );
    }

    return (
        <div className={styles.inspector}>
            <p className={styles.title}>{node.label}</p>
            {nodeFields(plan, node).map((g) => (
                <section key={g.title} aria-label={g.title}>
                    <h3 className={styles.group}>{g.title}</h3>
                    <dl className={styles.fields}>
                        {g.fields.map((f) => (
                            <div key={f.label} className={styles.field}>
                                <dt>{f.label}</dt>
                                <dd>{f.value}</dd>
                            </div>
                        ))}
                    </dl>
                </section>
            ))}
        </div>
    );
}
