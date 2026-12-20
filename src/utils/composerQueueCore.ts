/**
 * composerQueueCore — pure state machine for the interactive Queue/Steer tray
 * and Send-Failed Outbox (ported from OpenCode's `features/inbox/src/`).
 */

export type QueueDelivery = 'queue' | 'steer';

export interface ComposerQueueItem {
    readonly id: string;
    readonly text: string;
    readonly delivery: QueueDelivery;
    readonly createdAt: number;
}

export interface OutboxFailedItem {
    readonly id: string;
    readonly text: string;
    readonly reason: string;
    readonly failedAt: number;
}

export interface ComposerInboxState {
    readonly items: readonly ComposerQueueItem[];
    readonly editingId: string | null;
    readonly lastRemoved: ComposerQueueItem | null;
    readonly failedOutbox: readonly OutboxFailedItem[];
}

export const EMPTY_COMPOSER_INBOX: ComposerInboxState = Object.freeze({
    items: Object.freeze([]),
    editingId: null,
    lastRemoved: null,
    failedOutbox: Object.freeze([]),
});

export function enqueueInboxItem(
    state: ComposerInboxState,
    item: Omit<ComposerQueueItem, 'createdAt'> & { createdAt?: number },
): ComposerInboxState {
    const clean = item.text.trim();
    if (!clean) return state;
    const entry: ComposerQueueItem = {
        id: item.id,
        text: clean,
        delivery: item.delivery,
        createdAt: item.createdAt ?? Date.now(),
    };
    return { ...state, items: [...state.items, entry], lastRemoved: null };
}

export function setInboxItemDelivery(
    state: ComposerInboxState,
    id: string,
    delivery: QueueDelivery,
): ComposerInboxState {
    const idx = state.items.findIndex(i => i.id === id);
    if (idx < 0 || state.items[idx].delivery === delivery) return state;
    const next = state.items.slice();
    next[idx] = { ...next[idx], delivery };
    return { ...state, items: next };
}

export function updateInboxItemText(
    state: ComposerInboxState,
    id: string,
    newText: string,
): ComposerInboxState {
    const clean = newText.trim();
    if (!clean) return removeInboxItem(state, id);
    const idx = state.items.findIndex(i => i.id === id);
    if (idx < 0) return state;
    const next = state.items.slice();
    next[idx] = { ...next[idx], text: clean };
    return {
        ...state,
        items: next,
        editingId: state.editingId === id ? null : state.editingId,
    };
}

export function reorderInboxItem(
    state: ComposerInboxState,
    id: string,
    delta: -1 | 1,
): ComposerInboxState {
    const idx = state.items.findIndex(i => i.id === id);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= state.items.length) return state;
    const next = state.items.slice();
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    return { ...state, items: next };
}

export function removeInboxItem(state: ComposerInboxState, id: string): ComposerInboxState {
    const found = state.items.find(i => i.id === id);
    if (!found) return state;
    return {
        ...state,
        items: state.items.filter(i => i.id !== id),
        editingId: state.editingId === id ? null : state.editingId,
        lastRemoved: found,
    };
}

export function undoRemoveInboxItem(state: ComposerInboxState): ComposerInboxState {
    if (!state.lastRemoved) return state;
    return {
        ...state,
        items: [...state.items, state.lastRemoved],
        lastRemoved: null,
    };
}

export function recordSendFailure(
    state: ComposerInboxState,
    item: Omit<OutboxFailedItem, 'failedAt'> & { failedAt?: number },
): ComposerInboxState {
    const clean = item.text.trim();
    if (!clean) return state;
    const nextItem: OutboxFailedItem = {
        id: item.id,
        text: clean,
        reason: item.reason || 'Send failed',
        failedAt: item.failedAt ?? Date.now(),
    };
    return {
        ...state,
        failedOutbox: [nextItem, ...state.failedOutbox.filter(f => f.id !== item.id)].slice(0, 8),
    };
}

export function dismissFailedOutboxItem(state: ComposerInboxState, id: string): ComposerInboxState {
    if (!state.failedOutbox.some(f => f.id === id)) return state;
    return {
        ...state,
        failedOutbox: state.failedOutbox.filter(f => f.id !== id),
    };
}
