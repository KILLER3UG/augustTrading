import { getPreferenceObject, setPreferenceObject } from '../../infrastructure/PreferencesService';
import type { PromptRevision, PromptRevisionState } from './types';

const HISTORY_MAX = 20;

/** Has the old name of this feature, so that saved proposals are still found. */
const keyFor = (username: string): string => `harness_optimization_v1_${username}`;

export const loadState = async (username: string): Promise<PromptRevisionState> => {
    const saved = await getPreferenceObject<PromptRevisionState>(keyFor(username)).catch(() => null);
    return saved && typeof saved.lastPassAt === 'string' ? saved : { lastPassAt: new Date(0).toISOString() };
};

export const saveState = (username: string, state: PromptRevisionState): Promise<void> =>
    setPreferenceObject(keyFor(username), state);

/** For the card in the Journal. Null when there is nothing to show. */
export const loadPromptRevisions = async (username: string): Promise<PromptRevisionState | null> => {
    const saved = await getPreferenceObject<PromptRevisionState>(keyFor(username)).catch(() => null);
    return saved?.proposal || saved?.parentPool?.length ? saved : null;
};

/** Moves the open proposal to the history. */
export const closeProposal = (state: PromptRevisionState, { id, kind, ledgerId }: PromptRevision, status: 'approved' | 'dismissed' | 'revert-recommended'): void => {
    const entry = { id, status, decidedAt: new Date().toISOString(), kind, ...(ledgerId ? { ledgerId } : {}) };
    state.history = [...(state.history ?? []), entry].slice(-HISTORY_MAX);
    state.proposal = undefined;
};
