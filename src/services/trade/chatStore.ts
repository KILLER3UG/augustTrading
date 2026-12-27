/**
 * The live chats behind the Chart AI dock and the Chat page.
 *
 * They live outside React, so an answer keeps streaming when the trader leaves the page and is still
 * there when they come back. Only Stop, deleting the chat or switching profile aborts a run.
 *
 * Saving is per user. The store remembers whose chats it loaded and never writes them under another
 * user's key. Two windows of the same user stay in step through the `storage` event.
 */

import { createSession, loadSessions, saveSessions, storageKey } from './chatSessions';
import { MAX_SESSIONS, pinnedSessionIdsFor } from './chatSessionLimits';
import type { ChatSession, OpenTradeRow, StoredChatEntry } from './chatSessionTypes';
import type { ChatSnapshot, HarnessSignal, LiveEntry, LiveSession, SidebarMetaSnapshot, SidebarSessionMeta } from './chatStoreTypes';
import { getActiveUsername, LAST_ACTIVE_USER_KEY } from '../../utils/activeUser';
import { readConversationPins } from './conversationPins';
import { resetStableSystemPrompt } from './systemPrefixCore';
import { readActiveSessionCache, writeActiveSessionCache } from './activeConversationPointer';
import type { TradeProposal } from './proposedTrade';
import type { ReasoningEffort } from '../providers/reasoningControls';

export type { OpenTradeRow } from './chatSessionTypes';
export type * from './chatStoreTypes';

let sessions: LiveSession[] = [];
let activeId = '';
let loaded = false;

/** Load the memory snapshot again for a new chat or a switch, so it sees what the last chat wrote.
 *
 *  Within a chat the snapshot stays fixed, which keeps the provider's prompt cache warm. Imported lazily
 *  to stay out of the startup bundle. */
const reprimeSnapshotForNewSession = (): void => {
    void import('../learning/curatedMemory/promptSnapshot')
        .then(m => m.reprimeCuratedMemorySnapshotForSession(getActiveUsername() || 'default'))
        .catch(() => { /* a snapshot refresh never blocks a session switch */ });
};
/** Whose chats are in memory. Saving while this differs from the active user would leak them. */
let loadedFor = '';
let pendingSignals: HarnessSignal[] = [];
const controllers = new Map<string, AbortController>();
/** Chat page runs, by conversation id. Kept apart from `controllers`, which uses session ids. */
const conversationControllers = new Map<string, AbortController>();
/** Chats in read-only Plan Mode, by session id. */
const planModeBySid = new Map<string, boolean>();
const listeners = new Set<() => void>();
const sidebarMetaListeners = new Set<() => void>();
let saveTimer = 0;
let storageWatched = false;

let snapshot: ChatSnapshot = { sessions, activeId, running: {}, conversationRunning: {}, signals: [], planMode: {} };
let sidebarMetaSnapshot: SidebarMetaSnapshot = { sessions: [], signature: '' };

const rebuildSidebarMeta = (): boolean => {
    const nextSessions: SidebarSessionMeta[] = [];
    const parts: string[] = [];
    for (const s of sessions) {
        const hasActivePlan = s.entries.some(e => Boolean(e.proposal) || Boolean(e.sessionPlan));
        nextSessions.push({
            id: s.id,
            conversationId: s.conversationId,
            symbol: s.symbol,
            interval: s.interval,
            hasActivePlan,
        });
        parts.push(`${s.id}:${s.conversationId ?? ''}:${s.symbol ?? ''}:${s.interval ?? ''}:${hasActivePlan ? '1' : '0'}`);
    }
    const signature = parts.join('|');
    if (signature === sidebarMetaSnapshot.signature) return false;
    sidebarMetaSnapshot = { sessions: nextSessions, signature };
    return true;
};

/** Subscribe to what the sidebar shows. Does not fire while an answer streams. */
export const subscribeSidebarMeta = (listener: () => void): (() => void) => {
    sidebarMetaListeners.add(listener);
    return () => { sidebarMetaListeners.delete(listener); };
};

export const getSidebarMetaSnapshot = (): SidebarMetaSnapshot => {
    ensureLoaded();
    rebuildSidebarMeta();
    return sidebarMetaSnapshot;
};

const pinnedSessionIds = (stored: readonly ChatSession[]): string[] =>
    pinnedSessionIdsFor(stored, readConversationPins(loadedFor));

const rebuild = (): void => {
    const running: Record<string, true> = {};
    for (const id of controllers.keys()) running[id] = true;
    const conversationRunning: Record<string, true> = {};
    for (const id of conversationControllers.keys()) conversationRunning[id] = true;
    const planMode: Record<string, true> = {};
    for (const [id, enabled] of planModeBySid.entries()) {
        if (enabled) planMode[id] = true;
    }
    snapshot = { sessions, activeId, running, conversationRunning, signals: pendingSignals, planMode };
};

/** Keep at most MAX_SESSIONS chats, the same limit as on disk.
 *
 *  Drops the oldest idle, unpinned chat first. A running chat goes last, because its answer would have
 *  nowhere to land. */
const capSessions = (list: LiveSession[]): LiveSession[] => {
    if (list.length <= MAX_SESSIONS) return list;
    const overflow = list.length - MAX_SESSIONS;
    const pinned = new Set(pinnedSessionIds(list));
    const drop = new Set<number>();
    for (const running of [false, true]) {
        for (const isPinned of [false, true]) {
            for (let i = 0; i < list.length && drop.size < overflow; i += 1) {
                if (drop.has(i)) continue;
                if (controllers.has(list[i].id) !== running) continue;
                if (pinned.has(list[i].id) !== isPinned) continue;
                drop.add(i);
            }
        }
    }
    return list.filter((_, i) => !drop.has(i));
};

const emit = (): void => {
    flushEphemeralFor(undefined, false);
    rebuild();
    const sidebarChanged = rebuildSidebarMeta();
    for (const l of listeners) l();
    if (sidebarChanged) {
        for (const l of sidebarMetaListeners) l();
    }
    schedulePersist();
};

// Streaming text is painted at most once per frame and never saved. Publishing every token would redraw
// every subscriber and keep pushing the save back.
const streamFrames = new Map<string, { kind: 'raf' | 'timer'; handle: number }>();
const streamQueues = new Map<string, Array<(s: LiveSession) => LiveSession>>();

const flushEphemeralFor = (id: string | undefined, notifyListeners = true): void => {
    const ids = id === undefined ? [...streamQueues.keys()] : [id];
    let flushedAny = false;
    for (const key of ids) {
        const scheduled = streamFrames.get(key);
        if (scheduled !== undefined && typeof window !== 'undefined') {
            if (scheduled.kind === 'raf' && typeof window.cancelAnimationFrame === 'function') {
                window.cancelAnimationFrame(scheduled.handle);
            } else if (scheduled.kind === 'timer') {
                window.clearTimeout(scheduled.handle);
            }
        }
        streamFrames.delete(key);
        const queued = streamQueues.get(key) ?? [];
        streamQueues.delete(key);
        if (queued.length === 0) continue;
        let matched = false;
        sessions = sessions.map(s => {
            if (s.id !== key) return s;
            matched = true;
            return queued.reduce((acc, fn) => fn(acc), s);
        });
        if (!matched) console.warn(`chatStore: ephemeral mutate on unknown session "${key}" — nothing was written`);
        flushedAny = true;
    }
    if (flushedAny && notifyListeners) publish();
};

/** Apply waiting stream updates now. */
export const flushEphemeral = (id: string): void => { flushEphemeralFor(id); };

/** Queue a streaming update, painted at most once per frame. */
export const mutateEphemeral = (id: string, fn: (s: LiveSession) => LiveSession): void => {
    ensureLoaded();
    const queue = streamQueues.get(id) ?? [];
    queue.push(fn);
    streamQueues.set(id, queue);
    if (streamFrames.has(id)) return;
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        flushEphemeralFor(id);
        return;
    }
    // A hidden tab gets no animation frames, so use a timer there.
    if (typeof document !== 'undefined' && document.hidden) {
        streamFrames.set(id, { kind: 'timer', handle: window.setTimeout(() => flushEphemeralFor(id), 24) });
        return;
    }
    streamFrames.set(id, { kind: 'raf', handle: window.requestAnimationFrame(() => flushEphemeralFor(id)) });
};

/** Notify subscribers without saving. For run state, which is not part of a saved chat. */
const publish = (): void => {
    rebuild();
    const sidebarChanged = rebuildSidebarMeta();
    for (const l of listeners) l();
    if (sidebarChanged) {
        for (const l of sidebarMetaListeners) l();
    }
};

/** An entry as it is saved: no cards, no live state. Cut off mid-answer, it is marked interrupted. */
const storedEntry = ({
    streaming, proposal: _proposal, settlementCorrection: _correction, tradeAction: _action, riskChange: _riskChange,
    aiSettingChange: _aiSetting, strategyActivation: _strategy, sessionPlan: _sessionPlan, ruleProposal: _ruleProposal,
    statsCard: _stats, contextDiagnostic: _ctxDiag, doctorDiagnostic: _docDiag, compactReceipt: _compactReceipt,
    liveProgress: _liveProgress, ...rest
}: LiveEntry): StoredChatEntry => (streaming ? { ...rest, interrupted: true } : rest);

/** Every chat as it is saved. Open trades are live state and are left out. */
const storedSessions = (keep: (e: LiveEntry) => boolean = () => true): ChatSession[] => sessions.map(s => ({
    ...s,
    entries: s.entries.filter(keep).map(storedEntry),
    openTrades: undefined,
    loggedTradeIds: undefined,
}));

/** Save shortly after the last change. Rows still streaming are left out but do not hold up the rest. */
const schedulePersist = (): void => {
    if (saveTimer) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
        if (getActiveUsername() !== loadedFor) { rehydrate(); return; }
        const stored = storedSessions(e => !e.streaming);
        saveSessions(stored, pinnedSessionIds(stored));
        // Reopening the app returns to this chat.
        writeActiveSessionCache(activeId, loadedFor);
    }, 400);
};

/** Load the current user's chats and notify subscribers. */
const rehydrate = (): void => {
    loadedFor = getActiveUsername();
    const stored = loadSessions();
    sessions = stored.length > 0 ? stored : [createSession()];
    const wanted = readActiveSessionCache(loadedFor);
    // With no saved pointer, open the chat used last. The first row is not it: new chats are appended.
    const byRecency = (s: LiveSession): number => s.updatedAt || s.createdAt || 0;
    const newest = sessions.reduce<LiveSession | undefined>(
        (best, s) => (!best || byRecency(s) > byRecency(best) ? s : best),
        undefined,
    );
    activeId = sessions.some(s => s.id === wanted) ? wanted : (newest?.id ?? '');
    rebuild();
    for (const l of listeners) l();
};

/** Save what a running answer has so far, marked interrupted. Called when the page hides or closes, so
 *  a killed tab keeps the text the trader last saw. */
export const persistInterrupted = (): void => {
    try {
        if (!loaded || getActiveUsername() !== loadedFor) return;
        flushEphemeralFor(undefined, false);
        const stored = storedSessions();
        saveSessions(stored, pinnedSessionIds(stored));
        writeActiveSessionCache(activeId, loadedFor);
    } catch { /* an unload path must never throw */ }
};

let unloadHooked = false;
const hookUnload = (): void => {
    if (unloadHooked || typeof window === 'undefined') return;
    unloadHooked = true;
    window.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') persistInterrupted();
    });
    window.addEventListener('beforeunload', () => persistInterrupted());
};

const ensureLoaded = (): void => {
    if (loaded) return;
    loaded = true;
    rehydrate();
    hookUnload();
    if (!storageWatched && typeof window !== 'undefined') {
        storageWatched = true;
        window.addEventListener('storage', ev => {
            if (!loaded) return;
            // Another window switched user.
            if (ev.key === LAST_ACTIVE_USER_KEY) {
                if (getActiveUsername() !== loadedFor) rehydrate();
                return;
            }
            // Another window saved this user's chats. Reload, unless an answer is streaming here.
            if (ev.key === storageKey() && getActiveUsername() === loadedFor
                && !sessions.some(s => controllers.has(s.id))) {
                rehydrate();
            }
        });
    }
};

export const subscribe = (fn: () => void): (() => void) => {
    ensureLoaded();
    listeners.add(fn);
    return () => { listeners.delete(fn); };
};

export const getSnapshot = (): ChatSnapshot => {
    ensureLoaded();
    return snapshot;
};

export const getActiveId = (): string => { ensureLoaded(); return activeId; };

/** The chat the trader is on. Every surface must use this, or the coin picker and the chart can end up
 *  on different rows. */
export const getActiveSession = (): LiveSession | undefined => {
    const s = getSnapshot();
    return s.sessions.find(x => x.id === s.activeId) ?? s.sessions[0];
};

/** Set the coin of the active chat, and return the one it had. The chart, the dock and the composer all
 *  read this row, so nothing else may set it. */
export const setActiveSymbol = (symbol: string): string | null => {
    ensureLoaded();
    const session = getActiveSession();
    if (!session) return null;
    const previous = session.symbol ?? null;
    if (previous === symbol) return previous;
    mutate(session.id, s => ({ ...s, symbol }));
    return previous;
};

/** The active chat's thinking level. The dock and the Chat page share it. 'auto' if never set. */
export const getActiveEffort = (): ReasoningEffort => {
    ensureLoaded();
    return sessions.find(s => s.id === activeId)?.effort ?? 'auto';
};

/** Set the active chat's thinking level for both surfaces. */
export const setActiveEffort = (next: ReasoningEffort): void => {
    ensureLoaded();
    if (getActiveEffort() === next) return;
    mutate(activeId, s => ({ ...s, effort: next }));
};

/** Is memory off for this chat? Defaults to the active one. */
export const isSessionMemoryOff = (sid?: string): boolean => {
    ensureLoaded();
    const target = sid ?? activeId;
    return sessions.find(s => s.id === target)?.memoryOff === true;
};

/** The same, by conversation id. A conversation with no chat here has memory on. */
export const isConversationMemoryOff = (conversationId: string | null | undefined): boolean => {
    ensureLoaded();
    if (!conversationId) return isSessionMemoryOff();
    return sessions.some(s => s.conversationId === conversationId && s.memoryOff === true);
};

/** Memory can be switched only before the first message, so a chat is never half remembered.
 *  Pass `hasTranscript` for messages this store cannot see. */
export const isMemoryChoiceLocked = (sid?: string, hasTranscript = false): boolean => {
    ensureLoaded();
    const target = sid ?? activeId;
    const s = sessions.find(x => x.id === target);
    return hasTranscript || !!s && (s.entries.length > 0 || controllers.has(s.id));
};

/** Turn memory on or off for the active chat. Returns false once it has messages. */
export const setActiveMemoryOff = (off: boolean, hasTranscript = false): boolean => {
    ensureLoaded();
    if (isMemoryChoiceLocked(activeId, hasTranscript)) return false;
    if (isSessionMemoryOff() === off) return true;
    mutate(activeId, s => {
        const { memoryOff: _drop, ...rest } = s;
        return off ? { ...rest, memoryOff: true } : rest;
    });
    return true;
};

/** Set the active chat's model. A panel keeps its own seats. */
export const setActiveSoloModel = (value: string): void => {
    ensureLoaded();
    const sid = activeId;
    const s = sessions.find(x => x.id === sid);
    if (!s || s.kind === 'panel' || s.soloModel === value) return;
    mutate(sid, sess => ({ ...sess, soloModel: value }));
};

export const setActiveId = (id: string): void => {
    ensureLoaded();
    if (id === activeId) return;
    activeId = id;
    reprimeSnapshotForNewSession();
    emit();
};

/** Add a chat, open it unless `activate` is false, and return its id. */
export const addSession = (partial: Partial<LiveSession> = {}, activate = true): string => {
    ensureLoaded();
    // Keep the thinking level and model the trader is using. The coin is not carried over: the dock passes
    // it, and a bot chat must not adopt whatever was on screen.
    const from = sessions.find(s => s.id === activeId);
    const fresh: LiveSession = {
        ...createSession(),
        ...(from ? { effort: from.effort, soloModel: from.soloModel } : {}),
        ...partial,
        entries: partial.entries ?? [],
    };
    sessions = capSessions([...sessions, fresh]);
    if (activate) {
        activeId = fresh.id;
        reprimeSnapshotForNewSession();
    }
    emit();
    return fresh.id;
};

/** Delete a chat and abort its run. At least one chat always remains. Returns the active id. */
export const removeSession = (id: string): string => {
    ensureLoaded();
    controllers.get(id)?.abort();
    controllers.delete(id);
    planModeBySid.delete(id);
    resetStableSystemPrompt(id);
    // Its queued signals could never be delivered.
    pendingSignals = pendingSignals.filter(sig => sig.sid !== id);
    const next = sessions.filter(s => s.id !== id);
    if (next.length === 0) {
        const fresh: LiveSession = { ...createSession(), entries: [] };
        sessions = [fresh];
        activeId = fresh.id;
        reprimeSnapshotForNewSession();
        emit();
        return fresh.id;
    }
    sessions = next;
    if (id === activeId) {
        activeId = next[next.length - 1].id;
        reprimeSnapshotForNewSession();
    }
    emit();
    return activeId;
};

/** Update one chat and save. */
export const mutate = (id: string, fn: (s: LiveSession) => LiveSession): void => {
    ensureLoaded();
    // Apply queued stream text first, so writes stay in order.
    flushEphemeralFor(id);
    let matched = false;
    sessions = sessions.map(s => {
        if (s.id !== id) return s;
        matched = true;
        return fn(s);
    });
    // Say so, or the only symptom is an answer that never arrives.
    if (!matched) console.warn(`chatStore: mutate on unknown session "${id}" — nothing was written`);
    emit();
};

/** True when the conversation has nothing here that reusing it would disturb. */
export const isConversationEmptyInStore = (conversationId: string): boolean => {
    ensureLoaded();
    if (!conversationId) return true;
    if (isConversationRunning(conversationId)) return false;
    return !sessions.some(s =>
        s.conversationId === conversationId && (
            s.entries.length > 0
            || controllers.has(s.id)
            || (!!s.kind && s.kind !== 'solo')
            || !!s.botId
            || !!s.groupId
        ));
};

export interface BindConversationOpts {
    symbol?: string;
    interval?: string;
    effort?: ReasoningEffort;
    soloModel?: string;
}

/** Open the solo chat for a conversation, creating it if needed.
 *
 *  An existing chat is reused only when it is blank, idle, unbound and solo. Otherwise "New chat" could
 *  show another conversation's rows. */
export const bindConversation = (conversationId: string, opts?: BindConversationOpts): string => {
    ensureLoaded();
    const bound = sessions.find(s => s.conversationId === conversationId && (!s.kind || s.kind === 'solo') && !s.botId && !s.groupId);
    if (bound) {
        activeId = bound.id;
        reprimeSnapshotForNewSession();
        emit();
        return bound.id;
    }
    const blank = sessions.find(s =>
        !s.conversationId
        && s.entries.length === 0
        && (!s.kind || s.kind === 'solo')
        && !s.botId
        && !s.groupId
        && !controllers.has(s.id));
    if (blank) {
        sessions = sessions.map(s => (s.id === blank.id
            ? {
                ...s,
                conversationId,
                ...(opts?.symbol ? { symbol: opts.symbol } : {}),
                ...(opts?.interval ? { interval: opts.interval } : {}),
                ...(opts?.effort ? { effort: opts.effort } : {}),
                ...(opts?.soloModel ? { soloModel: opts.soloModel } : {}),
            }
            : s));
        activeId = blank.id;
        reprimeSnapshotForNewSession();
        emit();
        return blank.id;
    }
    // Carry the coin over, or the chart opens on its default while the conversation is about another.
    const from = getActiveSession();
    const symbol = opts?.symbol ?? from?.symbol;
    const interval = opts?.interval ?? from?.interval;
    return addSession({
        kind: 'solo',
        conversationId,
        ...(symbol ? { symbol } : {}),
        ...(interval ? { interval } : {}),
        ...(opts?.effort ? { effort: opts.effort } : {}),
        ...(opts?.soloModel ? { soloModel: opts.soloModel } : {}),
    });
};

/** Add a short system line, such as "trade logged". Defaults to the active chat. */
export const addChatSystemEntry = (text: string, sid?: string): string | null => {
    ensureLoaded();
    const target = sid ?? activeId;
    if (!target) return null;
    if (!sessions.some(s => s.id === target)) return null;
    const id = `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    mutate(target, s => ({
        ...s,
        entries: [...s.entries, { id, role: 'ai', text: '', tools: [text], notice: true }],
    }));
    return id;
};

/** Record a trade logged from this chat, so the model knows its own open and past calls. */
export const addOpenTrade = (row: OpenTradeRow, sid?: string): void => {
    ensureLoaded();
    const target = sid ?? activeId;
    if (!target) return;
    if (!sessions.some(s => s.id === target)) return;
    mutate(target, s => {
        const prevIds = s.loggedTradeIds ?? [];
        const nextIds = prevIds.includes(row.tradeId) ? prevIds : [...prevIds, row.tradeId];
        return {
            ...s,
            openTrades: { ...(s.openTrades ?? {}), [row.tradeId]: row },
            loggedTradeIds: nextIds,
        };
    });
};

/** The trade has closed. It stays in `loggedTradeIds`. */
export const removeOpenTrade = (tradeId: string, sid?: string): void => {
    ensureLoaded();
    const target = sid ?? activeId;
    if (!target) return;
    if (!sessions.some(s => s.id === target)) return;
    mutate(target, s => {
        if (!(s.openTrades && tradeId in s.openTrades)) return s;
        const next = { ...s.openTrades };
        delete next[tradeId];
        return { ...s, openTrades: next };
    });
};

/** The chat holding this row. Used to report a trade back to the chat that suggested it. */
export const findSessionByEntryId = (entryId: string): string | undefined => {
    ensureLoaded();
    return sessions.find(s => s.entries.some(e => e.id === entryId))?.id;
};

const traceHashBySid = new Map<string, string>();

/** The last turn's prompt hash, for telling whether the next one can use the provider's cache. */
export const getTraceHash = (sid: string): string | null => traceHashBySid.get(sid) ?? null;
export const setTraceHash = (sid: string, hash: string): void => { traceHashBySid.set(sid, hash); };

/** Change the newest plan card for this coin, when the trader drags one of its lines on the chart. */
export const updateLatestSymbolProposal = (
    sid: string,
    symbol: string,
    updater: (proposal: TradeProposal) => TradeProposal | null,
): boolean => {
    ensureLoaded();
    const target = sid || activeId;
    const sess = sessions.find(s => s.id === target);
    if (!sess) return false;
    const upper = symbol.trim().toUpperCase();
    let idx = -1;
    for (let i = sess.entries.length - 1; i >= 0; i -= 1) {
        const p = sess.entries[i].proposal;
        if (p && p.symbol.trim().toUpperCase() === upper) {
            idx = i;
            break;
        }
    }
    if (idx < 0) return false;
    const current = sess.entries[idx].proposal!;
    const nextProposal = updater(current);
    if (!nextProposal) return false;
    mutate(target, st => ({
        ...st,
        entries: st.entries.map((e, i) => (i === idx ? { ...e, proposal: nextProposal } : e)),
    }));
    return true;
};

/** The trader chose "Arm anyway" on a plan the review vetoed. */
export const overrideAdversary = (planId: string): boolean => {
    ensureLoaded();
    let hit = false;
    sessions = sessions.map(st => {
        if (!st.entries.some(e => e.proposal?.planId === planId)) return st;
        hit = true;
        return {
            ...st,
            entries: st.entries.map(e => (e.proposal?.planId === planId
                ? { ...e, proposal: { ...e.proposal!, adversary: { ...e.proposal!.adversary!, overridden: true } } }
                : e)),
        };
    });
    if (hit) emit();
    return hit;
};

export const queueHarnessSignal = (text: string, sid?: string, fullAnalysis = false): void => {
    pendingSignals = [...pendingSignals, { text, ...(sid ? { sid } : {}), ...(fullAnalysis ? { fullAnalysis } : {}) }].slice(-8);
    emit();
};

/** Take the queued signals: all, one chat's, or those with no chat ('unbound'). */
export const takeHarnessSignals = (only?: string | 'unbound'): HarnessSignal[] => {
    if (pendingSignals.length === 0) return [];
    const matches = (s: HarnessSignal): boolean => (
        only === undefined ? true : only === 'unbound' ? !s.sid : s.sid === only
    );
    const out = pendingSignals.filter(matches);
    if (out.length === 0) return [];
    pendingSignals = pendingSignals.filter(s => !matches(s));
    emit();
    return out;
};

export const beginRun = (sid: string, controller: AbortController): void => {
    controllers.set(sid, controller);
    emit();
};

export const getController = (sid: string): AbortController | undefined => controllers.get(sid);

/** End this run, unless a newer one has taken its place. Clearing the newer one would leave it with no
 *  Stop. */
export const endRunOwned = (sid: string, controller: AbortController): void => {
    if (controllers.get(sid) === controller) endRun(sid);
};

export const endRun = (sid: string): void => {
    controllers.delete(sid);
    emit();
};

/** Register a Chat page run under the conversation it was sent from. */
export const beginConversationRun = (conversationId: string, controller: AbortController): void => {
    if (!conversationId) return;
    conversationControllers.set(conversationId, controller);
    publish();
};

/** As `endRunOwned`, for a conversation. */
export const endConversationRunOwned = (conversationId: string, controller: AbortController): void => {
    if (conversationControllers.get(conversationId) === controller) endConversationRun(conversationId);
};

export const endConversationRun = (conversationId: string): void => {
    if (!conversationControllers.has(conversationId)) return;
    conversationControllers.delete(conversationId);
    publish();
};

/** Stop one conversation's run. */
export const abortConversationRun = (conversationId: string): void => {
    conversationControllers.get(conversationId)?.abort();
};

/** Stop them all, for a profile switch. */
export const abortAllConversationRuns = (): void => {
    if (conversationControllers.size === 0) return;
    for (const c of conversationControllers.values()) c.abort();
    conversationControllers.clear();
    publish();
};

export const isConversationRunning = (conversationId: string): boolean =>
    conversationControllers.has(conversationId);

export const anyConversationRunning = (): boolean => conversationControllers.size > 0;

/** Stop the active chat's run. */
export const abortActive = (): void => {
    const ctrl = controllers.get(activeId);
    if (ctrl) ctrl.abort();
};

/** Abort every run, drop the old user's chats and load the new user's. Call it after the active user has
 *  changed. */
export const resetForUserSwitch = (): void => {
    for (const c of controllers.values()) { try { c.abort(); } catch { /* older runtimes */ } }
    controllers.clear();
    for (const c of conversationControllers.values()) { try { c.abort(); } catch { /* older runtimes */ } }
    conversationControllers.clear();
    planModeBySid.clear();
    void import('./composerInboxStore').then(m => m.clearComposerInbox()).catch(() => {});
    if (saveTimer) window.clearTimeout(saveTimer);
    saveTimer = 0;
    sessions = [];
    activeId = '';
    loaded = false;
    loadedFor = '';
    pendingSignals = [];
    pendingSlashCommand = null;
    ensureLoaded();
};

let pendingSlashCommand: string | null = null;

/** Hold a slash command until the chat panel is on screen. */
export const queuePendingSlashCommand = (command: string): void => {
    const clean = command.trim();
    pendingSlashCommand = clean || null;
};

/** Take the held slash command, if any. */
export const consumePendingSlashCommand = (): string | null => {
    const next = pendingSlashCommand;
    pendingSlashCommand = null;
    return next;
};

export const getPlanMode = (sid?: string): boolean => {
    ensureLoaded();
    const target = sid ?? activeId;
    return target ? planModeBySid.get(target) === true : false;
};

export const setPlanMode = (enabled: boolean, sid?: string): boolean => {
    ensureLoaded();
    const target = sid ?? activeId;
    if (!target) return false;
    const prev = planModeBySid.get(target) === true;
    if (prev !== enabled) {
        if (enabled) planModeBySid.set(target, true);
        else planModeBySid.delete(target);
        publish();
    }
    return enabled;
};

export const togglePlanMode = (sid?: string): boolean =>
    setPlanMode(!getPlanMode(sid), sid);

/** For tests: clear everything. */
export const __resetForTests = (): void => {
    for (const c of controllers.values()) c.abort();
    controllers.clear();
    for (const c of conversationControllers.values()) c.abort();
    conversationControllers.clear();
    planModeBySid.clear();
    listeners.clear();
    if (saveTimer) window.clearTimeout(saveTimer);
    saveTimer = 0;
    sessions = [];
    activeId = '';
    loaded = false;
    loadedFor = '';
    pendingSignals = [];
    pendingSlashCommand = null;
    snapshot = { sessions, activeId, running: {}, conversationRunning: {}, signals: [], planMode: {} };
};
