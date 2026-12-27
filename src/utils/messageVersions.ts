/**
 * Versions of an answer, and turns taken off a chat by a revert. The dock and the Agents page store messages in
 * different forms, so each turns its rows into a `TurnSnapshot` and shares the counting and the list work here.
 */

import type { ToolAction } from '../types/message';
import type { ReasoningEffort } from '../types/provider';

/**
 * One version of an answer. The fields have the same types as in the message, so an old version is shown by the same
 * components.
 */
export interface TurnSnapshot {
    text: string;
    reasoning: string;
    /** The thinking per model, on the Agents page. `reasoning` is what a row shows. */
    processes?: Record<string, string>;
    /** One line per tool, in the order of the calls. */
    tools: string[];
    /** The id of the stored result for each line in `tools`. Empty when nothing was stored. */
    toolIds: string[];
    /** What the model saved or changed. A revert doesn't undo it. */
    actions?: ToolAction[];
    /** Milliseconds of work. */
    workedMs?: number;
    /** How hard the model was asked to think. */
    effort?: ReasoningEffort;
    /** What the provider said when this version failed. */
    error?: string;
    /** When it finished, in milliseconds. */
    at: number;
}

export interface Versioned {
    /** Older versions, oldest first. The newest one is the row itself and is not in this list. */
    gens?: TurnSnapshot[];
    /** The version on screen. Without it, the newest. */
    gen?: number;
}

/** The older ones plus the row itself. */
export const versionCount = (row: Versioned): number => (row.gens?.length ?? 0) + 1;

/** Whether there is anything to step between. */
export const hasVersions = (row: Versioned): boolean => (row.gens?.length ?? 0) > 0;

/** The version on screen, always inside the range. */
export const activeIndex = (row: Versioned): number => {
    const last = versionCount(row) - 1;
    const raw = typeof row.gen === 'number' && Number.isFinite(row.gen) ? row.gen : last;
    return Math.min(last, Math.max(0, Math.trunc(raw)));
};

/** Goes round: after the last version comes the first. */
export const stepIndex = (row: Versioned, delta: number): number => {
    const n = versionCount(row);
    if (n <= 1) return 0;
    return ((activeIndex(row) + Math.trunc(delta)) % n + n) % n;
};

/** The words the trader sent before they edited the message. */
export interface PromptEdit {
    text: string;
    at: number;
}

/** Oldest first. */
export const pushEdit = (
    prior: PromptEdit[] | undefined,
    text: string,
    at: number,
): PromptEdit[] => [...(prior ?? []), { text, at }];

/** Turns that a revert took off a chat, with their old place. */
export interface ParkedTail<T> {
    /** The row after which the chat was cut. */
    afterId: string;
    at: number;
    rows: T[];
    /** For `parkById`: the row before each parked one, so that every row can go back to its place. */
    anchors?: string[];
}

/** Cuts a chat after a row. The caller must keep the removed rows. An unknown id cuts nothing. */
export const splitAt = <T extends { id: string }>(
    rows: T[],
    afterId: string,
    at: number = Date.now(),
): { keep: T[]; parked: ParkedTail<T> | null } => {
    const idx = rows.findIndex(r => r.id === afterId);
    if (idx < 0) return { keep: rows, parked: null };
    const tail = rows.slice(idx + 1);
    if (tail.length === 0) return { keep: rows, parked: null };
    return { keep: rows.slice(0, idx + 1), parked: { afterId, at, rows: tail } };
};

/** Takes the newest parked turns back. Null when there are none. */
export const popParked = <T>(
    parked: ParkedTail<T>[] | undefined,
): { rows: T[]; rest: ParkedTail<T>[] | null } => {
    if (!parked?.length) return { rows: [], rest: null };
    const last = parked[parked.length - 1];
    return { rows: last.rows, rest: parked.slice(0, -1) };
};

/** Puts parked rows back at the end. A row that is in the chat again already is left out. */
export const mergeParked = <T extends { id: string }>(live: T[], parkedRows: T[]): T[] => {
    const have = new Set(live.map(r => r.id));
    return [...live, ...parkedRows.filter(r => !have.has(r.id))];
};

/**
 * Parks the named rows, which need not be the end of the chat: a bot's rows stand between those of others. `afterId` is
 * empty when the first row is parked.
 */
export const parkById = <T extends { id: string }>(
    rows: T[],
    ids: ReadonlySet<string>,
    at: number = Date.now(),
): { keep: T[]; parked: ParkedTail<T> | null } => {
    const first = rows.findIndex(r => ids.has(r.id));
    if (first < 0) return { keep: rows, parked: null };
    const parkedRows: T[] = [];
    const anchors: string[] = [];
    rows.forEach((r, i) => {
        if (!ids.has(r.id)) return;
        parkedRows.push(r);
        anchors.push(i > 0 ? rows[i - 1].id : '');
    });
    return {
        keep: rows.filter(r => !ids.has(r.id)),
        parked: { afterId: first > 0 ? rows[first - 1].id : '', at, rows: parkedRows, anchors },
    };
};

/**
 * Puts each row back after the one it followed, in the old order. Without that row it goes after the last one put back,
 * or at the end.
 */
const restoreAnchored = <T extends { id: string }>(live: T[], tail: ParkedTail<T>): T[] => {
    const anchors = tail.anchors;
    if (!anchors || anchors.length !== tail.rows.length) return mergeParked(live, tail.rows);
    const out = [...live];
    const have = new Set(live.map(r => r.id));
    let prev = -1;
    tail.rows.forEach((row, i) => {
        if (have.has(row.id)) return;
        const anchor = anchors[i];
        const at = anchor === '' ? -1 : out.findIndex(r => r.id === anchor);
        const after = anchor === '' ? Math.max(-1, prev) : at >= 0 ? Math.max(at, prev) : (prev >= 0 ? prev : out.length - 1);
        out.splice(after + 1, 0, row);
        have.add(row.id);
        prev = after + 1;
    });
    return out;
};

/** Takes back the newest parked turns that hold one of these rows. The others stay parked. */
export const unparkById = <T extends { id: string }>(
    live: T[],
    parked: ParkedTail<T>[] | undefined,
    ids: ReadonlySet<string>,
): { live: T[]; parked: ParkedTail<T>[] | undefined } => {
    const list = parked ?? [];
    let idx = -1;
    for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].rows.some(r => ids.has(r.id))) { idx = i; break; }
    }
    if (idx < 0) return { live, parked };
    const rest = list.filter((_, i) => i !== idx);
    return { live: restoreAnchored(live, list[idx]), parked: rest.length ? rest : undefined };
};

/** How many saves and changes the parked turns made. A revert doesn't undo them, and the notice says so. */
export const countActions = (rows: Array<{ actions?: ToolAction[] }>): number =>
    rows.reduce((n, r) => n + (r.actions?.length ?? 0), 0);
