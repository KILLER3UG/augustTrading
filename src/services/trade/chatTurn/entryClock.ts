/** Ids and durations for transcript rows. */

import * as chatStore from '../chatStore';

export const newId = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/** Milliseconds worked since `start`, the epoch-ms the row was painted. Undefined when the start is
 *  unknown, so the row shows no duration instead of a wrong one. */
export const workedMsFor = (start: number | null | undefined): number | undefined =>
    typeof start === 'number' && Number.isFinite(start) ? Math.max(0, Date.now() - start) : undefined;

/** The epoch-ms a row was created, read from the live store. */
export const entryAtRef = (sid: string, entryId: string): number | undefined => {
    const found = chatStore.getSnapshot().sessions.find(s => s.id === sid)?.entries.find(e => e.id === entryId);
    return found?.at;
};
