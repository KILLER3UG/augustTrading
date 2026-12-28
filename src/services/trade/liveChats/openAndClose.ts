/** Opening, adding and deleting chats, and the switch to another user. */

import { getActiveUsername } from '../../../utils/activeUser';
import type { ReasoningEffort } from '../../providers/reasoningControls';
import { MAX_SESSIONS } from '../chatSessionLimits';
import { createSession } from '../chatSessions';
import type { LiveSession } from '../chatStoreTypes';
import { resetStableSystemPrompt } from '../systemPrefixCore';
import { getActiveSession } from './activeChat';
import { commit } from './changes';
import { cancelSave, ensureLoaded, pinnedSessionIds } from './saving';
import { clearSignals } from './signals';
import { conversationRuns, findSession, planModeIds, runs, state } from './state';

/** A new chat must see what the last one wrote to memory. Within a chat the memory stays as it was, because the
 *  provider reuses a prompt that starts the same. Loaded late to stay out of the startup file. */
const refreshMemoryForPrompt = (): void => {
    void import('../../learning/curatedMemory/promptSnapshot')
        .then(m => m.reprimeCuratedMemorySnapshotForSession(getActiveUsername() || 'default'))
        .catch(() => { /* the chat opens anyway */ });
};

const open = (id: string): void => {
    state.activeId = id;
    refreshMemoryForPrompt();
};

/** Drops the oldest chats over the limit. Those with a pin go after the others, and running ones last, because their
 *  answer would have nowhere to go. */
const withinLimit = (sessions: LiveSession[]): LiveSession[] => {
    const pinned = new Set(pinnedSessionIds(sessions));
    const worth = ({ id }: LiveSession): number => (runs.has(id) ? 2 : 0) + (pinned.has(id) ? 1 : 0);
    const dropped = new Set([...sessions]
        .sort((a, b) => worth(a) - worth(b))
        .slice(0, Math.max(0, sessions.length - MAX_SESSIONS)));
    return sessions.filter(s => !dropped.has(s));
};

export const setActiveId = (id: string): void => {
    ensureLoaded();
    if (id === state.activeId) return;
    open(id);
    commit();
};

/** Returns the id. */
export const addSession = (partial: Partial<LiveSession> = {}, isOpened = true): string => {
    ensureLoaded();
    // Thinking level and model carry over. The coin doesn't: the dock passes it, and a bot's chat must not take over
    // whatever was on screen.
    const from = findSession(state.activeId);
    const session: LiveSession = {
        ...createSession(), ...(from ? { effort: from.effort, soloModel: from.soloModel } : {}), ...partial, entries: partial.entries ?? [],
    };
    state.sessions = withinLimit([...state.sessions, session]);
    if (isOpened) open(session.id);
    commit();
    return session.id;
};

/** Stops its answer too. One chat always remains. Returns the id of the active one. */
export const removeSession = (id: string): string => {
    ensureLoaded();
    runs.get(id)?.abort();
    runs.delete(id);
    planModeIds.delete(id);
    resetStableSystemPrompt(id);
    clearSignals(id);
    const left = state.sessions.filter(s => s.id !== id);
    state.sessions = left.length > 0 ? left : [createSession()];
    if (left.length === 0 || id === state.activeId) open(state.sessions[state.sessions.length - 1].id);
    commit();
    return state.activeId;
};

/** A chat with one model, and not with a bot or a group. */
const isPlain = (s: LiveSession): boolean => (!s.kind || s.kind === 'solo') && !s.botId && !s.groupId;

/** Whether a conversation can be used again without disturbing anything. */
export const isConversationEmptyInStore = (conversationId: string): boolean => {
    ensureLoaded();
    return !conversationRuns.has(conversationId) && !state.sessions.some(s =>
        conversationId !== '' && s.conversationId === conversationId && (s.entries.length > 0 || runs.has(s.id) || !isPlain(s)));
};

export interface BindConversationOpts {
    symbol?: string;
    interval?: string;
    effort?: ReasoningEffort;
    soloModel?: string;
}

/**
 * Opens the chat of a conversation. A chat of no conversation is used for it only when it is empty and plain.
 * Otherwise "New chat" could show the messages of another one.
 */
export const bindConversation = (conversationId: string, options: BindConversationOpts = {}): string => {
    ensureLoaded();
    const given = Object.fromEntries(Object.entries({
        symbol: options.symbol, interval: options.interval, effort: options.effort, soloModel: options.soloModel,
    }).filter(([, value]) => value)) as BindConversationOpts;
    const bound = state.sessions.find(s => s.conversationId === conversationId && isPlain(s));
    const blank = bound ? undefined
        : state.sessions.find(s => !s.conversationId && s.entries.length === 0 && isPlain(s) && !runs.has(s.id));
    if (blank) state.sessions = state.sessions.map(s => (s === blank ? { ...s, conversationId, ...given } : s));
    const existing = bound ?? blank;
    if (existing) {
        open(existing.id);
        commit();
        return existing.id;
    }
    // Without the coin the chart would open on its default, while the conversation is about another.
    const { symbol, interval } = getActiveSession() ?? {};
    return addSession({ kind: 'solo', conversationId, ...(symbol ? { symbol } : {}), ...(interval ? { interval } : {}), ...given });
};

const stopAndForgetAll = (): void => {
    for (const run of [...runs.values(), ...conversationRuns.values()]) run.abort();
    runs.clear();
    conversationRuns.clear();
    planModeIds.clear();
    cancelSave();
    clearSignals();
    Object.assign(state, { sessions: [], activeId: '', isLoaded: false, owner: '' });
};

/** Call it after the active user has changed. Stops every answer and loads the chats of the new user. */
export const resetForUserSwitch = (): void => {
    stopAndForgetAll();
    void import('../composerInboxStore').then(m => m.clearComposerInbox()).catch(() => { /* it is empty at the next start */ });
    ensureLoaded();
};

export const __resetForTests = stopAndForgetAll;
