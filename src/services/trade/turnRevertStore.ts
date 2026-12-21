/**
 * turnRevertStore — non-destructive staged Turn Revert / Unrevert
 * (ported from OpenCode's `packages/core/src/session/revert.ts`).
 *
 * Clicking "Rewind to here" on any earlier user message stages a revert:
 *  - Turns after `entryId` render dimmed (non-destructive preview).
 *  - The target user prompt loads back into the composer for refinement.
 *  - Clicking "Undo rewind" clears the staged revert with zero history loss.
 *  - Sending a replacement prompt commits the rewind cleanly.
 *
 * ONE consumer commits: the turn runner's `send`, after its refusal guards and
 * BEFORE it builds the model's history or paints the optimistic rows. The
 * composer only stages and clears. A second consumer is how the rewind used to
 * vanish — whoever committed first got the row, and the trim never ran.
 *
 * What the runner drops is `splitAtRevert` over the SAME merged thread the
 * transcript dims (`isEntryDimmedByRevert`): what the trader saw dimmed is
 * exactly what leaves the transcript, both homes, and the request.
 */

import { resetStableSystemPrompt } from './systemPrefixCore';

export interface StagedTurnRevert {
    readonly sessionId: string;
    readonly entryId: string;
    readonly promptText: string;
    readonly stagedAt: number;
}

const stagedBySession = new Map<string, StagedTurnRevert>();
const listeners = new Set<() => void>();

const emit = (): void => {
    for (const fn of listeners) {
        try { fn(); } catch { /* subscriber failure is local */ }
    }
};

export function subscribeTurnRevert(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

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
    emit();
    return staged;
}

export function clearTurnRevert(sessionId: string): boolean {
    if (!stagedBySession.has(sessionId)) return false;
    stagedBySession.delete(sessionId);
    emit();
    return true;
}

export function commitTurnRevert(sessionId: string): StagedTurnRevert | null {
    const current = stagedBySession.get(sessionId) ?? null;
    if (!current) return null;
    stagedBySession.delete(sessionId);
    // Reset HERE, not at a call site: the composer and the turn runner both
    // commit, and only the first of them sees the staged row.
    resetStableSystemPrompt(sessionId);
    emit();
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

/** Pure helper: split a thread at the rewind target. The target prompt and
 *  everything after it are `rewound` (the prompt goes back to the composer, so
 *  it is replaced, not kept). A target the thread no longer holds rewinds
 *  NOTHING — a stale id must never truncate a transcript. */
export function splitAtRevert<T extends { id: string }>(
    entries: readonly T[],
    entryId: string,
): { kept: T[]; rewound: T[] } {
    const boundary = entries.findIndex(e => e.id === entryId);
    if (boundary < 0) return { kept: [...entries], rewound: [] };
    return { kept: entries.slice(0, boundary), rewound: entries.slice(boundary) };
}
