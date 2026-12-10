/**
 * chatStore — the Chart AI dock's session state, hoisted OUT of React so an
 * in-flight answer survives a surface switch. The trade surface is mounted
 * only while its tab is active, so a plain useState panel would unmount (and
 * its unmount-cleanup abort) the moment the user glanced at the Journal — the
 * stream died mid-sentence. Living in a module singleton instead: the run
 * keeps streaming into the store while the panel is gone, and remounting
 * re-subscribes to the SAME live entries (streaming text resumes on screen).
 *
 * Also owns the per-session AbortControllers (so switching tabs never aborts
 * another session's run — only an explicit Stop or deleting a session does),
 * the debounced persistence into chatSessions (streaming flags stripped, so a
 * half-finished answer is never written to storage), and the HARNESS SIGNAL
 * QUEUE: level-watch price events land here, not in a component ref, so a hit
 * that arrives while a run is busy — or while the dock is unmounted — is
 * never dropped; the panel flushes the queue when the session goes idle.
 *
 * Persistence is user-scoped and honest about it: the store remembers WHICH
 * user it loaded for and refuses to write the previous user's chats into the
 * newly active user's key — a detected switch rehydrates from the new key
 * instead. A `storage` listener keeps two windows of the same user from
 * silently clobbering each other (refresh when idle; a live stream wins).
 */

import {
    ChatSession, StoredChatEntry, createSession, loadSessions, saveSessions, storageKey,
    MAX_SESSIONS, pinnedSessionIdsFor,
} from './chatSessions';
import { getActiveUsername, LAST_ACTIVE_USER_KEY } from '../../utils/activeUser';
import { readConversationPins } from './conversationPins';
import { readActiveSessionCache, writeActiveSessionCache } from './activeConversationPointer';
import type { TradeProposal } from './proposedTrade';
import type { ReasoningEffort } from '../providers/reasoningControls';

/** A trade currently open in this session (logged but not yet resolved by
 *  the outcome autopilot). The model context loader in useAnalysisPipeline
 *  can consult this so the chat session sees which of its recommendations are
 *  still in flight. Runtime-only — never persisted (reset on rehydrate). */
export interface OpenTradeRow {
    tradeId: string;
    symbol: string;
    direction: string;
    entry: string;
    stopLoss: string;
    takeProfits: string[];
    openedAt: string;
}

/** Stored entry + the non-persisted streaming flag for the in-flight answer. */
/** One settled turn's measured facts — the Execution Trace Inspector's row.
 *  Every number here is MEASURED (the provider's usage frame, the frozen
 *  prompt's own hash, the executor's refusals) — never inferred. */
export interface TurnTrace {
    prefixHash: string;
    /** true = the previous turn in THIS process used the identical prefix
     *  (provider KV cache warm); false = PREFIX CHANGED; null = first turn. */
    cacheWarm: boolean | null;
    tier0Revision: string | null;
    totalMs: number;
    tokensIn: number;
    tokensOut: number;
    gateRefusals: number;
    /** Stage-1 microcompaction savings for this turn (chars stubbed). */
    microCompactChars?: number;
    /** Condition-scoped rules active on this turn. */
    activeScopedRuleIds?: string[];
    /** True when this turn ran under read-only Plan Mode. */
    planMode?: boolean;
}

export type LiveEntry = StoredChatEntry & {
    streaming?: boolean;
    /** The Execution Trace row (chatTurnRunner records it at settle). */
    trace?: TurnTrace;
    /** A trade the model PRESENTED via the present_trade tool — the dock
     *  renders it as a card with Log-this-trade / Cancel. Not persisted. */
    proposal?: TradeProposal;
    /** A PROPOSED settlement fix (correct_trade_outcome) — the dock renders
     *  it as a confirm card. Runtime-only like `proposal`: the proposal lives
     *  in services/trade/settlementCorrection's store, the journal row is
     *  written only when the trader confirms, and never by this entry. */
    settlementCorrection?: import('./settlementCorrection').SettlementCorrectionProposal;
    /** A PROPOSED action on an ARMED plan (update_trade / close_trade) —
     *  rendered as a confirm card. Runtime-only; the watch/journal are
     *  written only on the trader's confirm. */
    tradeAction?: import('./tradeActionProposal').TradeActionProposal;
    /** A PROPOSED change to one risk limit / the guard preset
     *  (propose_risk_change) — rendered as a decision card. Runtime-only;
     *  the setting is written only on the trader's confirm, through the
     *  settings path the trader owns. */
    riskChange?: import('./riskChangeProposal').RiskChangeProposal;
    /** A PROPOSED toggle of an AI-behavior setting (Hybrid Intelligence /
     *  Desk Tools) — rendered as a decision card. Runtime-only; the setting
     *  is written only on the trader's confirm, through the settings path
     *  the trader owns. */
    aiSettingChange?: import('./aiSettingProposal').AiSettingProposal;
    /** A PROPOSED strategy activation/retirement (propose_strategy_activation)
     *  — rendered as a decision card. Runtime-only; the plan status is written
     *  only on the trader's confirm, through the store writer the trader owns. */
    strategyActivation?: import('./strategyActivation').StrategyActivationProposal;
    /** A PROPOSED session plan (propose_session_plan) — rendered as a decision
     *  card. Runtime-only; the plan is activated only by the trader's confirm. */
    sessionPlan?: import('./sessionPlan').SessionPlanProposal;
    /** A PROPOSED trading rule (propose_rule_change) — rendered as a gated
     *  decision card. Runtime-only; the rule and its TTL start only on confirm. */
    ruleProposal?: import('../learning/candidateRuleLoop').RuleProposal;
    /** A stats-tool receipt rendered as a CARD (P-5): get_setup_history_stats,
     *  playbook_attribution or get_trade_log. Runtime-only — the card holds
     *  the receipt's own fields; the one-tap way to the numbers stays the
     *  Journal's stats tab. */
    statsCard?: import('./statsCard').StatsCardSnapshot;
    /** Ephemeral diagnostic snapshots for `/context`, `/doctor`, and `/compact` (zero-LLM local commands). */
    contextDiagnostic?: import('./diagnosticsCore').ContextDiagnosticSnapshot;
    doctorDiagnostic?: import('./diagnosticsCore').DoctorDiagnosticSnapshot;
    compactReceipt?: import('./compactCore').CompactReceiptSnapshot;
    /** The live-only "still working" line for a slow call; not persisted. */
    liveProgress?: string;
};
export type LiveSession = Omit<ChatSession, 'entries'> & {
    entries: LiveEntry[];
    /** Trades logged from this session whose outcome has not yet resolved.
     *  Cleared when the autopilot (or manual flow) closes the trade. */
    openTrades?: Record<string, OpenTradeRow>;
    /** Chronological list of trade ids ever logged from this session — the
     *  model context loader's channel for "do you remember your last
     *  recommendation?" even after the trade has resolved. */
    loggedTradeIds?: string[];
};

/** The immutable snapshot React reads via useSyncExternalStore. `running` is
 *  the set of session ids with a live stream, so the composer knows what's
 *  busy without a second subscription. `conversationRunning` is the same idea
 *  for the CHAT SURFACE's runs, keyed by conversation id. `signals` is the
 *  pending harness signal queue (see takeHarnessSignals). */
export interface ChatSnapshot {
    sessions: LiveSession[];
    activeId: string;
    running: Record<string, true>;
    /** Live Chat-surface runs, keyed by CONVERSATION id. */
    conversationRunning: Record<string, true>;
    signals: HarnessSignal[];
    /** Session-scoped read-only Plan Mode flags, keyed by session id (shared across Desk & Chat). */
    planMode: Record<string, true>;
}

/** One queued `[HARNESS SIGNAL …]` and the session that should receive it. */
export interface HarnessSignal {
    text: string;
    /** The session that owns the plan or armed the watch. Absent for a signal
     *  with no owner (a level hit from a conversation, not the dock). */
    sid?: string;
}

let sessions: LiveSession[] = [];
let activeId = '';
let loaded = false;

/**
 * Session-boundary re-prime of the frozen curated-memory snapshot. The prefix
 * stays frozen WITHIN a session (KV-cache stability), but every New Chat,
 * New Session, session switch or conversation bind is a NEW prefix: memory
 * writes from the session being left must be read back from disk here, without
 * waiting for an Electron restart. Lazy import keeps the store's boot chunk
 * from pulling the curated-memory service in; a failure never blocks a switch.
 */
const reprimeSnapshotForNewSession = (): void => {
    void import('../learning/curatedMemory')
        .then(m => m.reprimeCuratedMemorySnapshotForSession(getActiveUsername() || 'default'))
        .catch(() => { /* a snapshot refresh never blocks a session switch */ });
};
/** The user the in-memory sessions were loaded for — the persist guard's
 *  anchor. Writing while this differs from getActiveUsername() would leak
 *  one user's chats into another's storage key. */
let loadedFor = '';
let pendingSignals: HarnessSignal[] = [];
const controllers = new Map<string, AbortController>();
/**
 * The CHAT SURFACE's live runs, keyed by CONVERSATION id.
 *
 * The map above is keyed by SESSION id (a dock chat session). A Chat-surface
 * run belongs to a CONVERSATION — the trader's thread — and the two id spaces
 * are different, so they get their own map rather than sharing one: a shared
 * map would let a session id and a conversation id collide, and one run's Stop
 * would abort the other.
 *
 * WHY THE STORE AT ALL: the hook that owns these runs is App-level and never
 * unmounts, but the BADGE that says "this conversation is still running" is
 * rendered by a component the App does not thread props into — a module
 * singleton is the only channel that reaches it. That is the same reason the
 * dock's run state lives here (see the file header).
 */
const conversationControllers = new Map<string, AbortController>();
/** Session-scoped read-only Plan Mode state (shared across Desk & Chat). */
const planModeBySid = new Map<string, boolean>();
export interface SidebarSessionMeta {
    id: string;
    conversationId?: string;
    symbol?: string;
    interval?: string;
    hasActivePlan: boolean;
}

export interface SidebarMetaSnapshot {
    sessions: SidebarSessionMeta[];
    signature: string;
}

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

/** Subscribe ONLY to sidebar-relevant session metadata (ids, linked conversation,
 *  symbol/interval badges, active-plan presence). Never fires on streaming text
 *  or reasoning deltas, keeping the left sidebar completely idle during turns. */
export const subscribeSidebarMeta = (listener: () => void): (() => void) => {
    sidebarMetaListeners.add(listener);
    return () => { sidebarMetaListeners.delete(listener); };
};

export const getSidebarMetaSnapshot = (): SidebarMetaSnapshot => {
    ensureLoaded();
    rebuildSidebarMeta();
    return sidebarMetaSnapshot;
};

/** Last-open session id, per user, read and written ONLY through
 *  `activeConversationPointer`: it is a restore cache of the durable
 *  `profile.lastActiveConversationId`, not a second active pointer. */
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

// ── Session cap (mirrors trimForStorage) ───────────────────────────────────
// chatSessions persists the last MAX_SESSIONS chats (trimForStorage), so the
// LIVE store applies the SAME bound — memory and disk must not diverge, or the
// transcript shows rows a reload cannot restore. There is deliberately NO entry
// cap here any more: per-chat entry count and the reasoning-text cut were
// removed under the owner's 2026-10-27 "store everything" ruling, so the only
// bound left on this path is the blob's byte budget in chatSessions.

/** Keep at most MAX_SESSIONS sessions. A session with a LIVE RUN is never
 *  chosen while idle candidates exist: dropping it would orphan a stream still
 *  writing into the store (its mutate would land on a session no longer in the
 *  list). Inside each liveness group an UNPINNED row goes first: the disk trim
 *  (`chatSessions.trimForStorage`) keeps pinned conversations, so evicting one
 *  here would drop from the live rail a chat that survives on disk. Only when
 *  every remaining candidate is pinned does the cap win, exactly like the disk
 *  trim. */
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

// ── Per-token streaming coalescing ─────────────────────────────────────────
// A live SSE delta is an EPHEMERAL publish: it paints the growing answer but
// is never persisted (streaming rows are filtered out of the save anyway).
// Coalescing to one flush per animation frame stops 50-100 store emits a
// second from re-rendering every dock subscriber, and keeping the debounce off
// this path means a long stream can no longer starve persistence.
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

/** Flush an in-flight token burst immediately (tool boundary, settle, Stop). */
export const flushEphemeral = (id: string): void => { flushEphemeralFor(id); };

/** Queue an ephemeral row update and publish at most once per frame. */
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
    // Hidden tabs pause requestAnimationFrame; fall back to a 24ms timer so
    // background Desk turns continue streaming and mirroring cleanly.
    if (typeof document !== 'undefined' && document.hidden) {
        streamFrames.set(id, { kind: 'timer', handle: window.setTimeout(() => flushEphemeralFor(id), 24) });
        return;
    }
    streamFrames.set(id, { kind: 'raf', handle: window.requestAnimationFrame(() => flushEphemeralFor(id)) });
};

/** Notify subscribers WITHOUT scheduling a persist. The run registries hold
 *  nothing persistable — a live run is not a fact about the transcript — so
 *  they must not drag the debounced save along on every state change. */
const publish = (): void => {
    rebuild();
    const sidebarChanged = rebuildSidebarMeta();
    for (const l of listeners) l();
    if (sidebarChanged) {
        for (const l of sidebarMetaListeners) l();
    }
};

/** Persist the settled transcript. An entry that is still streaming is
 *  EXCLUDED from the write (a half-finished answer must never land) but does
 *  NOT block the rest — previously one stuck `streaming:true` bubble (a seat
 *  that threw after partial text, or an aborted full-analysis) silently
 *  re-armed this timer forever and froze EVERY session's persistence until
 *  reload. */
const schedulePersist = (): void => {
    if (saveTimer) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
        if (getActiveUsername() !== loadedFor) { rehydrate(); return; }
        const stored: ChatSession[] = sessions.map(s => ({
            ...s,
            entries: s.entries
                .filter(e => !e.streaming)
                .map(({ streaming: _streaming, proposal: _proposal, settlementCorrection: _correction, tradeAction: _action, riskChange: _riskChange, aiSettingChange: _aiSetting, strategyActivation: _strategy, sessionPlan: _sessionPlan, ruleProposal: _ruleProposal, statsCard: _stats, contextDiagnostic: _ctxDiag, doctorDiagnostic: _docDiag, compactReceipt: _compactReceipt, liveProgress: _liveProgress, ...rest }) => rest),
            // openTrades / loggedTradeIds are runtime-only — persisted sessions
            // never carry them (a reload means "we have no live trade state"),
            // so strip them defensively here even though chatSessions.ts also
            // doesn't write them out.
            openTrades: undefined,
            loggedTradeIds: undefined,
        }));
        saveSessions(stored, pinnedSessionIds(stored));
        // The last-open session rides the same debounce — reopening the app
        // (or the Analyze surface) lands back in this session, with its chart
        // setup, model and effort restored from the session row itself.
        writeActiveSessionCache(activeId, loadedFor);
    }, 400);
};

/** Load the CURRENT user's sessions into memory and notify subscribers. */
const rehydrate = (): void => {
    loadedFor = getActiveUsername();
    const stored = loadSessions();
    sessions = stored.length > 0 ? stored : [createSession()];
    const wanted = readActiveSessionCache(loadedFor);
    // No pointer (a fresh install, another device's backup, or this key's
    // deliberate absence from backups — it is a plain string the export sweep
    // cannot carry): open the session the trader touched LAST. Not `sessions[0]`,
    // which is the OLDEST row, because new sessions are appended and a restore can
    // add rows out of order — so the choice is made from the row's own timestamps.
    const byRecency = (s: LiveSession): number => s.updatedAt || s.createdAt || 0;
    const newest = sessions.reduce<LiveSession | undefined>(
        (best, s) => (!best || byRecency(s) > byRecency(best) ? s : best),
        undefined,
    );
    activeId = sessions.some(s => s.id === wanted) ? wanted : (newest?.id ?? '');
    rebuild();
    for (const l of listeners) l();
};

/**
 * Persist what a LIVE turn has produced so far, as interrupted rows.
 *
 * The debounce deliberately drops `streaming` entries — a half-finished answer
 * must never land as if it were complete. But a tab closed, a renderer killed or
 * a machine slept mid-turn then lost the ENTIRE run: the trader watched two
 * minutes of analysis and reloaded into nothing (the 2026-10-27 audit L-6). On a
 * hide/unload the partial text IS the last thing the trader saw, so it is written
 * WITHOUT the streaming flag — which is exactly what an interruption is.
 */
export const persistInterrupted = (): void => {
    try {
        if (!loaded || getActiveUsername() !== loadedFor) return;
        flushEphemeralFor(undefined, false);
        const stored: ChatSession[] = sessions.map(s => ({
            ...s,
            entries: s.entries.map(({ streaming, proposal: _proposal, settlementCorrection: _correction, tradeAction: _action, riskChange: _riskChange, aiSettingChange: _aiSetting, strategyActivation: _strategy, sessionPlan: _sessionPlan, ruleProposal: _ruleProposal, statsCard: _stats, contextDiagnostic: _ctxDiag, doctorDiagnostic: _docDiag, compactReceipt: _compactReceipt, liveProgress: _liveProgress, ...rest }) => (streaming ? { ...rest, interrupted: true } : rest)),
            openTrades: undefined,
            loggedTradeIds: undefined,
        }));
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
            // Another window switched users → adopt the new key's chats.
            if (ev.key === LAST_ACTIVE_USER_KEY) {
                if (getActiveUsername() !== loadedFor) rehydrate();
                return;
            }
            // Another window wrote THIS user's chats → refresh, but only
            // while nothing is streaming here (the live transcript wins).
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

/** THE session the surfaces share — read, written and adopted through one rule.
 *
 *  Three places need "the chat this trader is on": the Chart AI dock, the Chat
 *  surface's composer (its instrument picker writes here) and `TradeView`, which
 *  follows the session's coin. Each used to resolve it its own way — one by raw
 *  id, one with a `sessions[0]` fallback, one by raw id only — and when the two
 *  answers differed the picker became a label: it repainted from the row it
 *  rendered while the write and the chart's read landed on a row that no longer
 *  existed. One accessor, so the reader and the writer cannot disagree. */
export const getActiveSession = (): LiveSession | undefined => {
    const s = getSnapshot();
    return s.sessions.find(x => x.id === s.activeId) ?? s.sessions[0];
};

/**
 * THE one writer for the chart's instrument.
 *
 * `TradeView`'s symbol picker and the desk's `switch_chart_symbol` tool both
 * land here. The chart, the dock, the Agents composer and the shell's
 * instrument label all read this session row, so a write that bypassed this
 * function would leave one of them naming a different coin. Returns the
 * symbol that was on the row before the write (or null when there is no
 * active session), so a caller can report an honest "X -> Y" receipt.
 */
export const setActiveSymbol = (symbol: string): string | null => {
    ensureLoaded();
    const session = getActiveSession();
    if (!session) return null;
    const previous = session.symbol ?? null;
    if (previous === symbol) return previous;
    mutate(session.id, s => ({ ...s, symbol }));
    return previous;
};

/**
 * The ACTIVE session's composer thinking tier, read fresh (no subscription).
 *
 * One row, two homes: the Chart AI dock and the Agents surface both drive this
 * dial, so the value a turn sends must come from here rather than from
 * whichever component last wrote it. A session with no stored tier is
 * `'auto'` — "whatever this task defaults to" — which is the behavior every
 * chat had before the dial existed.
 */
export const getActiveEffort = (): ReasoningEffort => {
    ensureLoaded();
    return sessions.find(s => s.id === activeId)?.effort ?? 'auto';
};

/** Set it on the ACTIVE session, so the other home sees the same tier the
 *  moment it re-renders. Writing a row rather than component state is the
 *  point: the dock unmounts when you hop to the Agents surface, and state that
 *  died with it is the sync gap this closes. */
export const setActiveEffort = (next: ReasoningEffort): void => {
    ensureLoaded();
    if (getActiveEffort() === next) return;
    mutate(activeId, s => ({ ...s, effort: next }));
};

/** Is memory off for this chat? `sid` defaults to the active session. One
 *  reader for both homes, like the effort dial: the dock and the Agents surface
 *  must never disagree about whether a turn may read or write memory. */
export const isSessionMemoryOff = (sid?: string): boolean => {
    ensureLoaded();
    const target = sid ?? activeId;
    return sessions.find(s => s.id === target)?.memoryOff === true;
};

/** The same question keyed by the App conversation the Agents surface sends
 *  into. A conversation with no bound session has no per-chat choice. */
export const isConversationMemoryOff = (conversationId: string | null | undefined): boolean => {
    ensureLoaded();
    if (!conversationId) return isSessionMemoryOff();
    return sessions.some(s => s.conversationId === conversationId && s.memoryOff === true);
};

/** The per-chat choice is made before the first send and is fixed after it —
 *  a chat whose early turns were remembered and later turns were not is a chat
 *  nobody can reason about. `hasTranscript` lets the caller add the rows this
 *  store cannot see (an Agents-surface conversation's own messages). */
export const isMemoryChoiceLocked = (sid?: string, hasTranscript = false): boolean => {
    ensureLoaded();
    const target = sid ?? activeId;
    const s = sessions.find(x => x.id === target);
    return hasTranscript || !!s && (s.entries.length > 0 || controllers.has(s.id));
};

/** Set memory on/off for the ACTIVE chat. Refused (returns false) once the
 *  chat has a transcript; the caller shows why instead of pretending. */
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

/** The same write-through for the composer's model pick: the app-wide default
 *  is App's state, the PER-SESSION binding is this row. A Agents surface that set
 *  only the default left the dock answering with whatever this chat last used —
 *  the other half of "the two surfaces don't sync". A panel session keeps its
 *  seats and is left alone. */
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

/** Append a fresh session and (optionally) make it active. Returns its id. */
export const addSession = (partial: Partial<LiveSession> = {}, activate = true): string => {
    ensureLoaded();
    // A new chat starts with the composer AS IT STANDS. The two composer
    // preferences — thinking tier and solo model — are inherited from the
    // session being left, because a chat created mid-run is not a new choice:
    // `bindConversation` mints one the moment the Agents surface's send lands in a
    // fresh App conversation, and a row that inherits nothing reset the dock's
    // chip to Auto right under the trader who had just picked High.
    //
    // Only these two ride over. The chart setup is deliberately NOT inherited
    // here: the dock passes it explicitly when the trader presses New chat, and a
    // bot session opened with `{ botId }` must not adopt the coin of whichever
    // chat happened to be on screen.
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

/** Delete a session; aborts its in-flight run (a real teardown, unlike a
 *  tab switch). Keeps at least one session alive. Returns the new active id. */
export const removeSession = (id: string): string => {
    ensureLoaded();
    controllers.get(id)?.abort();
    controllers.delete(id);
    planModeBySid.delete(id);
    // Queued harness signals bound to a deleted session can never drain (the
    // dock's drain only takes signals for a LIVE session) — they sat until
    // cap eviction, carrying records the seat was promised. Drop them.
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

/** Immutably update one session (entries, title, panel seats…). Entry appends
 *  used to ride a MAX_ENTRIES cap through here so every append path stayed
 *  bounded; the cap is gone (see the note above), which also means a
 *  title-or-seat-only update now keeps the SAME entries array reference for
 *  the reason the cap used to claim: nothing is rewritten at all. */
export const mutate = (id: string, fn: (s: LiveSession) => LiveSession): void => {
    ensureLoaded();
    // A structural write (tool line, payload, settle) must see every token
    // queued before it, in order — flush first, then apply this write.
    flushEphemeralFor(id);
    let matched = false;
    sessions = sessions.map(s => {
        if (s.id !== id) return s;
        matched = true;
        return fn(s);
    });
    // A miss used to be silent, and silence is the worst shape this can take: a
    // send that writes into an id the store no longer holds appends no row,
    // throws nothing, and leaves a bubble streaming forever. The one symptom a
    // trader sees is "it never answered", which points at the provider.
    if (!matched) console.warn(`chatStore: mutate on unknown session "${id}" — nothing was written`);
    emit();
};

/** True when a bound App conversation has no dock-side entries, active stream,
 *  or non-solo persona session that would make reusing it hijack a thread. */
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

/** Select — or create — the solo session that stands in for an App
 *  conversation, and make it the active one.
 *
 *  The Agents surface and the Chart AI dock are ONE conversation across two
 *  surfaces, and `ChatSession.conversationId` is the link. Hopping from a chat
 *  to the dock therefore has to land on that conversation's session, not on
 *  whichever session was last used.
 *
 *  A session is adopted only when it is genuinely blank AND an unbound solo
 *  chat: one that already holds a transcript, has an active stream, or belongs
 *  to a panel/bot/group must keep its own binding, or "New chat" would answer
 *  with the previous conversation's rows or hijack a panel. */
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
    // Minting has to carry the instrument over. This runs when the trader moves
    // between the two homes of ONE conversation, and `TradeView` reads the coin
    // off the session it lands on: a session born with no symbol made the chart
    // open on its default while the conversation it joined was about ETH. The
    // dock's own "New chat" stamps the setup on screen via `opts` — this keeps
    // both paths aligned.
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

// ── Logged-trade harness visibility (openTrades, loggedTradeIds) ─────────────
// The Chart AI dock's chat session is blind to its OWN trade-logging events
// unless we hand it state. These helpers are the only allowed mutators for
// the openTrades / loggedTradeIds invariants so the rest of the codebase
// doesn't widen the surface.

/** Push a notice-style entry ("trade logged", "trade closed…") into a
 *  session — renders as a compact system line, not a model answer. The
 *  session id defaults to the active session so the caller rarely has to
 *  look it up. */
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

/** Record that `tradeId` was logged from `sid` (or the active session).
 *  Adds it to the session's `openTrades` ledger AND to `loggedTradeIds`
 *  (the model context loader's channel for "your last recommendation…").
 *  No-op if the session doesn't exist. */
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

/** Clear a trade from the openTrades ledger once the outcome resolves.
 *  `loggedTradeIds` is preserved (it's the channel for resolved trades too).
 *  No-op if the session or trade id is unknown. */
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

/** Find the session id whose entries include a chat entry with id === `entryId`.
 *  Used to route a "trade logged" event back to the harness that presented
 *  the trade (the conversation Message.id and the chat entry id are the
 *  same in the present_trade path). Returns undefined if no match. */
export const findSessionByEntryId = (entryId: string): string | undefined => {
    ensureLoaded();
    return sessions.find(s => s.entries.some(e => e.id === entryId))?.id;
};

// ── Harness signal queue (level-watch price events) ─────────────────────────

/** Queue a `[HARNESS SIGNAL …]` text for the panel to run as a model turn.
 *  Capped so a runaway watch can't flood the transcript. */
// ── Mid-turn steering + queued follow-ups (two-speed input, pi-style) ────────
// IN-MEMORY on purpose: a steering message only makes sense while its turn is
// live, and a follow-up rides the very same session this session — neither
// survives a reload, and persisting them would make a dead turn wake up
// talking. `queueSteering(text)` targets the ACTIVE session, which is exactly
// what the composer holds while the trader types.
const traceHashBySid = new Map<string, string>();

/** The last settled turn's frozen-prompt hash for one session — the CACHE
 *  WARM vs PREFIX CHANGED delta the trace inspector shows. In-memory on
 *  purpose: the provider's KV cache is consulted per runtime. */
export const getTraceHash = (sid: string): string | null => traceHashBySid.get(sid) ?? null;
export const setTraceHash = (sid: string, hash: string): void => { traceHashBySid.set(sid, hash); };

const steeringBySid = new Map<string, string[]>();
const followUpBySid = new Map<string, string[]>();

/** Update the most recent live `TradeProposal` for `symbol` in session `sid`
 *  (used when dragging an AI plan horizontal line on the chart so
 *  `TradeProposalCard` reflects the adjusted level and recalculated math live). */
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

/** The card's override: find the entry carrying this plan and mark the
 *  adversary verdict overridden — the 1-click "Arm anyway" writes here. */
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

export const queueSteering = (text: string, sid?: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const target = sid ?? activeId;
    if (!target) return;
    steeringBySid.set(target, [...(steeringBySid.get(target) ?? []), trimmed]);
};

/** One steering message per call — the loop polls it at each round boundary. */
export const takeSteering = (sid?: string): string | null => {
    const target = sid ?? activeId;
    const queue = target ? steeringBySid.get(target) : undefined;
    if (!queue || queue.length === 0) return null;
    const [first, ...rest] = queue;
    if (rest.length > 0) steeringBySid.set(target, rest);
    else steeringBySid.delete(target);
    return first;
};

export const queueFollowUp = (text: string, sid?: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const target = sid ?? activeId;
    if (!target) return;
    followUpBySid.set(target, [...(followUpBySid.get(target) ?? []), trimmed]);
};

export const takeFollowUp = (sid?: string): string | null => {
    const target = sid ?? activeId;
    const queue = target ? followUpBySid.get(target) : undefined;
    if (!queue || queue.length === 0) return null;
    const [first, ...rest] = queue;
    if (rest.length > 0) followUpBySid.set(target, rest);
    else followUpBySid.delete(target);
    return first;
};

export const queueHarnessSignal = (text: string, sid?: string): void => {
    pendingSignals = [...pendingSignals, { text, ...(sid ? { sid } : {}) }].slice(-8);
    emit();
};

/** Drain the queued signals (the panel calls this when the session is idle).
 *  `only` drains the signals for one session, leaving the rest queued — the
 *  panel uses it to hand each wake to the thread that owns it instead of to
 *  whichever session happens to be on screen (the 2026-10-27 audit L-7). */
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

// ── Run controllers (per session, so switching tabs never cancels) ──────────

export const beginRun = (sid: string, controller: AbortController): void => {
    controllers.set(sid, controller);
    emit();
};

export const getController = (sid: string): AbortController | undefined => controllers.get(sid);

/** End a run ONLY if the store still holds THIS run's controller.
 *  chatStore keys controllers by session; a second beginRun (a queued harness
 *  flush racing this run, or a double-submit that slipped through) REPLACES the
 *  entry — and a blind endRun(sid) would then delete the NEWER run's slot,
 *  leaving it un-stoppable while the finished one's `busy` ghost lingers.
 *  Identity check: whoever owns the slot clears the slot. Lives here, beside
 *  the controller map it reads, so every caller shares one rule. */
export const endRunOwned = (sid: string, controller: AbortController): void => {
    if (controllers.get(sid) === controller) endRun(sid);
};

export const endRun = (sid: string): void => {
    controllers.delete(sid);
    emit();
};

// ── Conversation-keyed runs (the Agents surface's runs) ───────────────────────
//
// The Agents surface's run is OWNED BY THE CONVERSATION IT WAS TYPED IN, so a
// conversation switch moves the view and leaves the run alone. These are the
// store-side half of that: the owner-checked release, a per-conversation Stop,
// and the "is anything running" read the badge needs.

/** Register a live run against the CONVERSATION it belongs to. */
export const beginConversationRun = (conversationId: string, controller: AbortController): void => {
    if (!conversationId) return;
    conversationControllers.set(conversationId, controller);
    publish();
};

/** End a conversation run ONLY if the store still holds THIS run's controller.
 *  Same rule as `endRunOwned` above, and for the same reason: a blind delete
 *  would clear a NEWER run's slot and leave it un-stoppable. */
export const endConversationRunOwned = (conversationId: string, controller: AbortController): void => {
    if (conversationControllers.get(conversationId) === controller) endConversationRun(conversationId);
};

export const endConversationRun = (conversationId: string): void => {
    if (!conversationControllers.has(conversationId)) return;
    conversationControllers.delete(conversationId);
    publish();
};

/** Explicit Stop: abort ONE conversation's run, and only that one. */
export const abortConversationRun = (conversationId: string): void => {
    conversationControllers.get(conversationId)?.abort();
};

/** Abort EVERY conversation run — the profile switch's job: a different
 *  trader's data must not receive the previous trader's answer. */
export const abortAllConversationRuns = (): void => {
    if (conversationControllers.size === 0) return;
    for (const c of conversationControllers.values()) c.abort();
    conversationControllers.clear();
    publish();
};

/** Is this one conversation running? */
export const isConversationRunning = (conversationId: string): boolean =>
    conversationControllers.has(conversationId);

/** Is ANY conversation running? — the surface-level badge's question. */
export const anyConversationRunning = (): boolean => conversationControllers.size > 0;

/** Explicit Stop: abort the active session's run (the button's job). */
export const abortActive = (): void => {
    const ctrl = controllers.get(activeId);
    if (ctrl) ctrl.abort();
};

/** A profile switch: abort the outgoing identity's runs, drop its in-memory
 *  transcript and pending signals, then load the incoming user's sessions.
 *  Called after the active-user marker has changed. */
export const resetForUserSwitch = (): void => {
    for (const c of controllers.values()) { try { c.abort(); } catch { /* older runtimes */ } }
    controllers.clear();
    for (const c of conversationControllers.values()) { try { c.abort(); } catch { /* older runtimes */ } }
    conversationControllers.clear();
    planModeBySid.clear();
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

/** Queue a local slash command (e.g. `/doctor`) so a surface switch mounts before executing it. */
export const queuePendingSlashCommand = (command: string): void => {
    const clean = command.trim();
    pendingSlashCommand = clean || null;
};

/** Consume the queued slash command, if any, once the chat panel is mounted. */
export const consumePendingSlashCommand = (): string | null => {
    const next = pendingSlashCommand;
    pendingSlashCommand = null;
    return next;
};

/** Read session-scoped Plan Mode state (defaults to false). */
export const getPlanMode = (sid?: string): boolean => {
    ensureLoaded();
    const target = sid ?? activeId;
    return target ? planModeBySid.get(target) === true : false;
};

/** Set session-scoped Plan Mode state and notify subscribers across Desk & Chat. */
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

/** Toggle session-scoped Plan Mode state and return the new boolean value. */
export const togglePlanMode = (sid?: string): boolean =>
    setPlanMode(!getPlanMode(sid), sid);

/** Test hook: reset the singleton between suites. */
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
