/**
 * The text of a running answer. It is painted at most once per frame and saved only when the answer is done. Doing that
 * for every word would redraw everything and keep pushing the save back.
 */

import type { LiveSession } from '../chatStoreTypes';
import { publish, replaceSession } from './state';

type Change = (s: LiveSession) => LiveSession;

/** By session id. */
const waiting = new Map<string, { changes: Change[]; cancel: () => void }>();

/** Puts the waiting text into one chat, or into all. True when there was some. */
export const applyWaiting = (id?: string): boolean => {
    const ids = id === undefined ? [...waiting.keys()] : [id];
    const found = ids.filter(key => waiting.has(key));
    for (const key of found) {
        const { changes, cancel } = waiting.get(key)!;
        cancel();
        waiting.delete(key);
        replaceSession(key, session => changes.reduce((s, change) => change(s), session));
    }
    return found.length > 0;
};

export const flushEphemeral = (id: string): void => { if (applyWaiting(id)) publish(); };

/** Calls back with the next frame. A hidden tab gets no frames, so there it uses a timer. */
const onNextFrame = (run: () => void): (() => void) => {
    if (typeof document !== 'undefined' && document.hidden) {
        const timer = window.setTimeout(run, 24);
        return () => window.clearTimeout(timer);
    }
    const frame = window.requestAnimationFrame(run);
    return () => window.cancelAnimationFrame?.(frame);
};

export const queueChange = (id: string, change: Change): void => {
    const queued = waiting.get(id);
    if (queued) {
        queued.changes.push(change);
        return;
    }
    const entry = { changes: [change], cancel: (): void => undefined };
    waiting.set(id, entry);
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') flushEphemeral(id);
    else entry.cancel = onNextFrame(() => flushEphemeral(id));
};
