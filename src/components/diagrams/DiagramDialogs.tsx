import { useId, useMemo, useState } from "react";

import { Dialog } from "@/components/ui/Dialog";
import { Select } from "@/components/ui/Select";
import type { ConnectionsState } from "@/hooks/useConnections";
import { folderPath } from "@/lib/connections/connectionTree";
import {
    type Diagram,
    GROUP_COLOR_LABELS,
    GROUP_COLORS,
    type GroupColor,
    newDiagramName,
} from "@/lib/diagrams/diagrams";
import { errorMessage } from "@/lib/ipc/backend";
import { handleRovingKeyDown } from "@/lib/util/roving";

import styles from "@/components/diagrams/DiagramTab.module.css";
import controls from "@/components/ui/controls.module.css";

function useSaving(onClose: () => void) {
    const [saving, setSaving] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const run = async (work: () => Promise<void>) => {
        if (saving) return;
        setSaving(true);
        setProblem(null);
        try {
            await work();
            onClose();
        } catch (e) {
            setProblem(errorMessage(e));
            setSaving(false);
        }
    };
    return { saving, problem, run };
}

function Problem({ text }: { text: string | null }) {
    return text ? (
        <p className={controls.error} role="alert">
            {text}
        </p>
    ) : null;
}

function connectionOptions(connections: ConnectionsState) {
    const list = [...connections.index.connections.values()].map((c) => {
        const folder = folderPath(connections.index, c.folder_id).join(" / ");
        return { value: c.id, label: folder ? `${folder} / ${c.name}` : c.name };
    });
    list.sort((a, b) => a.label.localeCompare(b.label));
    return list;
}

/** New diagram: a name and the connection it draws from. */
export function NewDiagramDialog({
    connections,
    diagrams,
    initialConnection,
    onCreate,
    onClose,
}: {
    connections: ConnectionsState;
    diagrams: readonly Diagram[];
    initialConnection: string | null;
    onCreate: (connectionId: string, name: string) => Promise<void>;
    onClose: () => void;
}) {
    const options = useMemo(() => connectionOptions(connections), [connections]);
    const [connectionId, setConnectionId] = useState(initialConnection ?? options[0]?.value ?? "");
    const taken = diagrams.filter((d) => d.connection_id === connectionId).map((d) => d.name);
    const [name, setName] = useState(() => newDiagramName(taken));
    const { saving, problem, run } = useSaving(onClose);
    const labelId = useId();
    const trimmed = name.trim();

    return (
        <Dialog
            title="New diagram"
            onClose={onClose}
            onSubmit={() => trimmed && connectionId && void run(() => onCreate(connectionId, trimmed))}
            footer={
                <>
                    <button type="button" className={controls.button} onClick={onClose}>
                        Cancel
                    </button>
                    <button type="submit" className={controls.primary} disabled={!trimmed || !connectionId || saving}>
                        Create
                    </button>
                </>
            }
        >
            {options.length === 0 ? (
                <p className={styles.hint}>Add a connection first: diagrams draw a connection's tables.</p>
            ) : (
                <>
                    <label className={styles.field}>
                        <span>Name</span>
                        <input
                            className={controls.input}
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            spellCheck={false}
                            autoComplete="off"
                            autoFocus
                            onFocus={(e) => e.currentTarget.select()}
                        />
                    </label>
                    <div className={styles.field}>
                        <span id={labelId}>Connection</span>
                        <Select
                            value={connectionId}
                            options={options}
                            labelledBy={labelId}
                            onChange={setConnectionId}
                        />
                    </div>
                </>
            )}
            <Problem text={problem} />
        </Dialog>
    );
}

/** Rename or duplicate a diagram: just a name. */
export function DiagramNameDialog({
    title,
    action,
    initial,
    onSave,
    onClose,
}: {
    title: string;
    action: string;
    initial: string;
    onSave: (name: string) => Promise<void>;
    onClose: () => void;
}) {
    const [name, setName] = useState(initial);
    const { saving, problem, run } = useSaving(onClose);
    const trimmed = name.trim();
    return (
        <Dialog
            title={title}
            onClose={onClose}
            onSubmit={() => trimmed && void run(() => onSave(trimmed))}
            footer={
                <>
                    <button type="button" className={controls.button} onClick={onClose}>
                        Cancel
                    </button>
                    <button type="submit" className={controls.primary} disabled={!trimmed || saving}>
                        {action}
                    </button>
                </>
            }
        >
            <label className={styles.field}>
                <span>Name</span>
                <input
                    className={controls.input}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    autoFocus
                    onFocus={(e) => e.currentTarget.select()}
                />
            </label>
            <Problem text={problem} />
        </Dialog>
    );
}

/** The group colors as swatches (WAI-ARIA radio group: arrows move and pick). */
export function ColorPicker({ value, onChange }: { value: GroupColor; onChange: (color: GroupColor) => void }) {
    return (
        <div
            role="radiogroup"
            aria-label="Color"
            className={styles.swatches}
            onKeyDown={(e) => {
                const el = handleRovingKeyDown(e, '[role="radio"]', "horizontal");
                const picked = GROUP_COLORS.find((c) => c === el?.dataset.color);
                if (picked) onChange(picked);
            }}
        >
            {GROUP_COLORS.map((color) => (
                // biome-ignore lint/a11y/useSemanticElements: swatches follow the WAI-ARIA radio group pattern, like Segmented.
                <button
                    key={color}
                    type="button"
                    role="radio"
                    aria-checked={value === color}
                    aria-label={GROUP_COLOR_LABELS[color]}
                    data-color={color}
                    tabIndex={value === color ? 0 : -1}
                    className={styles.swatch}
                    style={{ background: `var(--group-${color}-bg)`, borderColor: `var(--group-${color})` }}
                    onClick={() => onChange(color)}
                >
                    <span style={{ background: `var(--group-${color})` }} />
                </button>
            ))}
        </div>
    );
}

/** Name and color for a new group of tables, or a group being edited. */
export function GroupDialog({
    title,
    action,
    initialName,
    initialColor,
    detail,
    onSave,
    onClose,
}: {
    title: string;
    action: string;
    initialName: string;
    initialColor: GroupColor;
    detail?: string;
    onSave: (name: string, color: GroupColor) => Promise<void>;
    onClose: () => void;
}) {
    const [name, setName] = useState(initialName);
    const [color, setColor] = useState<GroupColor>(initialColor);
    const { saving, problem, run } = useSaving(onClose);
    const trimmed = name.trim();
    return (
        <Dialog
            title={title}
            onClose={onClose}
            onSubmit={() => trimmed && void run(() => onSave(trimmed, color))}
            footer={
                <>
                    <button type="button" className={controls.button} onClick={onClose}>
                        Cancel
                    </button>
                    <button type="submit" className={controls.primary} disabled={!trimmed || saving}>
                        {action}
                    </button>
                </>
            }
        >
            {detail && <p className={styles.hint}>{detail}</p>}
            <label className={styles.field}>
                <span>Name</span>
                <input
                    className={controls.input}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    spellCheck={false}
                    autoComplete="off"
                    autoFocus
                    onFocus={(e) => e.currentTarget.select()}
                />
            </label>
            <div className={styles.field}>
                <span>Color</span>
                <ColorPicker value={color} onChange={setColor} />
            </div>
            <Problem text={problem} />
        </Dialog>
    );
}

/** A yes / no question with a danger or plain action. */
export function ConfirmDialog({
    title,
    text,
    action,
    danger = false,
    onConfirm,
    onClose,
}: {
    title: string;
    text: string;
    action: string;
    danger?: boolean;
    onConfirm: () => Promise<void>;
    onClose: () => void;
}) {
    const { saving, problem, run } = useSaving(onClose);
    return (
        <Dialog
            title={title}
            onClose={onClose}
            onSubmit={() => void run(onConfirm)}
            footer={
                <>
                    <button type="button" className={controls.button} onClick={onClose}>
                        Cancel
                    </button>
                    <button type="submit" className={danger ? controls.danger : controls.primary} disabled={saving}>
                        {action}
                    </button>
                </>
            }
        >
            <p className={styles.hint}>{text}</p>
            <Problem text={problem} />
        </Dialog>
    );
}

/**
 * The Explorer's "Add to diagram": the connection's diagrams to pick from, or a new one named
 * after the table.
 */
export function AddToDiagramDialog({
    table,
    diagrams,
    onAdd,
    onClose,
}: {
    table: string;
    diagrams: readonly Diagram[];
    onAdd: (target: { id: string } | { name: string }) => Promise<void>;
    onClose: () => void;
}) {
    const NEW = "";
    const [choice, setChoice] = useState<string>(diagrams[0]?.id ?? NEW);
    const [name, setName] = useState(() => newDiagramName(diagrams.map((d) => d.name)));
    const { saving, problem, run } = useSaving(onClose);
    const labelId = useId();
    const options = [
        ...diagrams.map((d) => ({ value: d.id, label: d.name })),
        { value: NEW, label: "New diagram…", muted: true },
    ];
    const creating = choice === NEW;
    const ok = !creating || name.trim() !== "";

    return (
        <Dialog
            title={`Add ${table} to a diagram`}
            onClose={onClose}
            onSubmit={() => ok && void run(() => onAdd(creating ? { name: name.trim() } : { id: choice }))}
            footer={
                <>
                    <button type="button" className={controls.button} onClick={onClose}>
                        Cancel
                    </button>
                    <button type="submit" className={controls.primary} disabled={!ok || saving}>
                        Add
                    </button>
                </>
            }
        >
            <div className={styles.field}>
                <span id={labelId}>Diagram</span>
                <Select value={choice} options={options} labelledBy={labelId} onChange={setChoice} />
            </div>
            {creating && (
                <label className={styles.field}>
                    <span>Name</span>
                    <input
                        className={controls.input}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        spellCheck={false}
                        autoComplete="off"
                    />
                </label>
            )}
            <Problem text={problem} />
        </Dialog>
    );
}
