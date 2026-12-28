/** Loads and saves the chats of the active user, and keeps two windows of the same user in step. */

import { getActiveUsername, LAST_ACTIVE_USER_KEY } from '../../../utils/activeUser';
import { readActiveSessionCache, writeActiveSessionCache } from '../activeConversationPointer';
import { pinnedSessionIdsFor } from '../chatSessionLimits';
import { createSession, loadSessions, saveSessions, storageKey } from '../chatSessions';
import type { ChatSession, StoredChatEntry } from '../chatSessionTypes';
import type { LiveEntry, LiveSession } from '../chatStoreTypes';
import { readConversationPins } from '../conversationPins';
import { findSession, publish, runs, state } from './state';
import { applyWaiting } from './streaming';

const SAVE_AFTER_MS = 400;
let saveTimer: number | undefined;
let isWatchingWindow = false;

export const pinnedSessionIds = (sessions: readonly ChatSession[]): string[] =>
    pinnedSessionIdsFor(sessions, readConversationPins(state.owner));

/** Without cards and live state. An answer that was still running is marked as interrupted. */
const storedEntry = ({
    streaming, proposal: _proposal, settlementCorrection: _correction, tradeAction: _action, riskChange: _riskChange,
    aiSettingChange: _aiSetting, strategyActivation: _strategy, sessionPlan: _sessionPlan, ruleProposal: _ruleProposal,
    statsCard: _stats, contextDiagnostic: _ctxDiag, doctorDiagnostic: _docDiag, compactReceipt: _compactReceipt,
    liveProgress: _liveProgress, ...rest
}: LiveEntry): StoredChatEntry => (streaming ? { ...rest, interrupted: true } : rest);

const save = (isWanted: (e: LiveEntry) => boolean = () => true): void => {
    const stored = state.sessions.map((s): ChatSession => {
        const { openTrades: _open, loggedTradeIds: _logged, ...session } = s;
        return { ...session, entries: s.entries.filter(isWanted).map(storedEntry) };
    });
    saveSessions(stored, pinnedSessionIds(stored));
    // Reopening the app returns to this chat.
    writeActiveSessionCache(state.activeId, state.owner);
};

const load = (): void => {
    state.owner = getActiveUsername();
    const stored = loadSessions();
    state.sessions = stored.length > 0 ? stored : [createSession()];
    // Where nothing says which chat was open, the one used last. New chats stand at the end, so the first is not it.
    const usedAt = (s: LiveSession): number => s.updatedAt || s.createdAt || 0;
    const newest = state.sessions.reduce((best, s) => (usedAt(s) > usedAt(best) ? s : best));
    const wanted = readActiveSessionCache(state.owner);
    state.activeId = findSession(wanted) ? wanted : newest.id;
    publish();
};

const isOwnerActive = (): boolean => getActiveUsername() === state.owner;

export const cancelSave = (): void => {
    if (saveTimer !== undefined) window.clearTimeout(saveTimer);
    saveTimer = undefined;
};

/** Shortly after the last change. Rows that are still streaming are left out and don't hold up the rest. */
export const saveSoon = (): void => {
    cancelSave();
    saveTimer = window.setTimeout(() => (isOwnerActive() ? save(e => !e.streaming) : load()), SAVE_AFTER_MS);
};

/** Also what a running answer has so far, so that a closed tab keeps the text the trader last saw. */
const saveOnLeave = (): void => {
    try {
        if (!state.isLoaded || !isOwnerActive()) return;
        applyWaiting();
        save();
    } catch { /* the page is closing, and nobody could see the error */ }
};

const onOtherWindow = ({ key }: StorageEvent): void => {
    if (!state.isLoaded) return;
    const hasUserChanged = key === LAST_ACTIVE_USER_KEY && !isOwnerActive();
    // Loading the chats that the other window saved would cut off an answer that is running here.
    const hasSaved = key === storageKey() && isOwnerActive() && !state.sessions.some(s => runs.has(s.id));
    if (hasUserChanged || hasSaved) load();
};

const watchWindow = (): void => {
    if (isWatchingWindow || typeof window === 'undefined') return;
    isWatchingWindow = true;
    window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveOnLeave(); });
    window.addEventListener('beforeunload', saveOnLeave);
    window.addEventListener('storage', onOtherWindow);
};

/** The chats load with their first use. */
export const ensureLoaded = (): void => {
    if (state.isLoaded) return;
    state.isLoaded = true;
    load();
    watchWindow();
};
