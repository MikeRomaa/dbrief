import { Ban, CircleCheck, CircleSlash, CircleX } from "lucide-react";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";

import { ContextMenu, type MenuEntry } from "@/components/ui/Menu";
import { colorTagVar } from "@/lib/connections/connectionFormat";
import type { TreeIndex } from "@/lib/connections/connectionTree";
import {
    entryTags,
    groupByDay,
    type HistoryEntry,
    previewLine,
    STATUS_LABELS,
    statsLabel,
    timeLabel,
} from "@/lib/history/history";

import styles from "@/components/history/HistoryList.module.css";

const STATUS_ICONS = {
    ok: CircleCheck,
    error: CircleX,
    canceled: CircleSlash,
    blocked: Ban,
} as const;

/** One entry's lines: time, status, connection and stats; the SQL; the error or tags. */
export function HistoryRow({
    entry,
    index,
    showConnection = true,
}: {
    entry: HistoryEntry;
    index: TreeIndex;
    showConnection?: boolean;
}) {
    const Icon = STATUS_ICONS[entry.status];
    const connection = index.connections.get(entry.connection_id);
    const tags = entryTags(entry);
    const stats = statsLabel(entry);
    return (
        <>
            <span className={styles.meta}>
                <span className={styles.time}>{timeLabel(entry.started_at)}</span>
                <span className={styles.status} data-status={entry.status}>
                    <Icon size={12} aria-hidden="true" />
                    {entry.status === "ok" ? (
                        <span className="visually-hidden">{STATUS_LABELS.ok}</span>
                    ) : (
                        STATUS_LABELS[entry.status]
                    )}
                </span>
                {showConnection && (
                    <span className={styles.connection}>
                        <span
                            className={styles.dot}
                            style={{ background: colorTagVar(connection?.color_tag ?? null) }}
                            aria-hidden="true"
                        />
                        {connection?.name ?? "Removed connection"}
                    </span>
                )}
                <span className={styles.spacer} />
                {stats && <span className={styles.stats}>{stats}</span>}
            </span>
            <span className={styles.sql}>{previewLine(entry.sql)}</span>
            {entry.error_message && entry.status !== "ok" && (
                <span className={styles.error}>{previewLine(entry.error_message)}</span>
            )}
            {tags.length > 0 && (
                <span className={styles.tags}>
                    {tags.map((t) => (
                        <span key={t} className={styles.tag}>
                            {t}
                        </span>
                    ))}
                </span>
            )}
        </>
    );
}

/**
 * A list of entries (WAI-ARIA listbox with roving focus), optionally grouped by day. Single click or
 * Space previews, double click or Enter pins, Delete removes, ⌘C copies the SQL, and the context menu
 * (right-click, Menu key, Shift+F10) has every action. Scrolling near the end calls `onLoadMore`.
 */
interface HistoryListProps {
    label: string;
    entries: HistoryEntry[];
    index: TreeIndex;
    grouped?: boolean;
    showConnection?: boolean;
    activeId?: number | null;
    onOpen: (entry: HistoryEntry, preview: boolean) => void;
    onRemove?: (entry: HistoryEntry) => void;
    onCopy?: (entry: HistoryEntry) => void;
    menuEntries?: (entry: HistoryEntry) => MenuEntry[];
    onLoadMore?: () => void;
}

const LOAD_MORE_PX = 200;

export function HistoryList({
    label,
    entries,
    index,
    grouped = false,
    showConnection = true,
    activeId = null,
    onOpen,
    onRemove,
    onCopy,
    menuEntries,
    onLoadMore,
}: HistoryListProps) {
    const listRef = useRef<HTMLDivElement>(null);
    const [focused, setFocused] = useState<number | null>(null);
    const [menu, setMenu] = useState<{ x: number; y: number; entry: HistoryEntry } | null>(null);
    const groups = useMemo(
        () => (grouped ? groupByDay(entries) : [{ key: "all", label: "", entries }]),
        [entries, grouped],
    );

    // The focusable option: the focused one if it is still listed, else the active tab's, else the first.
    const tabStop =
        (focused !== null && entries.some((e) => e.id === focused) ? focused : null) ??
        (activeId !== null && entries.some((e) => e.id === activeId) ? activeId : null) ??
        entries[0]?.id ??
        null;

    const focusAt = (i: number) => {
        const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]');
        const target = options?.[Math.max(0, Math.min(i, options.length - 1))];
        target?.focus();
        target?.scrollIntoView({ block: "nearest" });
    };

    const openMenu = (entry: HistoryEntry, el: HTMLElement) => {
        const rect = el.getBoundingClientRect();
        setMenu({ x: rect.left + 24, y: rect.bottom, entry });
    };

    const onKeyDown = (entry: HistoryEntry, i: number, e: KeyboardEvent<HTMLDivElement>) => {
        const mod = e.metaKey || e.ctrlKey;
        switch (e.key) {
            case "ArrowDown":
                e.preventDefault();
                return focusAt(i + 1);
            case "ArrowUp":
                e.preventDefault();
                return focusAt(i - 1);
            case "Home":
                e.preventDefault();
                return focusAt(0);
            case "End":
                e.preventDefault();
                return focusAt(entries.length - 1);
            case "Enter":
                e.preventDefault();
                return onOpen(entry, false);
            case " ":
                e.preventDefault();
                return onOpen(entry, true);
            case "Delete":
            case "Backspace":
                if (!onRemove) return;
                e.preventDefault();
                // Keep focus in the list, on the entry that takes this one's place.
                setFocused(entries[i + 1]?.id ?? entries[i - 1]?.id ?? null);
                return onRemove(entry);
            case "ContextMenu":
                if (!menuEntries) return;
                e.preventDefault();
                return openMenu(entry, e.currentTarget);
            case "F10":
                if (!e.shiftKey || !menuEntries) return;
                e.preventDefault();
                return openMenu(entry, e.currentTarget);
            case "c":
            case "C":
                if (!mod || !onCopy || window.getSelection()?.toString()) return;
                e.preventDefault();
                return onCopy(entry);
        }
    };

    let position = -1;
    return (
        <>
            <div
                ref={listRef}
                role="listbox"
                aria-label={label}
                className={styles.list}
                onScroll={(e) => {
                    const el = e.currentTarget;
                    if (onLoadMore && el.scrollHeight - el.scrollTop - el.clientHeight < LOAD_MORE_PX) onLoadMore();
                }}
            >
                {groups.map((group) => (
                    // biome-ignore lint/a11y/useSemanticElements: a group of options inside a listbox (WAI-ARIA), not a form fieldset.
                    <div key={group.key} role="group" aria-label={group.label || undefined}>
                        {grouped && (
                            <div className={styles.day} aria-hidden="true">
                                {group.label}
                            </div>
                        )}
                        {group.entries.map((entry) => {
                            position += 1;
                            const i = position;
                            return (
                                <div
                                    key={entry.id}
                                    role="option"
                                    aria-selected={entry.id === activeId}
                                    tabIndex={entry.id === tabStop ? 0 : -1}
                                    className={styles.row}
                                    data-status={entry.status}
                                    onFocus={() => setFocused(entry.id)}
                                    onClick={() => onOpen(entry, true)}
                                    onDoubleClick={() => onOpen(entry, false)}
                                    onKeyDown={(e) => onKeyDown(entry, i, e)}
                                    onContextMenu={(e) => {
                                        if (!menuEntries) return;
                                        e.preventDefault();
                                        e.currentTarget.focus();
                                        setMenu({ x: e.clientX, y: e.clientY, entry });
                                    }}
                                >
                                    <HistoryRow entry={entry} index={index} showConnection={showConnection} />
                                </div>
                            );
                        })}
                    </div>
                ))}
            </div>
            {menu && menuEntries && (
                <ContextMenu
                    label="History entry"
                    at={menu}
                    entries={menuEntries(menu.entry)}
                    onClose={() => setMenu(null)}
                    returnFocus={listRef.current?.querySelector<HTMLElement>('[role="option"][tabindex="0"]')}
                />
            )}
        </>
    );
}
