import { FONTS, fitText, type Measure, type Rect, roundedPath } from "@/lib/diagrams/geometry";
import { changeTint, type NodeMatch, nodeChange } from "@/lib/explain/compare";
import { type BoxText, boxText, type GraphLayout, overlayText } from "@/lib/explain/graph";
import { type Metric, metricShares, type Plan, type PlanNode } from "@/lib/explain/plan";

/**
 * The Graph view's boxes and arrows as SVG, back to front. The live canvas passes CSS variables;
 * image exports pass resolved colors, so the SVG stands alone (as with diagrams).
 */

export interface ExplainPalette {
    bg: string;
    fill: string;
    header: string;
    border: string;
    text: string;
    muted: string;
    faint: string;
    line: string;
    accent: string;
    worse: string;
    better: string;
}

export const LIVE_EXPLAIN_PALETTE: ExplainPalette = {
    bg: "var(--color-bg)",
    fill: "var(--color-raised)",
    header: "var(--color-surface)",
    border: "var(--color-border)",
    text: "var(--color-text)",
    muted: "var(--color-text-muted)",
    faint: "var(--color-text-faint)",
    line: "var(--color-text-muted)",
    accent: "var(--color-changed)",
    worse: "var(--color-error)",
    better: "var(--color-added)",
};

/** The palette with every CSS variable resolved against the document's current theme. */
export function resolvedExplainPalette(): ExplainPalette {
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
        worse: read("--color-error"),
        better: read("--color-added"),
    };
}

const MONO = "'Paper Mono', ui-monospace, monospace";
const STRIP = 6;
const PAD = 12;
const TITLE_Y = 20;
const LINE_Y = 40;
const LINE_H = 15;
const LINE_FONT = '11px "Paper Mono", ui-monospace, monospace';

/** The Compare overlay: the other run, and which of its nodes match this plan's. */
export interface Overlay {
    before: Plan;
    match: NodeMatch;
}

/** What the live canvas adds: selection, focus, ARIA labels. */
export interface ExplainSceneState {
    selected: number | null;
    focused: number | null;
    focusVisible: boolean;
    ariaLabels: ReadonlyMap<number, string>;
    /** Nodes with no counterpart in the compared run. */
    unmatched: ReadonlySet<number> | null;
    idPrefix: string;
}

interface ExplainSceneProps {
    plan: Plan;
    layout: GraphLayout;
    metric: Metric;
    palette: ExplainPalette;
    measure: Measure;
    overlay?: Overlay | null;
    state?: ExplainSceneState;
}

function strip(
    plan: Plan,
    node: PlanNode,
    metric: Metric,
    shares: number[],
    palette: ExplainPalette,
    overlay?: Overlay | null,
) {
    if (plan.engine === "sqlite") return node.fullScan ? { color: palette.worse, opacity: 0.8 } : null;
    if (overlay) {
        const before = overlay.match.back.get(node.id);
        const b = before === undefined ? undefined : overlay.before.nodes[before];
        if (!b) return null;
        const tint = changeTint(nodeChange(overlay.before, b, plan, node, metric));
        if (tint.direction === "same") return null;
        return { color: tint.direction === "worse" ? palette.worse : palette.better, opacity: tint.strength };
    }
    const share = shares[node.id] ?? 0;
    return share > 0 ? { color: palette.accent, opacity: 0.12 + 0.88 * share } : null;
}

function textOf(plan: Plan, node: PlanNode, metric: Metric, overlay?: Overlay | null): BoxText {
    if (overlay) {
        const before = overlay.match.back.get(node.id);
        const b = before === undefined ? undefined : overlay.before.nodes[before];
        if (b) {
            const text = overlayText(overlay.before, b, plan, node, metric);
            const tint = changeTint(nodeChange(overlay.before, b, plan, node, metric));
            if (tint.arrow) text.lines[0] = `${tint.arrow} ${text.lines[0]}`;
            return text;
        }
    }
    return boxText(plan, node, metric);
}

/** An arrow head pointing up into a parent's bottom edge at `x, y`. */
function head(x: number, y: number, width: number): string {
    const w = 3 + width;
    return `M${x - w},${y + w * 1.4} L${x},${y} L${x + w},${y + w * 1.4} Z`;
}

export function ExplainScene({ plan, layout, metric, palette, measure, overlay, state }: ExplainSceneProps) {
    const live = state !== undefined;
    const shares = plan.engine === "sqlite" ? [] : metricShares(plan, metric);
    const width = (layout.boxes[0]?.width ?? 0) - PAD * 2 - STRIP;

    return (
        <>
            {layout.links.map((link) => {
                const [from, to] = link.points as [{ x: number; y: number }, { x: number; y: number }];
                const bend = Math.max(60, Math.abs(to.x - from.x) / 2);
                return (
                    <path
                        key={`cte-${link.from}`}
                        d={`M${from.x},${from.y} C${from.x + bend},${from.y} ${to.x - bend},${to.y} ${to.x},${to.y}`}
                        style={{ fill: "none", stroke: palette.faint }}
                        strokeWidth={1.25}
                        strokeDasharray="4 4"
                    />
                );
            })}

            {layout.edges.map((edge) => {
                const end = edge.points[edge.points.length - 1] as { x: number; y: number };
                const start = edge.points[0] as { x: number; y: number };
                const lit = state && (state.selected === edge.from || state.selected === edge.to);
                const color = lit ? palette.accent : palette.line;
                return (
                    <g key={`e-${edge.from}`}>
                        <path
                            d={roundedPath(edge.points, 8)}
                            style={{ fill: "none", stroke: color }}
                            strokeWidth={edge.width}
                            strokeDasharray={edge.dashed ? "6 4" : undefined}
                            strokeLinejoin="round"
                        />
                        <path d={head(end.x, end.y, edge.width)} style={{ fill: color }} />
                        {edge.rowsText && (
                            <text
                                x={start.x + 6 + edge.width / 2}
                                y={start.y - 8}
                                fontFamily={MONO}
                                fontSize={10}
                                style={{ fill: palette.muted }}
                            >
                                {edge.rowsText}
                            </text>
                        )}
                        {edge.label && (
                            <text
                                x={start.x - 6 - edge.width / 2}
                                y={start.y - 8}
                                textAnchor="end"
                                fontFamily={MONO}
                                fontSize={10}
                                fontStyle="italic"
                                style={{ fill: palette.muted }}
                            >
                                {edge.label}
                            </text>
                        )}
                    </g>
                );
            })}

            {layout.boxes.map((box) => {
                const node = plan.nodes[box.id] as PlanNode;
                const text = textOf(plan, node, metric, overlay);
                const tint = strip(plan, node, metric, shares, palette, overlay);
                const selected = state?.selected === box.id;
                const unmatched = state?.unmatched?.has(box.id) ?? false;
                const dim = node.neverExecuted ? 0.55 : 1;
                const lines = [...text.lines];
                if (unmatched) lines.push("Only in this run");
                return (
                    <g
                        key={box.id}
                        transform={`translate(${box.x} ${box.y})`}
                        data-node={live ? box.id : undefined}
                        id={live ? `${state.idPrefix}-${box.id}` : undefined}
                        role={live ? "button" : undefined}
                        aria-roledescription={live ? "plan node" : undefined}
                        aria-label={
                            live
                                ? `${state.ariaLabels.get(box.id) ?? node.label}${box.hidden ? `, ${box.hidden} nodes hidden` : ""}${unmatched ? ", only in this run" : ""}${selected ? ", selected" : ""}`
                                : undefined
                        }
                        tabIndex={live ? (state.focused === box.id ? 0 : -1) : undefined}
                        opacity={dim}
                    >
                        <title>{node.label}</title>
                        <rect
                            width={box.width}
                            height={box.height}
                            style={{ fill: palette.fill, stroke: selected ? palette.accent : palette.border }}
                            strokeWidth={selected ? 2 : 1}
                            strokeDasharray={unmatched ? "5 4" : undefined}
                        />
                        <rect x={0.5} y={0.5} width={STRIP} height={box.height - 1} style={{ fill: palette.header }} />
                        {tint && (
                            <rect
                                x={0.5}
                                y={0.5}
                                width={STRIP}
                                height={box.height - 1}
                                style={{ fill: tint.color }}
                                fillOpacity={tint.opacity}
                            />
                        )}
                        <text
                            x={STRIP + PAD}
                            y={TITLE_Y}
                            dominantBaseline="central"
                            fontFamily={MONO}
                            fontSize={12}
                            fontWeight={600}
                            style={{ fill: palette.text }}
                        >
                            {fitText(text.title, width, FONTS.name, measure)}
                        </text>
                        {lines.slice(0, 4).map((line, i) => (
                            <text
                                // biome-ignore lint/suspicious/noArrayIndexKey: a box's lines, in order
                                key={i}
                                x={STRIP + PAD}
                                y={LINE_Y + i * LINE_H}
                                dominantBaseline="central"
                                fontFamily={MONO}
                                fontSize={11}
                                style={{ fill: i === 0 && !node.neverExecuted ? palette.text : palette.muted }}
                            >
                                {fitText(line, width, LINE_FONT, measure)}
                            </text>
                        ))}
                        {box.hidden > 0 && (
                            <g transform={`translate(${box.width - 40} ${box.height - 10})`}>
                                <rect
                                    width={36}
                                    height={18}
                                    style={{ fill: palette.header, stroke: palette.border }}
                                    strokeWidth={1}
                                />
                                <text
                                    x={18}
                                    y={9}
                                    dominantBaseline="central"
                                    textAnchor="middle"
                                    fontFamily={MONO}
                                    fontSize={10}
                                    style={{ fill: palette.muted }}
                                >
                                    +{box.hidden}
                                </text>
                            </g>
                        )}
                        {state?.focusVisible && state.focused === box.id && (
                            <rect
                                x={-4}
                                y={-4}
                                width={box.width + 8}
                                height={box.height + 8}
                                style={{ fill: "none", stroke: palette.accent }}
                                strokeWidth={2}
                                pointerEvents="none"
                            />
                        )}
                    </g>
                );
            })}
        </>
    );
}

/** The header strip of an exported image: one line per run. */
export const HEADER_LINE = 18;

export function ExportHeader({ area, lines, palette }: { area: Rect; lines: string[]; palette: ExplainPalette }) {
    return (
        <g>
            {lines.map((line, i) => (
                <text
                    // biome-ignore lint/suspicious/noArrayIndexKey: header lines, in order
                    key={i}
                    x={area.x + 24}
                    y={area.y + 24 + i * HEADER_LINE}
                    dominantBaseline="central"
                    fontFamily={MONO}
                    fontSize={i === 0 ? 12 : 11}
                    fontWeight={i === 0 ? 600 : 400}
                    style={{ fill: i === 0 ? palette.text : palette.muted }}
                >
                    {line}
                </text>
            ))}
        </g>
    );
}
