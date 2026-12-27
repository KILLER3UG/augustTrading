/**
 * Keeps what each tool returned, so that a row in the chat can be opened later, also after a reload. The chat itself
 * stores only one line per tool. It is separate from the chat, because the results would otherwise make the chats too
 * large for a backup. When it is full, new results are refused; nothing stored is deleted for them.
 */

import type { ToolPayload } from '../analysis/DeskToolsService';

/** Characters kept per result, the same as one page of `readToolArtifact`. */
export const MAX_PAYLOAD_CHARS = 8_000;

/** Total chars across all payloads for one user. */
export const MAX_PAYLOAD_TOTAL_CHARS = 1_000_000;

export interface StoredToolPayload {
    toolCallId: string;
    name: string;
    label: string;
    ok: boolean;
    artifact: string | null;
    kept?: number;
    total?: number;
    text: string;
    /** Epoch-ms, for a stable oldest-first order when the budget is refused. */
    at: number;
}

/** Why a result couldn't be kept. The page can show it. */
export interface PayloadWriteFailure {
    kind: 'quota' | 'budget' | 'error';
    /** Bytes this write wanted to store. */
    bytes: number;
    at: number;
    message?: string;
}

const keyFor = (user: string): string => `trade_tool_payloads_v1_${user}`;

const activeUser = (): string => {
    // The active trader, or 'default'.
    return (typeof localStorage !== 'undefined' && localStorage.getItem('last_active_user')) || 'default';
};

let failure: PayloadWriteFailure | null = null;

/** The last failure, or null. It stays until a later save works. */
export const getPayloadWriteFailure = (): PayloadWriteFailure | null => failure;

const recordFailure = (next: PayloadWriteFailure): void => { failure = next; };

const clearFailure = (): void => { failure = null; };

const readAll = (user: string): StoredToolPayload[] => {
    try {
        const raw = localStorage.getItem(keyFor(user));
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        // A damaged entry is left out. An error here would stop the running answer.
        return parsed.filter((p): p is StoredToolPayload =>
            !!p && typeof p === 'object' && typeof (p as StoredToolPayload).toolCallId === 'string');
    } catch {
        return [];
    }
};

const writeAll = (user: string, payloads: StoredToolPayload[]): void => {
    localStorage.setItem(keyFor(user), JSON.stringify(payloads));
};

/**
 * Stores one result. Returns true when it was kept. A storage error is noted and then thrown again, so that the caller
 * can go on and the loss still shows.
 */
export const saveToolPayload = (payload: ToolPayload, now = Date.now()): boolean => {
    const user = activeUser();
    // Shortened here, because results of a model's own tools can be any length.
    const text = payload.text.length > MAX_PAYLOAD_CHARS ? payload.text.slice(0, MAX_PAYLOAD_CHARS) : payload.text;
    const stored: StoredToolPayload = {
        toolCallId: payload.toolCallId,
        name: payload.name,
        label: payload.label,
        ok: payload.ok,
        artifact: payload.artifact,
        ...(payload.kept !== undefined ? { kept: payload.kept } : {}),
        ...(payload.total !== undefined ? { total: payload.total } : {}),
        text,
        at: now,
    };

    try {
        const all = readAll(user);
        // Newest last. A repeat id replaces in place rather than appending —
        // a retried call has one payload, not two.
        const existing = all.findIndex(p => p.toolCallId === stored.toolCallId);
        const next = existing >= 0 ? all.map((p, i) => (i === existing ? stored : p)) : [...all, stored];

        // Full: this one is refused, the older ones stay.
        const total = next.reduce((n, p) => n + p.text.length, 0);
        if (total > MAX_PAYLOAD_TOTAL_CHARS) {
            const withoutNewest = existing >= 0 ? all : next.slice(0, -1);
            const after = withoutNewest.reduce((n, p) => n + p.text.length, 0);
            if (after > MAX_PAYLOAD_TOTAL_CHARS) {
                // Already too full: change nothing.
                recordFailure({ kind: 'budget', bytes: text.length, at: now });
                return false;
            }
            recordFailure({
                kind: 'budget',
                bytes: text.length,
                at: now,
                message: `payload store is at its ${MAX_PAYLOAD_TOTAL_CHARS}-char ceiling`,
            });
            writeAll(user, withoutNewest);
            return false;
        }

        writeAll(user, next);
        clearFailure();
        return true;
    } catch (e) {
        // The storage is full or closed. Noted, then thrown again.
        recordFailure({
            kind: 'quota',
            bytes: text.length,
            at: now,
            message: e instanceof Error ? e.message : String(e),
        });
        throw e;
    }
};

/** The payload behind one tool call, or null when it was never kept. */
export const readToolPayload = (toolCallId: string): StoredToolPayload | null =>
    readAll(activeUser()).find(p => p.toolCallId === toolCallId) ?? null;

/** Every payload for the active user, oldest first. */
export const listToolPayloads = (): StoredToolPayload[] => readAll(activeUser());

/** Total chars currently stored — what a Health-style surface would report. */
export const payloadStoreSize = (): number => listToolPayloads().reduce((n, p) => n + p.text.length, 0);

/** Clear every payload for the active user. */
export const clearToolPayloads = (): void => {
    try { localStorage.removeItem(keyFor(activeUser())); } catch { /* nothing to clear */ }
};

/** Test seam: forget the sticky failure. */
export const __clearPayloadFailureForTests = (): void => { failure = null; };
