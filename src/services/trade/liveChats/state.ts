/** The chats in memory, and what is told to the screens when they change. Only the files next to this one change it. */

import { createEmitter } from '../../../utils/emitter';
import type { ChatSnapshot, HarnessSignal, LiveSession, SidebarMetaSnapshot } from '../chatStoreTypes';

export const state = {
    sessions: [] as LiveSession[],
    activeId: '',
    isLoaded: false,
    /** Whose chats these are. Saving while another user is active would leak them. */
    owner: '',
    /** Market events waiting to be given to the model. */
    signals: [] as HarnessSignal[],
};

/** Running answers, by session id. */
export const runs = new Map<string, AbortController>();
/** Running answers of the Chat page, by conversation id. */
export const conversationRuns = new Map<string, AbortController>();
/** Chats in Plan Mode, where August only reads. By session id. */
export const planModeIds = new Set<string>();

export const findSession = (id: string): LiveSession | undefined => state.sessions.find(s => s.id === id);

/** False, with a warning, when there is no such chat. Otherwise the only symptom is an answer that never arrives. */
export const replaceSession = (id: string, change: (s: LiveSession) => LiveSession): boolean => {
    const isKnown = findSession(id) !== undefined;
    if (isKnown) state.sessions = state.sessions.map(s => (s.id === id ? change(s) : s));
    else console.warn(`chatStore: change to unknown session "${id}" — nothing was written`);
    return isKnown;
};

const allTrue = (ids: Iterable<string>): Record<string, true> => Object.fromEntries([...ids].map(id => [id, true]));

const takeSnapshot = (): ChatSnapshot => ({
    sessions: state.sessions,
    activeId: state.activeId,
    running: allTrue(runs.keys()),
    conversationRunning: allTrue(conversationRuns.keys()),
    signals: state.signals,
    planMode: allTrue(planModeIds),
});

let snapshot = takeSnapshot();
let sidebar: SidebarMetaSnapshot = { sessions: [], signature: '' };

const changes = createEmitter({ isolateErrors: false, snapshot: false });
const sidebarChanges = createEmitter({ isolateErrors: false, snapshot: false });
export const onChange = changes.subscribe;
export const onSidebarChange = sidebarChanges.subscribe;

/** The same object until something changes, because React compares it. */
export const currentSnapshot = (): ChatSnapshot => snapshot;

/** Only what the sidebar shows. A new object only when that changes, so not while an answer streams. */
export const currentSidebar = (): SidebarMetaSnapshot => {
    const sessions = state.sessions.map(({ id, conversationId, symbol, interval, entries }) => ({
        id, conversationId, symbol, interval, hasActivePlan: entries.some(e => Boolean(e.proposal) || Boolean(e.sessionPlan)),
    }));
    const signature = sessions
        .map(s => [s.id, s.conversationId ?? '', s.symbol ?? '', s.interval ?? '', s.hasActivePlan ? '1' : '0'].join(':'))
        .join('|');
    if (signature !== sidebar.signature) sidebar = { sessions, signature };
    return sidebar;
};

/** Tells the screens. Saves nothing: a run or Plan Mode is no part of a saved chat. */
export const publish = (): void => {
    snapshot = takeSnapshot();
    const before = sidebar;
    const isSidebarNew = currentSidebar() !== before;
    changes.emit();
    if (isSidebarNew) sidebarChanges.emit();
};
