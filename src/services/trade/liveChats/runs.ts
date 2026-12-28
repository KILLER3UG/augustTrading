/** Answers that are running, so that Stop reaches them from every page. */

import { commit } from './changes';
import { conversationRuns, publish, runs, state } from './state';

export const beginRun = (id: string, controller: AbortController): void => {
    runs.set(id, controller);
    commit();
};

export const getController = (id: string): AbortController | undefined => runs.get(id);

/** Not when a newer run has taken its place: that one would be left without a Stop. */
export const endRunOwned = (id: string, controller: AbortController): void => {
    if (runs.get(id) !== controller) return;
    runs.delete(id);
    commit();
};

export const abortActive = (): void => runs.get(state.activeId)?.abort();

/** For the Chat page, under the conversation that the question was sent from. */
export const beginConversationRun = (conversationId: string, controller: AbortController): void => {
    if (!conversationId) return;
    conversationRuns.set(conversationId, controller);
    publish();
};

export const endConversationRunOwned = (conversationId: string, controller: AbortController): void => {
    if (conversationRuns.get(conversationId) !== controller) return;
    conversationRuns.delete(conversationId);
    publish();
};

export const abortConversationRun = (conversationId: string): void => conversationRuns.get(conversationId)?.abort();

export const isConversationRunning = (conversationId: string): boolean => conversationRuns.has(conversationId);

const promptHashes = new Map<string, string>();

/** The start of the last prompt, as a hash. It tells whether the provider can reuse it for the next one. */
export const getTraceHash = (id: string): string | null => promptHashes.get(id) ?? null;
export const setTraceHash = (id: string, hash: string): void => { promptHashes.set(id, hash); };
