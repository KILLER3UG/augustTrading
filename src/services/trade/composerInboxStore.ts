/**
 * composerInboxStore — reactive in-memory queue/steer/failed-outbox store
 * keyed by session id. Lives outside `chatStore.ts` so `composerQueueCore`
 * stays out of the startup entry chunk while still giving `ChatComposer` and
 * `chatTurnRunner` a single 1:1 reactive source of truth.
 */

import {
    EMPTY_COMPOSER_INBOX,
    dismissFailedOutboxItem,
    enqueueInboxItem,
    recordSendFailure,
    removeInboxItem,
    reorderInboxItem,
    setInboxItemDelivery,
    undoRemoveInboxItem,
    type ComposerInboxState,
    type QueueDelivery,
} from '../../utils/composerQueueCore';

const inboxBySid = new Map<string, ComposerInboxState>();
const inboxListeners = new Set<() => void>();

const emitInbox = (): void => {
    inboxListeners.forEach(fn => {
        try { fn(); } catch { /* local subscriber */ }
    });
};

export const subscribeComposerInbox = (fn: () => void): (() => void) => {
    inboxListeners.add(fn);
    return () => { inboxListeners.delete(fn); };
};

export const getComposerInbox = (sid?: string): ComposerInboxState => {
    const target = sid || '__default__';
    return inboxBySid.get(target) ?? EMPTY_COMPOSER_INBOX;
};

const updateComposerInbox = (
    sid: string | undefined,
    fn: (prev: ComposerInboxState) => ComposerInboxState,
): void => {
    const target = sid || '__default__';
    const prev = inboxBySid.get(target) ?? EMPTY_COMPOSER_INBOX;
    const next = fn(prev);
    if (next === prev) return;
    inboxBySid.set(target, next);
    emitInbox();
};

export const enqueueComposerInbox = (text: string, delivery: QueueDelivery, sid?: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    updateComposerInbox(sid, prev => enqueueInboxItem(prev, {
        id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text: trimmed,
        delivery,
    }));
};

export const setComposerInboxDelivery = (id: string, delivery: QueueDelivery, sid?: string): void => {
    updateComposerInbox(sid, prev => setInboxItemDelivery(prev, id, delivery));
};

export const reorderComposerInbox = (id: string, delta: -1 | 1, sid?: string): void => {
    updateComposerInbox(sid, prev => reorderInboxItem(prev, id, delta));
};

export const removeComposerInbox = (id: string, sid?: string): void => {
    updateComposerInbox(sid, prev => removeInboxItem(prev, id));
};

export const undoRemoveComposerInbox = (sid?: string): void => {
    updateComposerInbox(sid, prev => undoRemoveInboxItem(prev));
};

export const recordComposerSendFailure = (text: string, reason: string, sid?: string): void => {
    updateComposerInbox(sid, prev => recordSendFailure(prev, {
        id: `fail-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text,
        reason,
    }));
};

export const dismissComposerSendFailure = (id: string, sid?: string): void => {
    updateComposerInbox(sid, prev => dismissFailedOutboxItem(prev, id));
};

const takeByDelivery = (delivery: QueueDelivery, sid?: string): string | null => {
    const target = sid || '__default__';
    const prev = inboxBySid.get(target);
    if (!prev || prev.items.length === 0) return null;
    const hit = prev.items.find(i => i.delivery === delivery);
    if (!hit) return null;
    const next: ComposerInboxState = { ...prev, items: prev.items.filter(i => i.id !== hit.id) };
    inboxBySid.set(target, next);
    emitInbox();
    return hit.text;
};

export const takeSteering = (sid?: string): string | null => takeByDelivery('steer', sid);
export const takeFollowUp = (sid?: string): string | null => takeByDelivery('queue', sid);

export const clearComposerInbox = (): void => {
    if (inboxBySid.size === 0) return;
    inboxBySid.clear();
    emitInbox();
};
