import {
    type KeyboardEvent,
    type PointerEvent as ReactPointerEvent,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from "react";

import { ExplainScene, LIVE_EXPLAIN_PALETTE, type Overlay } from "@/components/explain/ExplainScene";
import {
    centerOn,
    fitView,
    inflate,
    type Point,
    panBy,
    type Size,
    type View,
    viewBox,
    zoomAt,
} from "@/lib/diagrams/geometry";
import { type GraphKey, type GraphLayout, graphMove } from "@/lib/explain/graph";
import type { Metric, Plan } from "@/lib/explain/plan";
import { measureText } from "@/lib/image";

import styles from "@/components/explain/ExplainTab.module.css";

interface ExplainGraphProps {
    label: string;
    plan: Plan;
    layout: GraphLayout;
    metric: Metric;
    overlay?: Overlay | null;
    unmatched?: ReadonlySet<number> | null;
    ariaLabels: ReadonlyMap<number, string>;
    hidden: ReadonlySet<number>;
    selected: number | null;
    onSelect: (id: number) => void;
    onToggleHidden: (id: number) => void;
    view: View | null;
    onView: (view: View) => void;
    idPrefix: string;
}

const CLICK_SLOP = 3;
const ZOOM_STEP = 1.25;

function localPoint(el: Element | null, e: { clientX: number; clientY: number }): Point {
    const rect = el?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
}

type Drag = { last: Point; from: Point; moved: boolean; node: number | null };

/**
 * The Graph view's canvas: one SVG whose viewBox pans and zooms, as in diagrams. Dragging anywhere
 * pans (there is nothing to move), scroll pans, pinch and ⌘-scroll zoom about the pointer. Clicking a
 * box selects it; double-clicking hides or shows its subtree. By keyboard, arrows move between nodes.
 */
export function ExplainGraph(props: ExplainGraphProps) {
    const { plan, layout, selected, hidden } = props;
    const ref = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState<Size>({ width: 0, height: 0 });
    const [drag, setDrag] = useState<Drag | null>(null);
    const [focusVisible, setFocusVisible] = useState(false);
    const latest = useRef(props);
    latest.current = props;
    const fallback = fitView(layout.bounds, size);
    const view = props.view ?? fallback;
    const viewRef = useRef(view);
    viewRef.current = view;
    const sizeRef = useRef(size);
    sizeRef.current = size;

    useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const observer = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    // A new plan opens fitted, once the canvas has a size.
    const fitted = useRef(false);
    useEffect(() => {
        if (props.view || fitted.current || size.width === 0) return;
        fitted.current = true;
        latest.current.onView(fitView(layout.bounds, size));
    }, [props.view, size, layout.bounds]);

    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const onWheel = (e: WheelEvent) => {
            e.preventDefault();
            const at = localPoint(el, e);
            const box = { width: el.clientWidth, height: el.clientHeight };
            if (e.ctrlKey || e.metaKey) {
                latest.current.onView(zoomAt(viewRef.current, box, at, Math.exp(-e.deltaY * 0.01)));
            } else {
                const dx = e.shiftKey && e.deltaX === 0 ? e.deltaY : e.deltaX;
                const dy = e.shiftKey && e.deltaX === 0 ? 0 : e.deltaY;
                latest.current.onView(panBy(viewRef.current, dx, dy));
            }
        };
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

    // Selecting a node elsewhere (the tree, the table, the inspector) brings it into view.
    useEffect(() => {
        if (selected === null || sizeRef.current.width === 0) return;
        const box = layout.byId.get(selected);
        if (!box) return;
        const shown = viewBox(viewRef.current, sizeRef.current);
        const inside =
            box.x >= shown.x &&
            box.y >= shown.y &&
            box.x + box.width <= shown.x + shown.width &&
            box.y + box.height <= shown.y + shown.height;
        if (!inside) latest.current.onView(centerOn(viewRef.current, inflate(box, 24), sizeRef.current));
    }, [selected, layout]);

    const zoomBy = (factor: number) =>
        props.onView(zoomAt(view, size, { x: size.width / 2, y: size.height / 2 }, factor));
    const fitToView = () => props.onView(fitView(layout.bounds, size));

    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        const mod = e.metaKey || e.ctrlKey;
        if (mod && (e.key === "=" || e.key === "+")) {
            e.preventDefault();
            return zoomBy(ZOOM_STEP);
        }
        if (mod && e.key === "-") {
            e.preventDefault();
            return zoomBy(1 / ZOOM_STEP);
        }
        if (mod && e.key === "0") {
            e.preventDefault();
            return fitToView();
        }
        if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
            e.preventDefault();
            setFocusVisible(true);
            const from = selected ?? 0;
            props.onSelect(selected === null ? 0 : graphMove(plan, hidden, from, e.key as GraphKey));
            return;
        }
        if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setFocusVisible(true);
            if (e.key === "Enter" && e.shiftKey && selected !== null) return props.onToggleHidden(selected);
            props.onSelect(selected ?? 0);
        }
    };

    const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (e.button !== 0 && e.button !== 1) return;
        setFocusVisible(false);
        ref.current?.focus({ preventScroll: true });
        ref.current?.setPointerCapture(e.pointerId);
        const at = localPoint(ref.current, e);
        const node = (e.target as Element).closest<SVGGElement>("[data-node]")?.dataset.node;
        setDrag({ last: at, from: at, moved: false, node: node === undefined || e.button === 1 ? null : Number(node) });
    };

    const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
        if (!drag) return;
        const at = localPoint(ref.current, e);
        const moved = drag.moved || Math.hypot(at.x - drag.from.x, at.y - drag.from.y) > CLICK_SLOP;
        if (moved) props.onView(panBy(viewRef.current, drag.last.x - at.x, drag.last.y - at.y));
        setDrag({ ...drag, last: at, moved });
    };

    const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
        ref.current?.releasePointerCapture(e.pointerId);
        if (drag && !drag.moved && drag.node !== null) props.onSelect(drag.node);
        setDrag(null);
    };

    const box = viewBox(view, size);
    return (
        <div className={styles.graphWrap}>
            <div
                ref={ref}
                className={styles.graph}
                role="application"
                aria-label={props.label}
                aria-activedescendant={selected !== null ? `${props.idPrefix}-${selected}` : undefined}
                tabIndex={plan.nodes.length > 0 ? 0 : -1}
                data-panning={drag?.moved || undefined}
                onKeyDown={onKeyDown}
                onFocus={(e) => {
                    if (e.target === e.currentTarget && e.currentTarget.matches(":focus-visible"))
                        setFocusVisible(true);
                }}
                onBlur={() => setFocusVisible(false)}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={() => setDrag(null)}
                onDoubleClick={(e) => {
                    const node = (e.target as Element).closest<SVGGElement>("[data-node]")?.dataset.node;
                    if (node !== undefined) props.onToggleHidden(Number(node));
                }}
            >
                {size.width > 0 && (
                    <svg
                        width={size.width}
                        height={size.height}
                        viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
                    >
                        <title>{props.label}</title>
                        <ExplainScene
                            plan={plan}
                            layout={layout}
                            metric={props.metric}
                            palette={LIVE_EXPLAIN_PALETTE}
                            measure={measureText}
                            overlay={props.overlay}
                            state={{
                                selected,
                                focused: selected,
                                focusVisible,
                                ariaLabels: props.ariaLabels,
                                unmatched: props.unmatched ?? null,
                                idPrefix: props.idPrefix,
                            }}
                        />
                    </svg>
                )}
            </div>
            <div className={styles.zoom} role="toolbar" aria-label="Zoom">
                <button
                    type="button"
                    onClick={() => zoomBy(1 / ZOOM_STEP)}
                    aria-label="Zoom out"
                    aria-keyshortcuts="Meta+-"
                >
                    −
                </button>
                <span className={styles.zoomLevel}>{Math.round(view.zoom * 100)}%</span>
                <button type="button" onClick={() => zoomBy(ZOOM_STEP)} aria-label="Zoom in" aria-keyshortcuts="Meta+=">
                    +
                </button>
                <button type="button" onClick={fitToView} aria-label="Fit" aria-keyshortcuts="Meta+0">
                    Fit
                </button>
            </div>
        </div>
    );
}
