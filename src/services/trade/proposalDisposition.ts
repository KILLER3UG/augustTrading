/**
 * What the trader did with a plan card, logged or dismissed, so that a second click doesn't log it twice. Chat and dock
 * share it by the id of the row, which is the same in both.
 */

export type ProposalState = 'logged' | 'dismissed';

/** Bounded: a long-lived session must not accumulate dispositions forever. */
const MAX_DISPOSITIONS = 500;

const disposition = new Map<string, ProposalState>();

export const proposalStateOf = (rowId: string): ProposalState | undefined => disposition.get(rowId);

export const rememberProposalState = (rowId: string, state: ProposalState): void => {
    if (disposition.size >= MAX_DISPOSITIONS) {
        const oldest = disposition.keys().next();
        if (!oldest.done) disposition.delete(oldest.value);
    }
    disposition.set(rowId, state);
};

/** For Undo: the card is open again. */
export const forgetProposalState = (rowId: string): void => { disposition.delete(rowId); };

/** Test hook: forget every recorded proposal disposition. */
export const __clearProposalStateForTests = (): void => { disposition.clear(); };

/**
 * Where the plan card goes: below the finished answer. While the answer is running, the model may still write after
 * presenting the plan, so only a short `pending` line shows.
 */
export type ProposalSlot = 'none' | 'pending' | 'card' | 'logged';

export const proposalSlotOf = (
    entry: { proposal?: unknown; streaming?: boolean },
    state: ProposalState | undefined,
    undoOpen: boolean,
): ProposalSlot => {
    if (!entry.proposal) return 'none';
    if (entry.streaming) return 'pending';
    if (!state || (state === 'logged' && undoOpen)) return 'card';
    return state === 'logged' ? 'logged' : 'none';
};
