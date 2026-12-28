/** The settings of the chat the trader is on. The dock and the Chat page share them. */

import type { ReasoningEffort } from '../../providers/reasoningControls';
import type { LiveSession } from '../chatStoreTypes';
import { mutate, sessionOrActive } from './changes';
import { ensureLoaded } from './saving';
import { planModeIds, publish, runs, state } from './state';

export const getActiveId = (): string => {
    ensureLoaded();
    return state.activeId;
};

/** Every screen must use this one, or the coin picker and the chart can end up on different chats. */
export const getActiveSession = (): LiveSession | undefined => sessionOrActive() ?? state.sessions[0];

/** Returns the coin it had before. The chart, the dock and the message box read it here, so nothing else may set it. */
export const setActiveSymbol = (symbol: string): string | null => {
    const session = getActiveSession();
    if (session && session.symbol !== symbol) mutate(session.id, s => ({ ...s, symbol }));
    return session?.symbol ?? null;
};

/** How hard the model thinks. */
export const getActiveEffort = (): ReasoningEffort => sessionOrActive()?.effort ?? 'auto';

export const setActiveEffort = (effort: ReasoningEffort): void => {
    if (getActiveEffort() !== effort) mutate(state.activeId, s => ({ ...s, effort }));
};

/** A panel keeps the models of its seats. */
export const setActiveSoloModel = (soloModel: string): void => {
    const session = sessionOrActive();
    if (!session || session.kind === 'panel' || session.soloModel === soloModel) return;
    mutate(session.id, s => ({ ...s, soloModel }));
};

export const isSessionMemoryOff = (id?: string): boolean => sessionOrActive(id)?.memoryOff === true;

/** A conversation without a chat here has memory on. */
export const isConversationMemoryOff = (conversationId: string | null | undefined): boolean => {
    if (!conversationId) return isSessionMemoryOff();
    ensureLoaded();
    return state.sessions.some(s => s.conversationId === conversationId && s.memoryOff === true);
};

/**
 * Memory can be switched only before the first message, so that a chat is never half remembered. `hasTranscript` is for
 * messages that this store doesn't know.
 */
export const isMemoryChoiceLocked = (id?: string, hasTranscript = false): boolean => {
    const session = sessionOrActive(id);
    return hasTranscript || (session !== undefined && (session.entries.length > 0 || runs.has(session.id)));
};

/** False when it is too late. */
export const setActiveMemoryOff = (isOff: boolean, hasTranscript = false): boolean => {
    if (isMemoryChoiceLocked(undefined, hasTranscript)) return false;
    if (isSessionMemoryOff() !== isOff) {
        mutate(state.activeId, ({ memoryOff: _before, ...session }) => (isOff ? { ...session, memoryOff: true } : session));
    }
    return true;
};

export const getPlanMode = (id?: string): boolean => {
    ensureLoaded();
    return planModeIds.has(id ?? state.activeId);
};

/** Not saved. Also for a conversation that has no chat here. */
export const setPlanMode = (isOn: boolean, id?: string): void => {
    if (getPlanMode(id) === isOn) return;
    const target = id ?? state.activeId;
    if (isOn) planModeIds.add(target);
    else planModeIds.delete(target);
    publish();
};
