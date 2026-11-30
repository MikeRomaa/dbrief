import { save as chooseSaveFile } from "@tauri-apps/plugin-dialog";
import {
    Download,
    Group,
    LayoutGrid,
    ListChecks,
    Magnet,
    Maximize,
    Minus,
    Plus,
    TriangleAlert,
    Wand,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { renderToStaticMarkup } from "react-dom/server";

import {
    type CanvasTarget,
    DiagramCanvas,
    type DiagramSelection,
    NO_SELECTION,
} from "@/components/diagrams/DiagramCanvas";
import { DiagramChecklist } from "@/components/diagrams/DiagramChecklist";
import { ConfirmDialog, GroupDialog } from "@/components/diagrams/DiagramDialogs";
import { DiagramInspector } from "@/components/diagrams/DiagramInspector";
import { DiagramScene, resolvedPalette, type SceneGroup } from "@/components/diagrams/DiagramScene";
import { ContextMenu, MenuButton, type MenuEntry } from "@/components/ui/Menu";
import { Segmented } from "@/components/ui/Segmented";
import { useConnectFlow } from "@/hooks/useConnectFlow";
import type { ConnectionsState } from "@/hooks/useConnections";
import { useSchema } from "@/hooks/useSchema";
import { useStore } from "@/hooks/useStore";
import { plural } from "@/lib/connections/connectionFormat";
import {
    DEFAULT_OPTIONS,
    type DiagramOptions,
    diagramChanged,
    GROUP_COLORS,
    type GroupColor,
    groupColor,
    inspectorOwner,
    inspectorSlot,
    nextGroupColor,
    parseOptions,
    parseViewport,
    revealInDiagram,
} from "@/lib/diagrams/diagrams";
import {
    buildRelations,
    centerOn,
    fitView,
    GRID,
    groupBounds,
    highlight,
    inflate,
    type Point,
    placeNew,
    type Rect,
    type Route,
    relationLabel,
    route,
    type Size,
    spansSchemas,
    splitTableKey,
    spreadSteps,
    type TableBox,
    type TableKey,
    type TableModel,
    tableAriaLabel,
    tableKeyOf,
    tableLabel,
    tableRows,
    tableSize,
    union,
    type View,
    zoomAt,
} from "@/lib/diagrams/geometry";
import {
    exportFileName,
    measureText,
    PNG_SCALE,
    pngDataUrl,
    renderPng,
    resetMeasures,
    svgDocument,
} from "@/lib/diagrams/image";
import { autoLayout } from "@/lib/diagrams/layout";
import { backend, errorMessage } from "@/lib/ipc/backend";
import type {
    DiagramDetail_Serialize,
    DiagramSchema_Serialize,
    SchemaColumn,
    TableName,
    TextFormat,
} from "@/lib/ipc/bindings";
import { showPanel } from "@/lib/shell/staged";
import { tooltip } from "@/lib/shell/tooltip";
import type { TableRef } from "@/lib/tabs/tableTabs";
import { debounce } from "@/lib/util/debounce";
import { compactCount } from "@/lib/util/numbers";

import styles from "@/components/diagrams/DiagramTab.module.css";
import controls from "@/components/ui/controls.module.css";

type Detail = DiagramDetail_Serialize;

const COLUMN_MODES = [
    { value: "all", label: "All columns" },
    { value: "keys", label: "Keys only" },
] as const;

const SAVE_VIEW_MS = 500;
const ZOOM_STEP = 1.25;

type GroupEdit = { mode: "create"; keys: TableKey[] } | { mode: "edit"; id: string };

interface DiagramTabProps {
    id: string;
    active: boolean;
    connections: ConnectionsState;
    onOpenTable: (table: TableRef) => void;
    /** Pins a preview tab: called on the first change to the diagram. */
    onEdited: () => void;
}

const nameOf = (key: TableKey): TableName => splitTableKey(key);

/**
 * A diagram tab: the canvas, its toolbar and table checklist, and the inspector's Diagram view.
 * Tables and keys come from the schema cache, so the diagram opens while disconnected. Positions,
 * options and the viewport save as they change.
 */
export function DiagramTab({ id, active, connections, onOpenTable, onEdited }: DiagramTabProps) {
    const [detail, setDetail] = useState<Detail | null | "deleted">(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [schemaData, setSchemaData] = useState<DiagramSchema_Serialize | null>(null);
    const [positions, setPositions] = useState<Map<TableKey, Point>>(new Map());
    const [overlay, setOverlay] = useState<Map<TableKey, Point> | null>(null);
    const [options, setOptions] = useState<DiagramOptions>(DEFAULT_OPTIONS);
    const [view, setView] = useState<View | null>(null);
    const [size, setSize] = useState<Size>({ width: 0, height: 0 });
    const [selection, setSelection] = useState<DiagramSelection>(NO_SELECTION);
    const [undo, setUndo] = useState<Map<TableKey, Point> | null>(null);
    const [checklist, setChecklist] = useState(false);
    const [groupEdit, setGroupEdit] = useState<GroupEdit | null>(null);
    const [confirmBySchema, setConfirmBySchema] = useState(false);
    const [menu, setMenu] = useState<{ target: CanvasTarget; at: { x: number; y: number } } | null>(null);
    const [announcement, setAnnouncement] = useState("");
    const [fontsReady, setFontsReady] = useState(false);
    const firstLoad = useRef(true);
    const pendingReveal = useRef<TableKey[] | null>(null);

    const connectionId = detail && detail !== "deleted" ? detail.diagram.connection_id : null;
    const connection = connectionId ? connections.index.connections.get(connectionId) : undefined;
    const schema = useSchema(connectionId);
    const connectFlow = useConnectFlow(connections.persistentSecrets, setProblem);
    const slot = useStore(inspectorSlot);
    const owner = useStore(inspectorOwner);
    const changed = useStore(diagramChanged);

    // Table sizes come from the canvas font; measure again once it has loaded.
    useEffect(() => {
        let cancelled = false;
        void document.fonts.load('600 12px "Paper Mono"').finally(() => {
            if (cancelled) return;
            resetMeasures();
            setFontsReady(true);
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const load = useCallback(async () => {
        try {
            const d = await backend.getDiagram(id);
            if (!d) {
                setDetail("deleted");
                return;
            }
            setDetail(d);
            setPositions((old) => {
                const next = new Map<TableKey, Point>();
                for (const t of d.tables) {
                    const key = tableKeyOf(t.schema, t.table);
                    const local = old.get(key);
                    if (local) next.set(key, local);
                    else if (t.x !== null && t.y !== null) next.set(key, { x: t.x, y: t.y });
                }
                return next;
            });
            if (firstLoad.current) {
                firstLoad.current = false;
                setOptions(parseOptions(d.diagram.options));
                setView(parseViewport(d.diagram.viewport));
                if (d.tables.length === 0) setChecklist(true);
            }
            setProblem(null);
        } catch (e) {
            setProblem(errorMessage(e));
        }
    }, [id]);

    useEffect(() => {
        void load();
    }, [load]);

    // Changes from elsewhere (the side panel, the Explorer, another action here) reload the diagram.
    useEffect(() => {
        if (changed.at === 0) return;
        if (changed.id === null || changed.id === id) void load();
    }, [changed, id, load]);

    // The connection's columns and keys, again whenever its schema reloads.
    const schemaVersion = schema?.version ?? 0;
    // biome-ignore lint/correctness/useExhaustiveDependencies: reload when the schema reloads
    useEffect(() => {
        if (!connectionId) return;
        let cancelled = false;
        backend
            .diagramSchema(connectionId)
            .then((data) => !cancelled && setSchemaData(data))
            .catch((e) => !cancelled && setProblem(errorMessage(e)));
        return () => {
            cancelled = true;
        };
    }, [connectionId, schemaVersion]);

    // ---- The model ----

    const d = detail && detail !== "deleted" ? detail : null;
    const schemaLoaded = !!schema?.refreshedAt;
    const columnsByTable = useMemo(() => {
        const map = new Map<TableKey, SchemaColumn[]>();
        for (const c of schemaData?.columns ?? []) {
            const key = tableKeyOf(c.schema, c.table_name);
            const list = map.get(key);
            if (list) list.push(c);
            else map.set(key, [c]);
        }
        return map;
    }, [schemaData]);
    const allKeys = schemaData?.foreign_keys ?? [];
    const fkColumns = useMemo(() => {
        const map = new Map<TableKey, Set<string>>();
        for (const k of schemaData?.foreign_keys ?? []) {
            const key = tableKeyOf(k.schema, k.table);
            const set = map.get(key) ?? new Set<string>();
            for (const c of k.columns) set.add(c);
            map.set(key, set);
        }
        return map;
    }, [schemaData]);
    const estimates = useMemo(() => {
        const map = new Map<TableKey, number | null>();
        for (const o of schema?.objects ?? []) {
            if (o.kind === "table") map.set(tableKeyOf(o.schema, o.name), o.estimated_rows ?? null);
        }
        return map;
    }, [schema?.objects]);
    const connectionTables = useMemo(
        () =>
            (schema?.objects ?? []).filter((o) => o.kind === "table").map((o) => ({ schema: o.schema, table: o.name })),
        [schema?.objects],
    );

    const multiSchema = d ? spansSchemas(d.tables) : false;
    const labelOf = useCallback(
        (key: TableKey) => {
            const { schema: s, table } = splitTableKey(key);
            return tableLabel(s, table, multiSchema);
        },
        [multiSchema],
    );

    const models: TableModel[] = useMemo(() => {
        if (!d) return [];
        return d.tables.map((t) => {
            const key = tableKeyOf(t.schema, t.table);
            const columns = columnsByTable.get(key);
            return {
                key,
                schema: t.schema,
                name: t.table,
                label: tableLabel(t.schema, t.table, multiSchema),
                rows: columns ? tableRows(columns, fkColumns.get(key) ?? new Set(), options.columns) : [],
                columnCount: columns?.length ?? 0,
                estimatedRows: estimates.get(key) ?? null,
                missing: schemaData !== null && !columns,
                groupId: t.group_id,
            };
        });
    }, [d, columnsByTable, fkColumns, estimates, options.columns, multiSchema, schemaData]);

    const sizes = useMemo(() => {
        void fontsReady;
        const map = new Map<TableKey, Size>();
        for (const m of models) {
            const count = options.rowCounts && m.estimatedRows !== null ? `~${compactCount(m.estimatedRows)}` : null;
            map.set(m.key, tableSize(m, measureText, count));
        }
        return map;
    }, [models, options.rowCounts, fontsReady]);

    const onDiagram = useMemo(() => new Set(models.map((m) => m.key)), [models]);
    const relations = useMemo(
        () => buildRelations(allKeys, onDiagram, columnsByTable),
        [allKeys, onDiagram, columnsByTable],
    );

    // Tables without a position: auto-layout when nothing is placed yet, else a column to the right.
    const placement = useMemo(() => {
        const unplaced = models.filter((m) => !positions.has(m.key));
        if (unplaced.length === 0) return null;
        const placed = models.filter((m) => positions.has(m.key));
        if (placed.length === 0) {
            return autoLayout(
                models.map((m) => ({
                    key: m.key,
                    groupId: m.groupId,
                    ...(sizes.get(m.key) ?? { width: 160, height: 60 }),
                })),
                relations,
            );
        }
        const rects = placed.map((m) => ({ ...(positions.get(m.key) as Point), ...(sizes.get(m.key) as Size) }));
        return placeNew(
            rects,
            unplaced.map((m) => ({ key: m.key, ...(sizes.get(m.key) ?? { width: 160, height: 60 }) })),
        );
    }, [models, positions, sizes, relations]);

    const boxes: TableBox[] = useMemo(
        () =>
            models.map((m) => {
                const p = overlay?.get(m.key) ?? positions.get(m.key) ?? placement?.get(m.key) ?? { x: 0, y: 0 };
                const s = sizes.get(m.key) ?? { width: 160, height: 60 };
                return { ...m, ...p, ...s };
            }),
        [models, overlay, positions, placement, sizes],
    );
    const boxByKey = useMemo(() => new Map(boxes.map((b) => [b.key, b])), [boxes]);

    const routes = useMemo(() => {
        const steps = spreadSteps(relations);
        const map = new Map<string, Route>();
        for (const r of relations) {
            const child = boxByKey.get(r.child);
            const parent = boxByKey.get(r.parent);
            if (child && parent) map.set(r.id, route(child, parent, r, steps.get(r.id) ?? 0));
        }
        return map;
    }, [relations, boxByKey]);

    const groups = d?.groups ?? [];
    const groupIds = useMemo(() => groups.map((g) => g.id), [groups]);
    const sceneGroups: SceneGroup[] = useMemo(() => {
        const list: SceneGroup[] = [];
        for (const g of groups) {
            const members = boxes.filter((b) => b.groupId === g.id);
            // While dragging, a group is measured without its dragged tables, unless they are all of it.
            const staying = overlay ? members.filter((b) => !overlay.has(b.key)) : members;
            const bounds = groupBounds(staying.length ? staying : members);
            if (bounds)
                list.push({ id: g.id, name: g.name, color: groupColor(g.color), bounds, count: members.length });
        }
        return list;
    }, [groups, boxes, overlay]);

    const lit = useMemo(() => {
        if (selection.relation) {
            const r = relations.find((x) => x.id === selection.relation);
            return r ? { tables: new Set([r.child, r.parent]), relations: new Set([r.id]) } : null;
        }
        if (selection.group) {
            const members = new Set(boxes.filter((b) => b.groupId === selection.group).map((b) => b.key));
            return highlight(members, relations);
        }
        return selection.tables.size ? highlight(selection.tables, relations) : null;
    }, [selection, relations, boxes]);

    const ariaLabels = useMemo(() => {
        const map = new Map<string, string>();
        for (const b of boxes) map.set(`t:${b.key}`, tableAriaLabel(b, relations, labelOf));
        for (const r of relations) map.set(r.id, relationLabel(r, labelOf));
        return map;
    }, [boxes, relations, labelOf]);

    const bounds = useMemo((): Rect | null => {
        const rects: Rect[] = [...boxes, ...sceneGroups.map((g) => g.bounds)];
        for (const r of routes.values()) {
            const xs = r.points.map((p) => p.x);
            const ys = r.points.map((p) => p.y);
            rects.push({
                x: Math.min(...xs) - 20,
                y: Math.min(...ys),
                width: Math.max(...xs) - Math.min(...xs) + 40,
                height: Math.max(...ys) - Math.min(...ys),
            });
        }
        return union(rects);
    }, [boxes, sceneGroups, routes]);

    // ---- Saving ----

    const savePositions = useCallback(
        (moved: Map<TableKey, Point>) => {
            const list = [...moved].map(([key, p]) => ({ ...nameOf(key), x: p.x, y: p.y }));
            if (list.length === 0) return;
            backend.saveDiagramPositions(id, list).catch((e) => setProblem(errorMessage(e)));
        },
        [id],
    );

    // Placed tables are saved, so they stay where they first appeared.
    useEffect(() => {
        if (!placement || !fontsReady || !schemaData) return;
        setPositions((old) => new Map([...old, ...placement]));
        savePositions(placement);
    }, [placement, fontsReady, schemaData, savePositions]);

    const saveView = useRef(
        debounce((opts: DiagramOptions, v: View | null) => {
            backend.saveDiagramOptions(id, JSON.stringify(opts), v ? JSON.stringify(v) : null).catch(() => {});
        }, SAVE_VIEW_MS),
    );
    useEffect(() => {
        if (!d) return;
        saveView.current(options, view);
    }, [options, view, d]);

    // The first view: the saved one, else fit once the canvas has a size and every table is placed.
    // An empty diagram starts with the origin near the top-left corner, where new tables go.
    useEffect(() => {
        if (view !== null || size.width === 0 || !d || !schemaData) return;
        if (boxes.length === 0) {
            setView({ cx: size.width / 2 - 40, cy: size.height / 2 - 40, zoom: 1 });
        } else if (!placement) {
            setView(fitView(bounds, size));
        }
    }, [view, size, d, schemaData, boxes.length, placement, bounds]);
    const currentView = view ?? { cx: 0, cy: 0, zoom: 1 };
    const changeView = (next: View) => setView(next);

    // ---- Actions ----

    const announce = (text: string) => setAnnouncement(text);
    const fail = (e: unknown) => setProblem(errorMessage(e));

    const addTables = async (tables: TableName[]) => {
        if (tables.length === 0) return;
        onEdited();
        await backend.addDiagramTables(id, tables).catch(fail);
        announce(`Added ${tables.length === 1 ? tables[0]?.table : plural(tables.length, "table")}`);
    };

    const removeTables = async (keys: TableKey[]) => {
        if (keys.length === 0) return;
        onEdited();
        const names = keys.map(nameOf);
        setSelection(NO_SELECTION);
        setPositions((old) => {
            const next = new Map(old);
            for (const k of keys) next.delete(k);
            return next;
        });
        await backend.removeDiagramTables(id, names).catch(fail);
        announce(
            `Removed ${keys.length === 1 ? labelOf(keys[0] as TableKey) : plural(keys.length, "table")} from the diagram`,
        );
    };

    const onMoved = (moved: Map<TableKey, Point>, keys: TableKey[], group?: string | null) => {
        onEdited();
        setPositions((old) => new Map([...old, ...moved]));
        savePositions(moved);
        if (group === undefined) return;
        const changes = keys
            .map((k) => boxByKey.get(k))
            .filter((b): b is TableBox => !!b && b.groupId !== group)
            .map((b) => ({ schema: b.schema, table: b.name, group_id: group }));
        if (changes.length === 0) return;
        backend.setTableGroups(id, changes).catch(fail);
        const name = groups.find((g) => g.id === group)?.name;
        announce(name ? `Moved into ${name}` : "Moved out of the group");
    };

    const runAutoLayout = () => {
        if (boxes.length === 0) return;
        const origin = bounds
            ? { x: Math.round(bounds.x / GRID) * GRID, y: Math.round(bounds.y / GRID) * GRID }
            : { x: 0, y: 0 };
        const next = autoLayout(
            boxes.map((b) => ({ key: b.key, width: b.width, height: b.height, groupId: b.groupId })),
            relations,
            origin,
        );
        onEdited();
        setUndo(new Map(boxes.map((b) => [b.key, { x: b.x, y: b.y }])));
        setPositions(next);
        savePositions(next);
        announce("Laid out the diagram. Press ⌘Z to undo.");
        if (size.width > 0) {
            const rects = boxes.map((b) => ({ ...b, ...(next.get(b.key) as Point) }));
            setView(fitView(union(rects), size));
        }
    };

    const undoLayout = () => {
        if (!undo) return;
        setPositions(undo);
        savePositions(undo);
        setUndo(null);
        announce("Layout undone");
    };

    const fitToWindow = () => size.width > 0 && setView(fitView(bounds, size));
    const zoomBy = (factor: number) =>
        setView(zoomAt(currentView, size, { x: size.width / 2, y: size.height / 2 }, factor));

    const selectAndCenter = (keys: TableKey[]) => {
        const rects = keys.map((k) => boxByKey.get(k)).filter((b): b is TableBox => !!b);
        const r = union(rects);
        setSelection({ tables: new Set(keys), relation: null, group: null });
        if (r && size.width > 0) setView(centerOn(currentView, inflate(r, 40), size));
    };

    // The Explorer's "Add to diagram": select and center the tables once they're on the canvas.
    useEffect(() => {
        const take = () => {
            const request = revealInDiagram.get();
            if (request?.id !== id) return;
            pendingReveal.current = request.tables.map((t) => tableKeyOf(t.schema, t.table));
            revealInDiagram.set(null);
            void load();
        };
        // A tab opened for the request mounts after it was made.
        take();
        return revealInDiagram.subscribe(take);
    }, [id, load]);
    useEffect(() => {
        const keys = pendingReveal.current;
        if (!keys || placement || !keys.every((k) => boxByKey.has(k))) return;
        pendingReveal.current = null;
        selectAndCenter(keys);
    });

    const groupTables = (keys: TableKey[]) => setGroupEdit({ mode: "create", keys });
    const ungroup = async (groupId: string) => {
        const name = groups.find((g) => g.id === groupId)?.name ?? "the group";
        setSelection(NO_SELECTION);
        await backend.deleteDiagramGroup(id, groupId).catch(fail);
        announce(`Ungrouped ${name}`);
    };
    const groupBySchema = async () => {
        await backend.groupDiagramBySchema(id, [...GROUP_COLORS]);
        announce("Grouped the tables by schema");
    };

    const openTable = (key: TableKey) => {
        if (!connectionId) return;
        const t = boxByKey.get(key);
        if (!t || t.missing) return;
        onOpenTable({ connectionId, schema: t.schema, name: t.name, kind: "table" });
    };

    // ---- Export ----

    const exportImage = async (kind: "png" | "svg" | "copy") => {
        if (!d || !bounds) return;
        setNotice(null);
        try {
            const palette = resolvedPalette();
            const markup = renderToStaticMarkup(
                <DiagramScene
                    tables={boxes}
                    relations={relations}
                    routes={routes}
                    groups={sceneGroups}
                    palette={palette}
                    measure={measureText}
                    rowCounts={options.rowCounts}
                />,
            );
            const area = inflate(bounds, 24);
            if (kind === "svg") {
                const path = await chooseSaveFile({
                    defaultPath: exportFileName(d.diagram.name, "svg"),
                    filters: [{ name: "SVG image", extensions: ["svg"] }],
                });
                if (path)
                    await backend.writeTextFile(path, await svgDocument(markup, area, palette.bg, d.diagram.name));
                return;
            }
            // Ask where first: drawing a large diagram takes a while.
            const path =
                kind === "png"
                    ? await chooseSaveFile({
                          defaultPath: exportFileName(d.diagram.name, "png"),
                          filters: [{ name: "PNG image", extensions: ["png"] }],
                      })
                    : null;
            if (kind === "png" && !path) return;
            setNotice("Drawing the image…");
            const { png: bytes, scale } = await renderPng(markup, area, palette.bg, d.diagram.name, (done) =>
                setNotice(`Drawing the image… ${Math.round(done * 100)}%`),
            );
            const png = await pngDataUrl(bytes);
            if (path) await backend.writePngFile(path, png);
            else await backend.copyPng(png);
            setNotice(
                scale < PNG_SCALE
                    ? `The diagram is very large, so the image was drawn at ${scale.toFixed(2)}x instead of ${PNG_SCALE}x.`
                    : null,
            );
            announce(path ? "Exported the diagram as PNG" : "Copied the diagram as an image");
        } catch (e) {
            setNotice(null);
            fail(e);
        }
    };

    const exportText = async (format: TextFormat, label: string, extension: string) => {
        if (!d) return;
        try {
            const text = await backend.diagramText(id, format);
            const path = await chooseSaveFile({
                defaultPath: exportFileName(d.diagram.name, extension),
                filters: [{ name: label, extensions: [extension] }],
            });
            if (path) await backend.writeTextFile(path, text);
        } catch (e) {
            fail(e);
        }
    };

    const exportEntries: MenuEntry[] = [
        { label: "PNG image…", onSelect: () => void exportImage("png") },
        { label: "SVG image…", onSelect: () => void exportImage("svg") },
        "separator",
        { label: "Mermaid…", onSelect: () => void exportText("mermaid", "Mermaid", "mmd") },
        { label: "DBML…", onSelect: () => void exportText("dbml", "DBML", "dbml") },
        { label: "SQL DDL…", onSelect: () => void exportText("ddl", "SQL", "sql") },
        "separator",
        { label: "Copy as image", onSelect: () => void exportImage("copy") },
    ];

    const selectedGroupOf = (): string | null =>
        selection.group ??
        (selection.tables.size ? (boxes.find((b) => selection.tables.has(b.key))?.groupId ?? null) : null);

    const groupEntries: MenuEntry[] = [
        {
            label: "Group selected tables…",
            hint: "⌘G",
            disabled: selection.tables.size === 0,
            onSelect: () => groupTables([...selection.tables]),
        },
        {
            label: "Ungroup",
            hint: "⇧⌘G",
            disabled: !selectedGroupOf(),
            onSelect: () => {
                const g = selectedGroupOf();
                if (g) void ungroup(g);
            },
        },
        {
            label: "Edit group…",
            disabled: !selection.group,
            onSelect: () => selection.group && setGroupEdit({ mode: "edit", id: selection.group }),
        },
        "separator",
        { label: "Group by schema…", disabled: boxes.length === 0, onSelect: () => setConfirmBySchema(true) },
    ];

    const menuEntries = (target: CanvasTarget): MenuEntry[] => {
        switch (target.kind) {
            case "table": {
                const keys = selection.tables.has(target.key) ? [...selection.tables] : [target.key];
                const box = boxByKey.get(target.key);
                const entries: MenuEntry[] = [];
                if (keys.length === 1 && box && !box.missing) {
                    entries.push({ label: "Open data", onSelect: () => openTable(target.key) }, "separator");
                }
                entries.push({
                    label: keys.length > 1 ? `Group ${keys.length} tables…` : "Group…",
                    onSelect: () => groupTables(keys),
                });
                if (box?.groupId) {
                    const groupId = box.groupId;
                    entries.push({
                        label: "Move out of the group",
                        onSelect: () => onMoved(new Map(), keys, null),
                    });
                    entries.push({ label: "Ungroup", onSelect: () => void ungroup(groupId) });
                }
                entries.push(
                    "separator",
                    { label: "Show in inspector", onSelect: () => showPanel("inspector") },
                    {
                        label: "Copy name",
                        onSelect: () => void navigator.clipboard.writeText(labelOf(target.key)).catch(() => {}),
                    },
                    "separator",
                    {
                        label:
                            keys.length > 1
                                ? `Remove ${keys.length} tables from the diagram`
                                : "Remove from the diagram",
                        danger: true,
                        onSelect: () => void removeTables(keys),
                    },
                );
                return entries;
            }
            case "group":
                return [
                    { label: "Edit group…", onSelect: () => setGroupEdit({ mode: "edit", id: target.id }) },
                    {
                        label: "Select its tables",
                        onSelect: () =>
                            setSelection({
                                tables: new Set(boxes.filter((b) => b.groupId === target.id).map((b) => b.key)),
                                relation: null,
                                group: null,
                            }),
                    },
                    "separator",
                    { label: "Ungroup", onSelect: () => void ungroup(target.id) },
                ];
            case "relation":
                return [{ label: "Show in inspector", onSelect: () => showPanel("inspector") }];
            case "canvas":
                return [
                    { label: "Tables…", onSelect: () => setChecklist(true) },
                    { label: "Auto-layout", disabled: boxes.length === 0, onSelect: runAutoLayout },
                    { label: "Fit to window", hint: "⌘0", onSelect: fitToWindow },
                    {
                        label: "Select all",
                        hint: "⌘A",
                        disabled: boxes.length === 0,
                        onSelect: () =>
                            setSelection({ tables: new Set(boxes.map((b) => b.key)), relation: null, group: null }),
                    },
                ];
        }
    };

    // ---- Inspector ----

    useEffect(() => {
        if (active) inspectorOwner.set(id);
        else if (inspectorOwner.get() === id) inspectorOwner.set(null);
    }, [active, id]);
    useEffect(
        () => () => {
            if (inspectorOwner.get() === id) inspectorOwner.set(null);
        },
        [id],
    );

    // ---- Rendering ----

    if (detail === null) {
        return <div className={styles.tab} hidden={!active} />;
    }
    if (detail === "deleted") {
        return (
            <div className={styles.tab} hidden={!active}>
                <p className={styles.message}>This diagram was deleted.</p>
            </div>
        );
    }

    const diagram = detail.diagram;
    const label = `Diagram ${diagram.name}, ${plural(boxes.length, "table")}`;
    const editing = groupEdit?.mode === "edit" ? groups.find((g) => g.id === groupEdit.id) : undefined;
    const usedColors = groups.map((g) => g.color);

    const onTabKeyDown = (e: KeyboardEvent) => {
        const mod = e.metaKey || e.ctrlKey;
        if (mod && e.key === "0") {
            e.preventDefault();
            fitToWindow();
        } else if (mod && !e.shiftKey && e.key.toLowerCase() === "z" && undo) {
            e.preventDefault();
            undoLayout();
        }
    };

    return (
        // biome-ignore lint/a11y/noStaticElementInteractions: ⌘0 and ⌘Z anywhere in the tab
        <div className={styles.tab} hidden={!active} onKeyDown={onTabKeyDown}>
            <div className={styles.toolbar} role="toolbar" aria-label="Diagram">
                <span className={styles.connection} title={connection?.name}>
                    <span className={controls.badge} data-level={connection?.access_level}>
                        {connection?.access_level.toUpperCase() ?? "—"}
                    </span>
                    {connection?.name ?? "Removed connection"}
                </span>
                <span className={styles.divider} />
                <button
                    type="button"
                    className={`${controls.button} ${styles.toggle}`}
                    aria-pressed={checklist}
                    onClick={() => setChecklist((v) => !v)}
                    {...tooltip("Choose the tables on the diagram")}
                >
                    <ListChecks size={14} />
                    Tables
                </button>
                <Segmented
                    value={options.columns}
                    options={COLUMN_MODES}
                    label="Columns shown"
                    onChange={(columns) => setOptions((o) => ({ ...o, columns }))}
                />
                <button
                    type="button"
                    className={controls.button}
                    disabled={boxes.length === 0}
                    onClick={runAutoLayout}
                    {...tooltip("Lay out the tables, parents above children")}
                >
                    <Wand size={14} />
                    Auto-layout
                </button>
                <button
                    type="button"
                    className={`${controls.iconButton} ${styles.toggle}`}
                    aria-pressed={options.snap}
                    aria-label="Snap to grid"
                    onClick={() => setOptions((o) => ({ ...o, snap: !o.snap }))}
                    {...tooltip("Snap to grid")}
                >
                    <Magnet size={14} />
                </button>
                <button
                    type="button"
                    className={`${controls.iconButton} ${styles.toggle}`}
                    aria-pressed={options.rowCounts}
                    aria-label="Show row counts"
                    onClick={() => setOptions((o) => ({ ...o, rowCounts: !o.rowCounts }))}
                    {...tooltip("Show estimated row counts")}
                >
                    <LayoutGrid size={14} />
                </button>
                <span className={styles.divider} />
                <button
                    type="button"
                    className={controls.iconButton}
                    aria-label="Zoom out"
                    onClick={() => zoomBy(1 / ZOOM_STEP)}
                    {...tooltip("Zoom out", { shortcut: "⌘−" })}
                >
                    <Minus size={14} />
                </button>
                <span className={styles.zoom} aria-live="polite">
                    {Math.round(currentView.zoom * 100)}%
                </span>
                <button
                    type="button"
                    className={controls.iconButton}
                    aria-label="Zoom in"
                    onClick={() => zoomBy(ZOOM_STEP)}
                    {...tooltip("Zoom in", { shortcut: "⌘+" })}
                >
                    <Plus size={14} />
                </button>
                <button
                    type="button"
                    className={controls.iconButton}
                    aria-label="Fit to window"
                    onClick={fitToWindow}
                    {...tooltip("Fit to window", { shortcut: "⌘0" })}
                >
                    <Maximize size={14} />
                </button>
                <span className={styles.spacer} />
                <MenuButton label="Groups" entries={groupEntries} align="end" className={controls.button}>
                    <Group size={14} />
                    Groups
                </MenuButton>
                <MenuButton label="Export" entries={exportEntries} align="end" className={controls.button}>
                    <Download size={14} />
                    Export
                </MenuButton>
            </div>

            {problem && (
                <p className={styles.problem} role="alert">
                    <TriangleAlert size={13} aria-hidden="true" />
                    {problem}
                    <span className={styles.spacer} />
                    <button type="button" className={controls.ghost} onClick={() => setProblem(null)}>
                        Dismiss
                    </button>
                </p>
            )}
            {notice && (
                <p className={styles.notice} role="status">
                    {notice}
                    <span className={styles.spacer} />
                    <button type="button" className={controls.ghost} onClick={() => setNotice(null)}>
                        Dismiss
                    </button>
                </p>
            )}

            <div className={styles.area}>
                {!connection ? (
                    <p className={styles.message}>The connection of this diagram was removed.</p>
                ) : !schemaLoaded && !schema?.loading ? (
                    <div className={styles.message}>
                        <p>The schema of {connection.name} hasn't been loaded yet. Connect to load it.</p>
                        <button
                            type="button"
                            className={controls.primary}
                            onClick={() => void connectFlow.connect(connection, {}, "background")}
                        >
                            Connect
                        </button>
                    </div>
                ) : (
                    <>
                        <DiagramCanvas
                            label={label}
                            tables={boxes}
                            relations={relations}
                            routes={routes}
                            groups={sceneGroups}
                            groupIds={groupIds}
                            ariaLabels={ariaLabels}
                            lit={lit}
                            measure={measureText}
                            rowCounts={options.rowCounts}
                            snap={options.snap}
                            view={currentView}
                            onView={changeView}
                            onSize={setSize}
                            selection={selection}
                            onSelect={setSelection}
                            onDrag={(moved) => setOverlay(moved)}
                            onMoved={onMoved}
                            onOpen={openTable}
                            onRemove={(keys) => void removeTables(keys)}
                            onGroup={groupTables}
                            onUngroup={(g) => void ungroup(g)}
                            onContextMenu={(target, at) => setMenu({ target, at })}
                            onAnnounce={announce}
                        />
                        {boxes.length === 0 && !checklist && (
                            <div className={styles.empty}>
                                <p>No tables on this diagram yet.</p>
                                <button type="button" className={controls.button} onClick={() => setChecklist(true)}>
                                    Choose tables
                                </button>
                            </div>
                        )}
                        {checklist && (
                            <DiagramChecklist
                                tables={connectionTables}
                                onDiagram={onDiagram}
                                keys={allKeys}
                                onAdd={(tables) => void addTables(tables)}
                                onRemove={(tables) =>
                                    void removeTables(tables.map((t) => tableKeyOf(t.schema, t.table)))
                                }
                                onClose={() => setChecklist(false)}
                            />
                        )}
                    </>
                )}
            </div>

            <span className="visually-hidden" aria-live="polite">
                {announcement}
            </span>

            {menu && (
                <ContextMenu
                    label="Diagram"
                    at={menu.at}
                    entries={menuEntries(menu.target)}
                    onClose={() => setMenu(null)}
                />
            )}

            {groupEdit?.mode === "create" && (
                <GroupDialog
                    title="New group"
                    action="Group"
                    initialName="Group"
                    initialColor={nextGroupColor(usedColors)}
                    detail={`${plural(groupEdit.keys.length, "table")}: ${groupEdit.keys.map(labelOf).join(", ")}`}
                    onSave={async (name, color) => {
                        const group = await backend.createDiagramGroup(id, name, color, groupEdit.keys.map(nameOf));
                        setSelection({ tables: new Set(), relation: null, group });
                        announce(`Grouped ${plural(groupEdit.keys.length, "table")} as ${name}`);
                    }}
                    onClose={() => setGroupEdit(null)}
                />
            )}
            {editing && (
                <GroupDialog
                    title="Edit group"
                    action="Save"
                    initialName={editing.name}
                    initialColor={groupColor(editing.color) as GroupColor}
                    onSave={async (name, color) => {
                        await backend.updateDiagramGroup(id, editing.id, name, color);
                    }}
                    onClose={() => setGroupEdit(null)}
                />
            )}
            {confirmBySchema && (
                <ConfirmDialog
                    title="Group by schema?"
                    text={
                        groups.length
                            ? `This makes one group per schema and replaces the ${plural(groups.length, "group")} on this diagram.`
                            : "This makes one group per schema on this diagram."
                    }
                    action="Group by schema"
                    onConfirm={groupBySchema}
                    onClose={() => setConfirmBySchema(false)}
                />
            )}

            {connectFlow.prompt}

            {active &&
                owner === id &&
                slot &&
                createPortal(
                    <DiagramInspector
                        name={diagram.name}
                        connectionName={connection?.name ?? "Removed connection"}
                        selection={selection}
                        tables={boxes}
                        relations={relations}
                        keys={allKeys}
                        groups={groups}
                        labelOf={labelOf}
                        onSelectTable={(key) => selectAndCenter([key])}
                        onSelectRelation={(rid) => setSelection({ tables: new Set(), relation: rid, group: null })}
                        onSelectGroup={(gid) => setSelection({ tables: new Set(), relation: null, group: gid })}
                        onAddTable={(table) => {
                            pendingReveal.current = [tableKeyOf(table.schema, table.table)];
                            void addTables([table]);
                        }}
                        onEditGroup={(gid) => setGroupEdit({ mode: "edit", id: gid })}
                        onUngroup={(gid) => void ungroup(gid)}
                    />,
                    slot,
                )}
        </div>
    );
}
