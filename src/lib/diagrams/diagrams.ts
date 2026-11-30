import { z } from "zod";

import { backend, errorMessage } from "@/lib/ipc/backend";
import { type Diagram_Serialize, events } from "@/lib/ipc/bindings";
import { Store } from "@/lib/util/store";

export type Diagram = Diagram_Serialize;

// ---- Tab keys ----

const PREFIX = "/diagram/";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A diagram tab's key. Like table tabs, it starts with "/", which no script path can. */
export function diagramKey(id: string): string {
    return `${PREFIX}${id}`;
}

export function isDiagramKey(key: string): boolean {
    return key.startsWith(PREFIX);
}

/** The diagram id a tab key names; `null` for other tabs or a malformed key. */
export function parseDiagramKey(key: string): string | null {
    if (!isDiagramKey(key)) return null;
    const rest = key.slice(PREFIX.length);
    return UUID.test(rest) ? rest.toLowerCase() : null;
}

// ---- Options and viewport ----

/** Per-diagram options, saved as JSON in `diagrams.options`. Unknown or broken values fall back. */
export const diagramOptions = z.object({
    columns: z.enum(["all", "keys"]).catch("all"),
    snap: z.boolean().catch(true),
    rowCounts: z.boolean().catch(true),
});
export type DiagramOptions = z.infer<typeof diagramOptions>;

export const DEFAULT_OPTIONS: DiagramOptions = { columns: "all", snap: true, rowCounts: true };

export function parseOptions(raw: string | null | undefined): DiagramOptions {
    try {
        return diagramOptions.parse(JSON.parse(raw ?? "{}") ?? {});
    } catch {
        return DEFAULT_OPTIONS;
    }
}

/** The canvas point at the middle of the view, and the zoom (canvas px per screen px). */
export interface Viewport {
    cx: number;
    cy: number;
    zoom: number;
}

const viewportSchema = z.object({ cx: z.number(), cy: z.number(), zoom: z.number().positive() });

export function parseViewport(raw: string | null | undefined): Viewport | null {
    if (!raw) return null;
    try {
        const parsed = viewportSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

// ---- Group colors ----

/**
 * Group colors: each has an outline (`--group-<name>`) and a tint for its area (`--group-<name>-bg`)
 * in both themes (`tokens.css`). Names are stored in `diagram_groups.color`.
 */
export const GROUP_COLORS = ["blue", "green", "orange", "purple", "teal", "red", "yellow", "gray"] as const;
export type GroupColor = (typeof GROUP_COLORS)[number];

export const GROUP_COLOR_LABELS: Record<GroupColor, string> = {
    blue: "Blue",
    green: "Green",
    orange: "Orange",
    purple: "Purple",
    teal: "Teal",
    red: "Red",
    yellow: "Yellow",
    gray: "Gray",
};

export function groupColor(name: string): GroupColor {
    return GROUP_COLORS.find((c) => c === name) ?? "gray";
}

/** The first color no group uses yet, else the next in turn. */
export function nextGroupColor(used: readonly string[]): GroupColor {
    return GROUP_COLORS.find((c) => !used.includes(c)) ?? GROUP_COLORS[used.length % GROUP_COLORS.length] ?? "blue";
}

// ---- Names ----

/** "orders copy", then "orders copy 2", … avoiding names already taken on the connection. */
export function copyName(name: string, taken: readonly string[]): string {
    const base = `${name} copy`;
    if (!taken.includes(base)) return base;
    for (let n = 2; ; n++) {
        const candidate = `${base} ${n}`;
        if (!taken.includes(candidate)) return candidate;
    }
}

/** "Diagram", then "Diagram 2", … for a new diagram on a connection. */
export function newDiagramName(taken: readonly string[]): string {
    if (!taken.includes("Diagram")) return "Diagram";
    for (let n = 2; ; n++) {
        const candidate = `Diagram ${n}`;
        if (!taken.includes(candidate)) return candidate;
    }
}

// ---- The list of diagrams ----

export interface DiagramsState {
    diagrams: Diagram[];
    loaded: boolean;
    error: string | null;
}

/** Every saved diagram, reloaded on `diagrams-changed`. */
export const diagramsStore = new Store<DiagramsState>({ diagrams: [], loaded: false, error: null });

/** Bumped with the id of a diagram that changed (`null` for any), so open tabs reload. */
export const diagramChanged = new Store<{ id: string | null; at: number }>({ id: null, at: 0 });

export async function loadDiagrams(): Promise<void> {
    try {
        const diagrams = await backend.listDiagrams();
        diagramsStore.set({ diagrams, loaded: true, error: null });
    } catch (e) {
        diagramsStore.set({ ...diagramsStore.get(), loaded: true, error: errorMessage(e) });
    }
}

/** Loads the list and listens for `diagrams-changed`. Returns the unlisten function. */
export function listenForDiagramChanges(): () => void {
    void loadDiagrams();
    const unlisten = events.diagramsChanged.listen(({ payload }) => {
        void loadDiagrams();
        diagramChanged.set({ id: payload.id ?? null, at: Date.now() });
    });
    return () => void unlisten.then((off) => off());
}

/** Asks the diagram tab `id` to add tables, select and center them (the Explorer's "Add to diagram"). */
export const revealInDiagram = new Store<{ id: string; tables: { schema: string; table: string }[] } | null>(null);

/**
 * The inspector's slot for the active diagram tab: the shell's inspector renders `inspectorSlot`,
 * and while `inspectorOwner` names a diagram, the tab portals its Diagram view there instead of
 * the cell inspector.
 */
export const inspectorSlot = new Store<HTMLElement | null>(null);
export const inspectorOwner = new Store<string | null>(null);

/** A diagram deleted from the side panel; its open tab closes. */
export const diagramDeleted = new Store<string | null>(null);
