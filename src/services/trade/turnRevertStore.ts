/**
 * "Rewind to here" on an earlier message. The messages after it are only dimmed and its text goes back into the
 * composer. Undo brings everything back; sending makes it final. Only `send` of the turn runner makes it final, before
 * it builds the history, or the old messages would still be sent. What was dimmed is exactly what goes.
 */

import { resetStableSystemPrompt } from './systemPrefixCore';
import { createEmitter } from '../../utils/emitter';

export interface StagedTurnRevert {
    readonly sessionId: string;
    readonly entryId: string;
    readonly promptText: string;
    readonly stagedAt: number;
}

const stagedBySession = new Map<string, StagedTurnRevert>();
const changes = createEmitter();

export const subscribeTurnRevert = changes.subscribe;

export function getStagedTurnRevert(sessionId: string): StagedTurnRevert | null {
    return stagedBySession.get(sessionId) ?? null;
}

export function stageTurnRevert(sessionId: string, entryId: string, promptText: string): StagedTurnRevert {
    const staged: StagedTurnRevert = {
        sessionId,
        entryId,
        promptText,
        stagedAt: Date.now(),
    };
    stagedBySession.set(sessionId, staged);
    changes.emit();
    return staged;
}

export function clearTurnRevert(sessionId: string): boolean {
    if (!stagedBySession.has(sessionId)) return false;
    stagedBySession.delete(sessionId);
    changes.emit();
    return true;
}

export function commitTurnRevert(sessionId: string): StagedTurnRevert | null {
    const current = stagedBySession.get(sessionId) ?? null;
    if (!current) return null;
    stagedBySession.delete(sessionId);
    // The stored start of the prompt belongs to the old history.
    resetStableSystemPrompt(sessionId);
    changes.emit();
    return current;
}

/** Pure helper: returns true if `entryIndex` sits at or after the staged rewind boundary. */
export function isEntryDimmedByRevert(
    entries: readonly { id: string }[],
    entryId: string,
    staged: StagedTurnRevert | null,
): boolean {
    if (!staged) return false;
    const boundary = entries.findIndex(e => e.id === staged.entryId);
    if (boundary < 0) return false;
    const idx = entries.findIndex(e => e.id === entryId);
    return idx >= boundary;
}

/** Splits the list at that message, which itself goes to `rewound`. If it isn't there any more, nothing is cut. */
export function splitAtRevert<T extends { id: string }>(
    entries: readonly T[],
    entryId: string,
): { kept: T[]; rewound: T[] } {
    const boundary = entries.findIndex(e => e.id === entryId);
    if (boundary < 0) return { kept: [...entries], rewound: [] };
    return { kept: entries.slice(0, boundary), rewound: entries.slice(boundary) };
}
