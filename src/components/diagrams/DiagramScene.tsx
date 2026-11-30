import {
    endMarkers,
    FONTS,
    fitText,
    GROUP_TITLE,
    groupTitle,
    HEADER,
    type Measure,
    markerShape,
    markerWidth,
    PAD_X,
    type Rect,
    type Relation,
    ROW,
    type Route,
    rowMarkers,
    type TableBox,
    type TableKey,
} from "@/lib/diagrams/geometry";
import { compactCount } from "@/lib/util/numbers";

/**
 * Colors the scene paints with. The live canvas passes CSS variables; exports pass the resolved
 * colors, so the SVG stands alone. Colors go in `style`, where CSS variables work.
 */
export interface ScenePalette {
    bg: string;
    fill: string;
    header: string;
    border: string;
    text: string;
    muted: string;
    faint: string;
    line: string;
    accent: string;
    error: string;
    group: (color: string) => { line: string; fill: string };
}

export const LIVE_PALETTE: ScenePalette = {
    bg: "var(--color-bg)",
    fill: "var(--color-raised)",
    header: "var(--color-surface)",
    border: "var(--color-border)",
    text: "var(--color-text)",
    muted: "var(--color-text-muted)",
    faint: "var(--color-text-faint)",
    line: "var(--color-text-muted)",
    accent: "var(--color-changed)",
    error: "var(--color-error)",
    group: (color) => ({ line: `var(--group-${color})`, fill: `var(--group-${color}-bg)` }),
};

/** The palette with every CSS variable resolved against the document's current theme. */
export function resolvedPalette(): ScenePalette {
    const style = getComputedStyle(document.documentElement);
    const read = (name: string) => style.getPropertyValue(name).trim() || "#888";
    return {
        bg: read("--color-bg"),
        fill: read("--color-raised"),
        header: read("--color-surface"),
        border: read("--color-border"),
        text: read("--color-text"),
        muted: read("--color-text-muted"),
        faint: read("--color-text-faint"),
        line: read("--color-text-muted"),
        accent: read("--color-changed"),
        error: read("--color-error"),
        group: (color) => ({ line: read(`--group-${color}`), fill: read(`--group-${color}-bg`) }),
    };
}

export interface SceneGroup {
    id: string;
    name: string;
    color: string;
    bounds: Rect;
    count: number;
}

/** What the live canvas adds: selection, dimming, focus, and the drop target while dragging. */
export interface SceneState {
    selected: ReadonlySet<TableKey>;
    selectedRelation: string | null;
    selectedGroup: string | null;
    lit: { tables: ReadonlySet<TableKey>; relations: ReadonlySet<string> } | null;
    focused: string | null;
    focusVisible: boolean;
    dropTarget: string | null;
    ariaLabels: ReadonlyMap<string, string>;
    /** Drawn last, on top: tables being dragged. */
    raised: ReadonlySet<TableKey>;
}

interface DiagramSceneProps {
    tables: readonly TableBox[];
    relations: readonly Relation[];
    routes: ReadonlyMap<string, Route>;
    groups: readonly SceneGroup[];
    palette: ScenePalette;
    measure: Measure;
    rowCounts: boolean;
    state?: SceneState;
}

const MONO = "'Paper Mono', ui-monospace, monospace";
const DIM = 0.3;

/** Focus item ids: `t:<table key>` and `g:<group id>`. */
export const focusId = {
    table: (key: TableKey) => `t:${key}`,
    group: (id: string) => `g:${id}`,
};

function FocusRing({ rect, color }: { rect: Rect; color: string }) {
    return (
        <rect
            x={rect.x - 4}
            y={rect.y - 4}
            width={rect.width + 8}
            height={rect.height + 8}
            style={{ fill: "none", stroke: color }}
            strokeWidth={2}
            pointerEvents="none"
        />
    );
}

/** The diagram's groups, relations and tables, back to front, as SVG. */
export function DiagramScene({
    tables,
    relations,
    routes,
    groups,
    palette,
    measure,
    rowCounts,
    state,
}: DiagramSceneProps) {
    const live = state !== undefined;
    const dimTable = (key: TableKey) => (state?.lit && !state.lit.tables.has(key) ? DIM : 1);
    const ordered = state
        ? [...tables.filter((t) => !state.raised.has(t.key)), ...tables.filter((t) => state.raised.has(t.key))]
        : tables;

    return (
        <>
            {groups.map((g) => {
                const colors = palette.group(g.color);
                const title = groupTitle(g.bounds);
                const target = state?.dropTarget === g.id;
                const selected = state?.selectedGroup === g.id;
                const name = fitText(g.name, title.width - 32, FONTS.group, measure);
                return (
                    <g
                        key={g.id}
                        data-group={live ? g.id : undefined}
                        id={live ? `diagram-${focusId.group(g.id)}` : undefined}
                        role={live ? "button" : undefined}
                        aria-roledescription={live ? "table group" : undefined}
                        aria-label={
                            live
                                ? `Group ${g.name}, ${g.count} ${g.count === 1 ? "table" : "tables"}${selected ? ", selected" : ""}`
                                : undefined
                        }
                        tabIndex={live ? (state.focused === focusId.group(g.id) ? 0 : -1) : undefined}
                        opacity={state?.lit && !selected ? 0.6 : 1}
                    >
                        <rect
                            x={g.bounds.x}
                            y={g.bounds.y}
                            width={g.bounds.width}
                            height={g.bounds.height}
                            style={{ fill: colors.fill, stroke: target || selected ? palette.accent : colors.line }}
                            strokeWidth={target || selected ? 2 : 1}
                            strokeDasharray={target ? "6 4" : undefined}
                        />
                        <rect
                            data-group-title={live ? g.id : undefined}
                            x={title.x}
                            y={title.y}
                            width={title.width}
                            height={GROUP_TITLE}
                            style={{ fill: colors.fill, stroke: colors.line, cursor: live ? "move" : undefined }}
                            strokeWidth={1}
                        />
                        <rect
                            x={title.x + 10}
                            y={title.y + GROUP_TITLE / 2 - 4}
                            width={8}
                            height={8}
                            style={{ fill: colors.line }}
                            pointerEvents="none"
                        />
                        <text
                            x={title.x + 26}
                            y={title.y + GROUP_TITLE / 2}
                            dominantBaseline="central"
                            fontFamily={MONO}
                            fontSize={11}
                            fontWeight={600}
                            style={{ fill: palette.text }}
                            pointerEvents="none"
                        >
                            {name}
                        </text>
                        {state?.focusVisible && state.focused === focusId.group(g.id) && (
                            <FocusRing rect={title} color={palette.accent} />
                        )}
                    </g>
                );
            })}

            {relations.map((r) => {
                const path = routes.get(r.id);
                if (!path) return null;
                const lit = state?.lit?.relations.has(r.id) || state?.selectedRelation === r.id;
                const dimmed = state?.lit && !lit && state.selectedRelation !== r.id;
                const color = lit ? palette.accent : palette.line;
                const ends = endMarkers(r);
                const parent = markerShape(ends.parent, path.parent);
                const child = markerShape(ends.child, path.child);
                return (
                    <g key={r.id} opacity={dimmed ? DIM : 1}>
                        <path
                            d={path.d}
                            style={{ fill: "none", stroke: color }}
                            strokeWidth={lit ? 2 : 1.25}
                            strokeDasharray={r.optional ? "5 4" : undefined}
                        />
                        {[parent, child].map((m, i) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: the two ends of one relation
                            <g key={i}>
                                <path d={m.d} style={{ fill: "none", stroke: color }} strokeWidth={lit ? 2 : 1.25} />
                                {m.circle && (
                                    <circle
                                        cx={m.circle.cx}
                                        cy={m.circle.cy}
                                        r={m.circle.r}
                                        style={{ fill: palette.bg, stroke: color }}
                                        strokeWidth={1.25}
                                    />
                                )}
                            </g>
                        ))}
                        {live && (
                            <path
                                d={path.d}
                                data-relation={r.id}
                                aria-label={state.ariaLabels.get(r.id)}
                                style={{ fill: "none", stroke: "transparent", cursor: "pointer" }}
                                strokeWidth={10}
                            />
                        )}
                    </g>
                );
            })}

            {ordered.map((t) => {
                const selected = state?.selected.has(t.key) ?? false;
                const markers = markerWidth(t.rows, measure);
                const nameX = PAD_X + (markers > 0 ? markers + 4 : 0);
                const count = rowCounts && t.estimatedRows !== null ? `~${compactCount(t.estimatedRows)}` : null;
                const countWidth = count ? measure(count, FONTS.row) + 12 : 0;
                const label = fitText(t.label, t.width - PAD_X * 2 - countWidth, FONTS.name, measure);
                const borderColor = selected ? palette.accent : t.missing ? palette.error : palette.border;
                const focus = focusId.table(t.key);
                return (
                    <g
                        key={t.key}
                        transform={`translate(${t.x} ${t.y})`}
                        data-table={live ? t.key : undefined}
                        id={live ? `diagram-${focus}` : undefined}
                        role={live ? "button" : undefined}
                        aria-roledescription={live ? "table" : undefined}
                        aria-label={
                            live
                                ? `${state.ariaLabels.get(focus) ?? t.label}${selected ? ", selected" : ""}`
                                : undefined
                        }
                        tabIndex={live ? (state.focused === focus ? 0 : -1) : undefined}
                        opacity={dimTable(t.key)}
                        style={live ? { cursor: "default" } : undefined}
                    >
                        <rect
                            width={t.width}
                            height={t.height}
                            style={{ fill: palette.fill, stroke: borderColor }}
                            strokeWidth={selected ? 2 : 1}
                            strokeDasharray={t.missing ? "5 4" : undefined}
                        />
                        <rect
                            x={0.5}
                            y={0.5}
                            width={t.width - 1}
                            height={HEADER - 0.5}
                            style={{ fill: palette.header }}
                        />
                        <line x1={0} x2={t.width} y1={HEADER} y2={HEADER} style={{ stroke: palette.border }} />
                        <text
                            x={PAD_X}
                            y={HEADER / 2}
                            dominantBaseline="central"
                            fontFamily={MONO}
                            fontSize={12}
                            fontWeight={600}
                            style={{ fill: t.missing ? palette.error : palette.text }}
                        >
                            {label}
                        </text>
                        {count && (
                            <text
                                x={t.width - PAD_X}
                                y={HEADER / 2}
                                dominantBaseline="central"
                                textAnchor="end"
                                fontFamily={MONO}
                                fontSize={11}
                                style={{ fill: palette.muted }}
                            >
                                {count}
                            </text>
                        )}
                        {t.rows.length === 0 && (
                            <text
                                x={PAD_X}
                                y={HEADER + ROW / 2}
                                dominantBaseline="central"
                                fontFamily={MONO}
                                fontSize={11}
                                fontStyle="italic"
                                style={{ fill: t.missing ? palette.error : palette.faint }}
                            >
                                {t.missing ? "Missing from the schema" : "No key columns"}
                            </text>
                        )}
                        {t.rows.map((row, i) => {
                            const y = HEADER + i * ROW + ROW / 2;
                            const typeWidth = measure(row.type, FONTS.row);
                            const nameRoom = t.width - nameX - PAD_X - Math.min(typeWidth, t.width / 2) - 12;
                            const name = fitText(row.name, nameRoom, FONTS.row, measure);
                            const type = fitText(
                                row.type,
                                t.width - nameX - PAD_X - measure(name, FONTS.row) - 12,
                                FONTS.row,
                                measure,
                            );
                            let mx = PAD_X;
                            return (
                                <g key={row.name}>
                                    {rowMarkers(row).map((m) => {
                                        const x = mx;
                                        mx += measure(m, FONTS.marker) + 6;
                                        return (
                                            <text
                                                key={m}
                                                x={x}
                                                y={y}
                                                dominantBaseline="central"
                                                fontFamily={MONO}
                                                fontSize={9}
                                                fontWeight={600}
                                                style={{
                                                    fill:
                                                        m === "PK"
                                                            ? palette.text
                                                            : m === "FK"
                                                              ? palette.accent
                                                              : palette.faint,
                                                }}
                                            >
                                                {m}
                                            </text>
                                        );
                                    })}
                                    <text
                                        x={nameX}
                                        y={y}
                                        dominantBaseline="central"
                                        fontFamily={MONO}
                                        fontSize={11}
                                        fontWeight={row.pk ? 600 : 400}
                                        style={{ fill: palette.text }}
                                    >
                                        {name}
                                    </text>
                                    <text
                                        x={t.width - PAD_X}
                                        y={y}
                                        dominantBaseline="central"
                                        textAnchor="end"
                                        fontFamily={MONO}
                                        fontSize={11}
                                        style={{ fill: palette.muted }}
                                    >
                                        {type}
                                    </text>
                                </g>
                            );
                        })}
                        {state?.focusVisible && state.focused === focus && (
                            <FocusRing rect={{ x: 0, y: 0, width: t.width, height: t.height }} color={palette.accent} />
                        )}
                    </g>
                );
            })}
        </>
    );
}
