import { Copy, FilePlus, Play, SquareArrowOutUpRight, Trash2 } from "lucide-react";

import type { MenuEntry } from "@/components/ui/Menu";
import { copyEntrySql, openInNewScript, removeEntry, runAgainRequest } from "@/lib/history/actions";
import { type HistoryEntry, openBlocker, previewLine, runAgainBlocker } from "@/lib/history/history";
import { errorMessage } from "@/lib/ipc/backend";

/**
 * The actions on an entry, for lists (side panel, bottom panel, earlier runs): open, run again (in
 * the entry's tab), open in a new script, copy SQL and remove. `onAnnounce` reports results to screen
 * readers.
 */
interface HistoryMenuOptions {
    onOpen: (entry: HistoryEntry, preview: boolean) => void;
    onOpenScript: (path: string) => void;
    onProblem: (message: string) => void;
    onAnnounce: (message: string) => void;
}

export function useHistoryMenu({ onOpen, onOpenScript, onProblem, onAnnounce }: HistoryMenuOptions) {
    const copy = (entry: HistoryEntry) =>
        void copyEntrySql(entry)
            .then(() => onAnnounce("SQL copied"))
            .catch((e) => onProblem(errorMessage(e)));

    const remove = (entry: HistoryEntry) =>
        void removeEntry(entry)
            .then(() => onAnnounce(`Removed ${previewLine(entry.sql).slice(0, 60)} from history`))
            .catch((e) => onProblem(errorMessage(e)));

    const runAgain = (entry: HistoryEntry) => {
        onOpen(entry, false);
        runAgainRequest.set(entry.id);
    };

    const newScript = (entry: HistoryEntry) =>
        void openInNewScript(entry)
            .then(onOpenScript)
            .catch((e) => onProblem(errorMessage(e)));

    const entries = (entry: HistoryEntry): MenuEntry[] => [
        {
            label: "Open",
            icon: <SquareArrowOutUpRight size={14} />,
            hint: "Enter",
            onSelect: () => onOpen(entry, false),
        },
        {
            label: "Run again",
            icon: <Play size={14} />,
            disabled: runAgainBlocker(entry) !== null,
            onSelect: () => runAgain(entry),
        },
        {
            label: "Open in new script",
            icon: <FilePlus size={14} />,
            disabled: openBlocker(entry) !== null,
            onSelect: () => newScript(entry),
        },
        { label: "Copy SQL", icon: <Copy size={14} />, hint: "⌘C", onSelect: () => copy(entry) },
        "separator",
        {
            label: "Remove from history",
            icon: <Trash2 size={14} />,
            hint: "Delete",
            danger: true,
            onSelect: () => remove(entry),
        },
    ];

    return { entries, copy, remove, runAgain, newScript };
}
