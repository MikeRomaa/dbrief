import { type HistoryEntry, newScriptStem } from "@/lib/history/history";
import { backend } from "@/lib/ipc/backend";
import { Store } from "@/lib/util/store";

/** An entry removed from history; its open tab closes (asking first if it has a transaction). */
export const historyRemoved = new Store<number | null>(null);

/** Asks the history tab for `id` to run its statement again (the tab confirms writes first). */
export const runAgainRequest = new Store<number | null>(null);

export async function copyEntrySql(entry: HistoryEntry): Promise<void> {
    await navigator.clipboard.writeText(entry.sql);
}

export async function removeEntry(entry: HistoryEntry): Promise<void> {
    await backend.removeHistory(entry.id);
    historyRemoved.set(entry.id);
}

/**
 * Creates `history-<day>.sql` (numbered if taken) at the top of the scripts folder with the entry's
 * SQL, bound to its connection. Returns the new script's path.
 */
export async function openInNewScript(entry: HistoryEntry): Promise<string> {
    const path = await backend.createScript("", newScriptStem());
    const text = entry.sql.trimEnd();
    await backend.writeScript(path, /;$/.test(text) ? `${text}\n` : `${text};\n`);
    await backend.setScriptConnection(path, entry.connection_id);
    return path;
}
