import {
    type KeyboardEvent,
    type MouseEvent as ReactMouseEvent,
    type PointerEvent as ReactPointerEvent,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";

import { DiagramScene, focusId, LIVE_PALETTE, type SceneGroup } from "@/components/diagrams/DiagramScene";
import {
    boxHits,
    center,
    combineSelection,
    dragTarget,
    type FocusItem,
    focusOrder,
    GRID,
    type Measure,
    moveTables,
    type Point,
    panBy,
    type Rect,
    type Relation,
    type Route,
    rectBetween,
    type SelectMode,
    type Size,
    type TableBox,
    type TableKey,
    toCanvas,
    type View,
    viewBox,
    zoomAt,
} from "@/lib/diagrams/geometry";

import styles from "@/components/diagrams/DiagramTab.module.css";

export interface DiagramSelection {
    tables: ReadonlySet<TableKey>;
    relation: string | null;
    group: string | null;
}

export const NO_SELECTION: DiagramSelection = { tables: new Set(), relation: null, group: null };

export type CanvasTarget =
    | { kind: "table"; key: TableKey }
    | { kind: "group"; id: string }
    | { kind: "relation"; id: string }
    | { kind: "canvas" };

interface DiagramCanvasProps {
    label: string;
    tables: readonly TableBox[];
    relations: readonly Relation[];
    routes: ReadonlyMap<string, Route>;
    groups: readonly SceneGroup[];
    groupIds: readonly string[];
    ariaLabels: ReadonlyMap<string, string>;
    lit: { tables: ReadonlySet<TableKey>; relations: ReadonlySet<string> } | null;
    measure: Measure;
    rowCounts: boolean;
    snap: boolean;
    view: View;
    onView: (view: View) => void;
    onSize: (size: Size) => void;
    selection: DiagramSelection;
    onSelect: (selection: DiagramSelection) => void;
    /** Live positions while dragging (`null` when the drag ends or is canceled), and the group it would join. */
    onDrag: (positions: Map<TableKey, Point> | null, target: string | null) => void;
    /** A drag or arrow-key move ended. `group` is the group the tables land in, or `undefined` to keep theirs. */
    onMoved: (positions: Map<TableKey, Point>, keys: TableKey[], group?: string | null) => void;
    onOpen: (key: TableKey) => void;
    onRemove: (keys: TableKey[]) => void;
    onGroup: (keys: TableKey[]) => void;
    onUngroup: (id: string) => void;
    onContextMenu: (target: CanvasTarget, at: { x: number; y: number }) => void;
    onAnnounce: (text: string) => void;
}

type Drag =
    | {
          kind: "tables";
          keys: TableKey[];
          anchor: TableKey;
          start: Map<TableKey, Point>;
          from: Point;
          moved: boolean;
          group: string | null;
          /** The table clicked, and whether a click without moving should select only it. */
          clicked: TableKey;
          collapse: boolean;
      }
    | { kind: "marquee"; from: Point; to: Point; mode: SelectMode; previous: DiagramSelection }
    | { kind: "pan"; last: Point };

const EDGE = 28;
const EDGE_SPEED = 12;
const CLICK_SLOP = 3;
const ZOOM_STEP = 1.25;

const modeOf = (e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }): SelectMode =>
    e.metaKey || e.ctrlKey ? "toggle" : e.shiftKey ? "add" : "replace";

/** A pointer position relative to the canvas element's top-left corner. */
function localPoint(el: Element | null, e: { clientX: number; clientY: number }): Point {
    const rect = el?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
}

const itemId = (item: FocusItem) => (item.kind === "table" ? focusId.table(item.key) : focusId.group(item.id));

/**
 * The diagram canvas: one SVG whose viewBox pans and zooms. Dragging on empty canvas draws a
 * selection box; scroll, Space-drag and middle-drag pan; pinch and ⌘-scroll zoom about the pointer.
 * Tables and group titles drag (snapping to the grid when on). The keyboard model is a roving focus
 * over groups and tables, in `focusOrder`.
 */
export function DiagramCanvas(props: DiagramCanvasProps) {
    const { tables, view, selection, snap } = props;
    const ref = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState<Size>({ width: 0, height: 0 });
    const [drag, setDrag] = useState<Drag | null>(null);
    const [focused, setFocused] = useState<string | null>(null);
    const [focusVisible, setFocusVisible] = useState(false);
    const [target, setTarget] = useState<string | null>(null);
    const space = useRef(false);
    const pointer = useRef<Point | null>(null);
    const latest = useRef(props);
    latest.current = props;
    const viewRef = useRef(view);
    viewRef.current = view;

    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const observer = new ResizeObserver(() => {
            const next = { width: el.clientWidth, height: el.clientHeight };
            setSize(next);
            latest.current.onSize(next);
        });
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    const order = useMemo(() => focusOrder(tables, props.groupIds), [tables, props.groupIds]);
    const tabStop = focused && order.some((i) => itemId(i) === focused) ? focused : order[0] ? itemId(order[0]) : null;

    const local = (e: { clientX: number; clientY: number }): Point => localPoint(ref.current, e);
    const canvasPoint = (screen: Point) => toCanvas(viewRef.current, size, screen);

    // Wheel and pinch need non-passive listeners to keep the page from scrolling or zooming.
    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const onWheel = (e: WheelEvent) => {
            e.preventDefault();
            const at = localPoint(el, e);
            const v = viewRef.current;
            const box = { width: el.clientWidth, height: el.clientHeight };
            if (e.ctrlKey || e.metaKey) {
                latest.current.onView(zoomAt(v, box, at, Math.exp(-e.deltaY * 0.01)));
            } else {
                const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
                const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY;
                latest.current.onView(panBy(v, dx, dy));
            }
        };
        // WebKit's pinch: gesture events with a scale since the gesture began.
        let gestureScale = 1;
        const onGestureStart = (e: Event) => {
            e.preventDefault();
            gestureScale = 1;
        };
        const onGestureChange = (e: Event) => {
            e.preventDefault();
            const g = e as Event & { scale: number; clientX: number; clientY: number };
            const factor = g.scale / gestureScale;
            gestureScale = g.scale;
            const box = { width: el.clientWidth, height: el.clientHeight };
            latest.current.onView(zoomAt(viewRef.current, box, localPoint(el, g), factor));
        };
        el.addEventListener("wheel", onWheel, { passive: false });
        el.addEventListener("gesturestart", onGestureStart);
        el.addEventListener("gesturechange", onGestureChange);
        return () => {
            el.removeEventListener("wheel", onWheel);
            el.removeEventListener("gesturestart", onGestureStart);
            el.removeEventListener("gesturechange", onGestureChange);
        };
    }, []);

    // A selection box near the edge scrolls the view, so the box can grow past it.
    const marquee = drag?.kind === "marquee";
    useEffect(() => {
        if (!marquee) return;
        let frame = 0;
        const tick = () => {
            const p = pointer.current;
            const el = ref.current;
            if (p && el) {
                const w = el.clientWidth;
                const h = el.clientHeight;
                const dx = p.x < EDGE ? -EDGE_SPEED : p.x > w - EDGE ? EDGE_SPEED : 0;
                const dy = p.y < EDGE ? -EDGE_SPEED : p.y > h - EDGE ? EDGE_SPEED : 0;
                if (dx || dy) {
                    const next = panBy(viewRef.current, dx, dy);
                    viewRef.current = next;
                    latest.current.onView(next);
                    setDrag((d) =>
                        d?.kind === "marquee" ? { ...d, to: toCanvas(next, { width: w, height: h }, p) } : d,
                    );
                }
            }
            frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(frame);
    }, [marquee]);

    const select = (next: DiagramSelection) => props.onSelect(next);

    const marqueeHits = (d: Extract<Drag, { kind: "marquee" }>) => {
        const box = rectBetween(d.from, d.to);
        return combineSelection(d.previous.tables, boxHits(box, tables), d.mode);
    };

    const startTableDrag = (key: TableKey, at: Point, e: ReactPointerEvent) => {
        const mode = modeOf(e);
        let chosen = selection.tables;
        let collapse = false;
        if (mode === "toggle") {
            chosen = combineSelection(selection.tables, [key], "toggle");
        } else if (mode === "add") {
            chosen = combineSelection(selection.tables, [key], "add");
        } else if (!selection.tables.has(key)) {
            chosen = new Set([key]);
        } else {
            collapse = selection.tables.size > 1;
        }
        select({ tables: chosen, relation: null, group: null });
        setFocused(focusId.table(key));
        if (!chosen.has(key)) return;
        const keys = [...chosen];
        const start = new Map(tables.filter((t) => chosen.has(t.key)).map((t) => [t.key, { x: t.x, y: t.y }]));
        setDrag({
            kind: "tables",
            keys,
            anchor: key,
            start,
            from: at,
            moved: false,
            group: null,
            clicked: key,
            collapse,
        });
    };

    const startGroupDrag = (id: string, at: Point) => {
        const members = tables.filter((t) => t.groupId === id);
        select({ tables: new Set(), relation: null, group: id });
        setFocused(focusId.group(id));
        const first = members[0];
        if (!first) return;
        const start = new Map(members.map((t) => [t.key, { x: t.x, y: t.y }]));
        setDrag({
            kind: "tables",
            keys: members.map((t) => t.key),
            anchor: first.key,
            start,
            from: at,
            moved: false,
            group: id,
            clicked: first.key,
            collapse: false,
        });
    };

    const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (drag) return;
        setFocusVisible(false);
        const screen = local(e);
        pointer.current = screen;
        const at = canvasPoint(screen);
        const el = e.target as Element;
        if (e.button === 1 || (e.button === 0 && space.current)) {
            e.preventDefault();
            ref.current?.setPointerCapture(e.pointerId);
            setDrag({ kind: "pan", last: screen });
            return;
        }
        if (e.button !== 0) return;
        ref.current?.focus({ preventScroll: true });
        ref.current?.setPointerCapture(e.pointerId);

        const table = el.closest<SVGGElement>("[data-table]")?.dataset.table;
        if (table) return startTableDrag(table, at, e);
        const groupTitle = el.closest<SVGElement>("[data-group-title]")?.dataset.groupTitle;
        if (groupTitle) return startGroupDrag(groupTitle, at);
        const relation = el.closest<SVGElement>("[data-relation]")?.dataset.relation;
        if (relation) {
            select({ tables: new Set(), relation, group: null });
            return;
        }
        setDrag({ kind: "marquee", from: at, to: at, mode: modeOf(e), previous: selection });
    };

    const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
        const screen = local(e);
        pointer.current = screen;
        if (!drag) return;
        if (drag.kind === "pan") {
            props.onView(panBy(viewRef.current, drag.last.x - screen.x, drag.last.y - screen.y));
            setDrag({ ...drag, last: screen });
            return;
        }
        const at = canvasPoint(screen);
        if (drag.kind === "marquee") {
            const next = { ...drag, to: at };
            setDrag(next);
            select({ tables: marqueeHits(next), relation: null, group: null });
            return;
        }
        const dx = at.x - drag.from.x;
        const dy = at.y - drag.from.y;
        if (!drag.moved && Math.hypot(dx, dy) * viewRef.current.zoom < CLICK_SLOP) return;
        const moved = moveTables(drag.start, drag.keys, drag.anchor, dx, dy, snap);
        if (!drag.moved) setDrag({ ...drag, moved: true });
        let landing: string | null = null;
        if (drag.group === null) {
            const anchor = tables.find((t) => t.key === drag.anchor);
            const p = moved.get(drag.anchor);
            if (anchor && p) {
                const c = center({ ...anchor, x: p.x, y: p.y });
                landing = dragTarget(c, new Set(drag.keys), tables, props.groupIds).target;
            }
        }
        setTarget(landing);
        props.onDrag(moved, landing);
    };

    const finish = (cancel: boolean) => {
        if (!drag) return;
        setDrag(null);
        setTarget(null);
        if (drag.kind === "marquee") {
            if (cancel) select(drag.previous);
            else {
                const hits = marqueeHits(drag);
                if (hits.size > 1) props.onAnnounce(`${hits.size} tables selected`);
            }
            return;
        }
        if (drag.kind !== "tables") return;
        if (!drag.moved) {
            props.onDrag(null, null);
            if (!cancel && drag.collapse) select({ tables: new Set([drag.clicked]), relation: null, group: null });
            return;
        }
        if (cancel) {
            props.onDrag(null, null);
            return;
        }
        const at = pointer.current ? canvasPoint(pointer.current) : drag.from;
        const moved = moveTables(drag.start, drag.keys, drag.anchor, at.x - drag.from.x, at.y - drag.from.y, snap);
        props.onDrag(null, null);
        props.onMoved(moved, drag.keys, drag.group === null ? target : undefined);
    };

    const items = order;
    const focusItem = (id: string | null) => {
        setFocused(id);
        if (!id) return;
        requestAnimationFrame(() => document.getElementById(`diagram-${id}`)?.focus({ preventScroll: true }));
    };

    const moveByKeys = (dx: number, dy: number, item: FocusItem | undefined) => {
        let keys: TableKey[];
        if (selection.group) {
            keys = tables.filter((t) => t.groupId === selection.group).map((t) => t.key);
        } else if (selection.tables.size > 0) {
            keys = [...selection.tables];
        } else if (item?.kind === "table") {
            keys = [item.key];
        } else if (item?.kind === "group") {
            keys = tables.filter((t) => t.groupId === item.id).map((t) => t.key);
        } else return;
        const start = new Map(tables.filter((t) => keys.includes(t.key)).map((t) => [t.key, { x: t.x, y: t.y }]));
        const anchor = keys[0];
        if (!anchor) return;
        const moved = moveTables(start, keys, anchor, dx, dy, false);
        props.onMoved(moved, keys);
    };

    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        if (e.key === " " && !e.repeat && e.target === ref.current) space.current = true;
        const mod = e.metaKey || e.ctrlKey;
        const index = items.findIndex((i) => itemId(i) === tabStop);
        const item = items[index];
        setFocusVisible(true);

        if (e.key === "Escape") {
            if (drag) {
                e.preventDefault();
                finish(true);
                return;
            }
            if (selection.tables.size || selection.relation || selection.group) {
                e.preventDefault();
                select({ tables: new Set(), relation: null, group: null });
            }
            return;
        }
        if (e.key === "Tab") {
            // From the canvas itself, Tab enters at the current item; past the ends, focus leaves.
            const onCanvas = document.activeElement === ref.current;
            const next = onCanvas ? (e.shiftKey ? undefined : item) : items[index + (e.shiftKey ? -1 : 1)];
            if (!next) return;
            e.preventDefault();
            focusItem(itemId(next));
            return;
        }
        if (mod && (e.key === "=" || e.key === "+")) {
            e.preventDefault();
            props.onView(zoomAt(view, size, { x: size.width / 2, y: size.height / 2 }, ZOOM_STEP));
            return;
        }
        if (mod && e.key === "-") {
            e.preventDefault();
            props.onView(zoomAt(view, size, { x: size.width / 2, y: size.height / 2 }, 1 / ZOOM_STEP));
            return;
        }
        if (mod && e.key.toLowerCase() === "a") {
            e.preventDefault();
            select({ tables: new Set(tables.map((t) => t.key)), relation: null, group: null });
            props.onAnnounce(`All ${tables.length} tables selected`);
            return;
        }
        if (mod && e.key.toLowerCase() === "g") {
            e.preventDefault();
            if (e.shiftKey) {
                const group =
                    selection.group ??
                    (item?.kind === "group" ? item.id : null) ??
                    tables.find((t) => selection.tables.has(t.key))?.groupId ??
                    null;
                if (group) props.onUngroup(group);
            } else {
                const keys = selection.tables.size ? [...selection.tables] : item?.kind === "table" ? [item.key] : [];
                if (keys.length) props.onGroup(keys);
            }
            return;
        }
        if (e.key.startsWith("Arrow")) {
            e.preventDefault();
            const step = GRID * (e.shiftKey ? 5 : 1);
            const [dx, dy] =
                e.key === "ArrowLeft"
                    ? [-step, 0]
                    : e.key === "ArrowRight"
                      ? [step, 0]
                      : e.key === "ArrowUp"
                        ? [0, -step]
                        : [0, step];
            moveByKeys(dx, dy, item);
            return;
        }
        if (!item) return;
        if (e.key === "Enter") {
            e.preventDefault();
            if (item.kind === "table") props.onOpen(item.key);
            return;
        }
        if (e.key === " ") {
            if (document.activeElement === ref.current) return;
            e.preventDefault();
            if (item.kind === "group") {
                select({ tables: new Set(), relation: null, group: item.id });
            } else {
                const mode: SelectMode = e.shiftKey ? "toggle" : "replace";
                select({ tables: combineSelection(selection.tables, [item.key], mode), relation: null, group: null });
            }
            return;
        }
        if (e.key === "Delete" || e.key === "Backspace") {
            e.preventDefault();
            if (selection.group) props.onUngroup(selection.group);
            else if (selection.tables.size) props.onRemove([...selection.tables]);
            else if (item.kind === "table") props.onRemove([item.key]);
            return;
        }
        if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
            e.preventDefault();
            const el = document.getElementById(`diagram-${itemId(item)}`)?.getBoundingClientRect();
            const at = el ? { x: el.left + 16, y: el.top + 16 } : { x: 0, y: 0 };
            props.onContextMenu(
                item.kind === "table" ? { kind: "table", key: item.key } : { kind: "group", id: item.id },
                at,
            );
        }
    };

    const onContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
        e.preventDefault();
        const el = e.target as Element;
        const at = { x: e.clientX, y: e.clientY };
        const table = el.closest<SVGGElement>("[data-table]")?.dataset.table;
        if (table) {
            if (!selection.tables.has(table)) select({ tables: new Set([table]), relation: null, group: null });
            return props.onContextMenu({ kind: "table", key: table }, at);
        }
        const group = el.closest<SVGElement>("[data-group]")?.dataset.group;
        if (group) {
            select({ tables: new Set(), relation: null, group });
            return props.onContextMenu({ kind: "group", id: group }, at);
        }
        const relation = el.closest<SVGElement>("[data-relation]")?.dataset.relation;
        if (relation) {
            select({ tables: new Set(), relation, group: null });
            return props.onContextMenu({ kind: "relation", id: relation }, at);
        }
        props.onContextMenu({ kind: "canvas" }, at);
    };

    const box: Rect | null = drag?.kind === "marquee" ? rectBetween(drag.from, drag.to) : null;
    const vb = size.width > 0 ? viewBox(view, size) : { x: 0, y: 0, width: 1, height: 1 };
    const raised = drag?.kind === "tables" && drag.moved ? new Set(drag.keys) : new Set<TableKey>();
    const showGrid = snap && view.zoom >= 0.5;
    const cursor = drag?.kind === "pan" ? "grabbing" : space.current ? "grab" : undefined;

    return (
        <div
            ref={ref}
            role="application"
            aria-label={props.label}
            aria-roledescription="diagram"
            tabIndex={items.length ? -1 : 0}
            className={styles.canvas}
            style={{ cursor }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={() => finish(false)}
            onPointerCancel={() => finish(true)}
            onLostPointerCapture={() => drag && finish(false)}
            onDoubleClick={(e) => {
                const table = (e.target as Element).closest<SVGGElement>("[data-table]")?.dataset.table;
                if (table) props.onOpen(table);
            }}
            onKeyDown={onKeyDown}
            onKeyUp={(e) => {
                if (e.key === " ") space.current = false;
            }}
            onBlur={() => {
                space.current = false;
            }}
            onFocus={(e) => {
                const id = (e.target as Element).id;
                if (id.startsWith("diagram-")) setFocused(id.slice("diagram-".length));
            }}
            onContextMenu={onContextMenu}
        >
            <svg
                className={styles.svg}
                viewBox={`${vb.x} ${vb.y} ${vb.width} ${vb.height}`}
                width={size.width}
                height={size.height}
            >
                <title>{props.label}</title>
                <defs>
                    <pattern id="diagram-grid" width={GRID} height={GRID} patternUnits="userSpaceOnUse">
                        <circle
                            cx={0.75}
                            cy={0.75}
                            r={0.75 / Math.max(view.zoom, 0.5)}
                            style={{ fill: "var(--color-border)" }}
                        />
                    </pattern>
                </defs>
                {showGrid && (
                    <rect
                        x={vb.x}
                        y={vb.y}
                        width={vb.width}
                        height={vb.height}
                        fill="url(#diagram-grid)"
                        pointerEvents="none"
                    />
                )}
                <DiagramScene
                    tables={tables}
                    relations={props.relations}
                    routes={props.routes}
                    groups={props.groups}
                    palette={LIVE_PALETTE}
                    measure={props.measure}
                    rowCounts={props.rowCounts}
                    state={{
                        selected: selection.tables,
                        selectedRelation: selection.relation,
                        selectedGroup: selection.group,
                        lit: props.lit,
                        focused: tabStop,
                        focusVisible,
                        dropTarget: target,
                        ariaLabels: props.ariaLabels,
                        raised,
                    }}
                />
                {box && (
                    <rect
                        x={box.x}
                        y={box.y}
                        width={box.width}
                        height={box.height}
                        style={{ fill: "var(--color-changed-bg)", stroke: "var(--color-changed)" }}
                        strokeWidth={1 / view.zoom}
                        pointerEvents="none"
                    />
                )}
            </svg>
        </div>
    );
}
