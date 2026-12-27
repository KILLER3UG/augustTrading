/**
 * A model may propose a plan for the day: coins, direction, number of trades, largest loss, and what would prove it
 * wrong. Only the trader's yes on a card makes it count. There is one open plan per day; a new one replaces it. It can
 * be undone for a short time.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { harnessTurn } from '../../utils/harnessMarks';

export type SessionPlanBias = 'Long' | 'Short' | 'Neutral' | 'Selective';

export interface SessionPlanProposal {
    id: string;
    dateKey: string;
    focusPairs: string[];
    sessionBias: SessionPlanBias;
    invalidations: string[];
    maxTrades: number;
    maxLossR: number;
    notes?: string;
    reason: string;
    createdAt: string;
}

export interface ActiveSessionPlan extends SessionPlanProposal {
    confirmedAt: string;
}

type SessionPlanDecisionState = 'confirmed' | 'dismissed';

type SessionPlanCheck =
    | { ok: true; proposal: SessionPlanProposal }
    | { ok: false; refused: string };

const SESSION_BIASES: readonly SessionPlanBias[] = ['Long', 'Short', 'Neutral', 'Selective'];

const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** One pending plan per session date; a new proposal supersedes the open one. */
const MAX_PENDING_PLANS = 100;

const pending = new Map<string, SessionPlanProposal>();
const decided = new Map<string, SessionPlanDecisionState>();

/** UTC date key — the same boundary the trader's session guard reads. */
export const currentSessionDateKey = (nowMs: number = Date.now()): string => new Date(nowMs).toISOString().slice(0, 10);

/** One key per trader. Reading the name can fail when the storage is closed. */
const resolveKey = (username?: string): string => {
    const name = username !== undefined ? username : ((): string => {
        try {
            return getActiveUsername();
        } catch {
            return 'default';
        }
    })();
    return `session_plan_v1_${name}`;
};

/** A refusal is stored too, or the card would be open again after a reload. */
const decisionsKey = (username?: string): string => `${resolveKey(username)}_decisions`;

const readDecisions = (username?: string): Record<string, 'confirmed' | 'dismissed'> => {
    try {
        if (typeof localStorage === 'undefined') return {};
        const raw = localStorage.getItem(decisionsKey(username));
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, 'confirmed' | 'dismissed'> : {};
    } catch {
        return {};
    }
};

const writeDecision = (id: string, state: 'confirmed' | 'dismissed', username?: string): void => {
    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(decisionsKey(username), JSON.stringify({ ...readDecisions(username), [id]: state }));
    } catch { /* private mode — the in-memory decision still stands */ }
};

/** The stored decision for a card, or undefined while it is open. */
export const readSessionPlanDecision = (
    proposalId: string,
    username?: string,
): 'confirmed' | 'dismissed' | undefined => readDecisions(username)[proposalId];

/** Validate a proposal from pure inputs; exported for the contract check. */
export const checkSessionPlanProposal = (input: {
    focusPairs: unknown;
    sessionBias: unknown;
    invalidations: unknown;
    maxTrades: unknown;
    maxLossR: unknown;
    reason: unknown;
    notes?: unknown;
    dateKey?: unknown;
}): SessionPlanCheck => {
    const rawPairs = input?.focusPairs;
    if (!Array.isArray(rawPairs) || rawPairs.length === 0) {
        return { ok: false, refused: 'a session plan needs at least one focus pair' };
    }
    const focusPairs: string[] = [];
    for (const pair of rawPairs) {
        if (typeof pair !== 'string' || !pair.trim()) {
            return { ok: false, refused: 'focusPairs must be non-blank strings' };
        }
        focusPairs.push(pair.trim());
    }

    const rawInvalidations = input?.invalidations;
    if (!Array.isArray(rawInvalidations) || rawInvalidations.length === 0) {
        return { ok: false, refused: 'a session plan needs at least one invalidation' };
    }
    const invalidations: string[] = [];
    for (const invalidation of rawInvalidations) {
        if (typeof invalidation !== 'string' || !invalidation.trim()) {
            return { ok: false, refused: 'invalidations must be non-blank strings' };
        }
        invalidations.push(invalidation.trim());
    }

    const bias = input?.sessionBias;
    if (typeof bias !== 'string' || !(SESSION_BIASES as readonly string[]).includes(bias)) {
        return { ok: false, refused: 'sessionBias must be Long, Short, Neutral or Selective' };
    }
    const sessionBias = bias as SessionPlanBias;

    const maxTrades = typeof input.maxTrades === 'number'
        ? input.maxTrades
        : Number(String(input.maxTrades ?? '').trim());
    if (!Number.isInteger(maxTrades) || maxTrades < 1 || maxTrades > 20) {
        return { ok: false, refused: 'maxTrades must be a whole number between 1 and 20' };
    }

    const maxLossR = typeof input.maxLossR === 'number'
        ? input.maxLossR
        : Number(String(input.maxLossR ?? '').trim());
    if (!Number.isFinite(maxLossR) || maxLossR < 0.5 || maxLossR > 10) {
        return { ok: false, refused: 'maxLossR must be between 0.5 and 10' };
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason) {
        return { ok: false, refused: 'a session plan needs a reason the trader can read' };
    }

    // A given date must be valid (YYYY-MM-DD) and is never changed to today. Without one, today counts.
    const rawDateKey = input?.dateKey;
    let dateKey: string;
    if (rawDateKey === undefined || rawDateKey === null || rawDateKey === '') {
        dateKey = currentSessionDateKey();
    } else if (typeof rawDateKey === 'string' && DATE_KEY_PATTERN.test(rawDateKey)) {
        dateKey = rawDateKey;
    } else {
        return { ok: false, refused: 'dateKey must be a YYYY-MM-DD string' };
    }

    const rawNotes = input?.notes;
    const notes = typeof rawNotes === 'string' && rawNotes.trim() ? rawNotes.trim() : undefined;

    const proposal: SessionPlanProposal = {
        id: `session-plan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        dateKey,
        focusPairs,
        sessionBias,
        invalidations,
        maxTrades,
        maxLossR,
        reason,
        createdAt: new Date().toISOString(),
    };
    if (notes !== undefined) proposal.notes = notes;

    return { ok: true, proposal };
};

/** Checks and notes a proposal. It doesn't count yet. It replaces an open one for the same day. */
export const proposeSessionPlan = (input: {
    focusPairs: unknown;
    sessionBias: unknown;
    invalidations: unknown;
    maxTrades: unknown;
    maxLossR: unknown;
    reason: unknown;
    notes?: unknown;
    dateKey?: unknown;
}): SessionPlanCheck => {
    const checked = checkSessionPlanProposal(input);
    if (!checked.ok) return checked;
    pending.set(checked.proposal.dateKey, checked.proposal);
    while (pending.size > MAX_PENDING_PLANS) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
    }
    return checked;
};

export const pendingSessionPlan = (dateKey: string = currentSessionDateKey()): SessionPlanProposal | undefined => pending.get(dateKey);

/** Every plan still waiting for the trader, whatever its date. */
export const openSessionPlans = (): SessionPlanProposal[] => [...pending.values()];

export const sessionPlanStateOf = (proposalId: string): SessionPlanDecisionState | undefined => decided.get(proposalId);

/**
 * The trader said yes: finds the plan by its id, because an older card may still be on screen, notes the decision and
 * stores the plan.
 */
export const confirmSessionPlan = (
    proposalId: string,
    expectedDateKey?: string,
    username?: string,
): ActiveSessionPlan | undefined => {
    let slot: string | undefined;
    let found: SessionPlanProposal | undefined;
    for (const [key, proposal] of pending) {
        if (proposal.id === proposalId) {
            slot = key;
            found = proposal;
            break;
        }
    }
    if (!found || slot === undefined) return undefined;
    if (expectedDateKey !== undefined && found.dateKey !== expectedDateKey) return undefined;

    pending.delete(slot);
    decided.set(proposalId, 'confirmed');
    writeDecision(proposalId, 'confirmed', username);
    const active: ActiveSessionPlan = { ...found, confirmedAt: new Date().toISOString() };
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(resolveKey(username), JSON.stringify(active));
        }
    } catch { /* private mode — the in-memory decision still stands */ }
    return active;
};

/** The trader said no. Only the decision is stored. */
export const dismissSessionPlan = (proposalId: string, username?: string): boolean => {
    let slot: string | undefined;
    for (const [key, proposal] of pending) {
        if (proposal.id === proposalId) {
            slot = key;
            break;
        }
    }
    if (slot === undefined) return false;
    pending.delete(slot);
    decided.set(proposalId, 'dismissed');
    writeDecision(proposalId, 'dismissed', username);
    return true;
};

/** The plan that counts for this day, or null. A plan for another day doesn't count. */
export const readActiveSessionPlan = (
    username?: string,
    dateKey: string = currentSessionDateKey(),
): ActiveSessionPlan | undefined => {
    try {
        if (typeof localStorage === 'undefined') return undefined;
        const raw = localStorage.getItem(resolveKey(username));
        if (!raw) return undefined;
        const parsed = JSON.parse(raw) as ActiveSessionPlan | null;
        if (!parsed || typeof parsed !== 'object') return undefined;
        return parsed.dateKey === dateKey ? parsed : undefined;
    } catch {
        return undefined;
    }
};

/** Deletes the stored plan. `dateKey` isn't used, since there is only one per trader. */
export const clearActiveSessionPlan = (username?: string, dateKey?: string): void => {
    void dateKey;
    try {
        if (typeof localStorage !== 'undefined') localStorage.removeItem(resolveKey(username));
    } catch { /* nothing to clear */ }
};

// Undo

export const SESSION_PLAN_REVERT_WINDOW_MS = 60_000;

const revertWindows = new Map<string, { previousPlan: ActiveSessionPlan | undefined; deadline: number }>();

/** Notes the plan from before, by the id of the proposal. Call it before the new one is stored. */
export const markSessionPlanRevertWindow = (
    proposalId: string,
    previousPlan: ActiveSessionPlan | undefined,
    nowMs: number = Date.now(),
): void => {
    revertWindows.set(proposalId, { previousPlan, deadline: nowMs + SESSION_PLAN_REVERT_WINDOW_MS });
};

export const sessionPlanRevertOf = (
    proposalId: string,
    nowMs: number = Date.now(),
): { previousPlan: ActiveSessionPlan | undefined; msLeft: number } | undefined => {
    const w = revertWindows.get(proposalId);
    if (!w) return undefined;
    const msLeft = w.deadline - nowMs;
    if (msLeft <= 0) {
        revertWindows.delete(proposalId);
        return undefined;
    }
    return { previousPlan: w.previousPlan, msLeft };
};

/** Brings back the plan from before, or none. Does nothing after the time is over. */
export const revertSessionPlan = (proposalId: string, username?: string): ActiveSessionPlan | undefined => {
    const w = sessionPlanRevertOf(proposalId);
    if (!w) return undefined;
    try {
        if (typeof localStorage !== 'undefined') {
            if (w.previousPlan) localStorage.setItem(resolveKey(username), JSON.stringify(w.previousPlan));
            else localStorage.removeItem(resolveKey(username));
        }
    } catch { /* private mode — the window is still consumed */ }
    revertWindows.delete(proposalId);
    return w.previousPlan;
};

/** After a reload: brings back a card stored with its message, open or already decided. */
export const seedSessionPlanForHydration = (
    proposal: SessionPlanProposal,
    decidedState?: SessionPlanDecisionState,
): void => {
    if (decidedState) {
        decided.set(proposal.id, decidedState);
        return;
    }
    pending.set(proposal.dateKey, proposal);
};

export const __clearSessionPlansForTests = (): void => {
    pending.clear();
    decided.clear();
    revertWindows.clear();
};

// Notes to the model

/** The plan counts now, and the model must stay within it. */
export const formatSessionPlanAppliedForModel = (p: ActiveSessionPlan | SessionPlanProposal): string => harnessTurn(
    `[SESSION PLAN APPLIED — the app, not the trader] The trader CONFIRMED your session plan for ${p.dateKey}:`
    + ` focus pairs ${p.focusPairs.join(', ')}; bias ${p.sessionBias}; max trades ${p.maxTrades}; max loss ${p.maxLossR}R.`
    + ` It is ACTIVE for ${p.dateKey}. Reason within these bounds; a revert is the trader's call, not yours.`,
);

/** The revert note: the plan came back out while the model may still be
 *  reasoning with it. */
export const formatSessionPlanRevertedForModel = (p: ActiveSessionPlan | SessionPlanProposal): string => harnessTurn(
    `[SESSION PLAN REVERTED — the app, not the trader] The trader reverted your confirmed session plan for ${p.dateKey}:`
    + ` focus pairs ${p.focusPairs.join(', ')}; bias ${p.sessionBias}; max trades ${p.maxTrades}; max loss ${p.maxLossR}R are no longer active.`
    + ` Reason from the restored plan; do not apply the reverted plan without a fresh proposal.`,
);

/** The plan in short for the prompt, or '' when there is none. */
export const formatSessionPlanContextSummary = (username?: string, dateKey?: string): string => {
    const plan = readActiveSessionPlan(username, dateKey ?? currentSessionDateKey());
    if (!plan) return '';
    return `Session plan ${plan.dateKey}: focus ${plan.focusPairs.join(', ')}; bias ${plan.sessionBias};`
        + ` max trades ${plan.maxTrades}; max loss ${plan.maxLossR}R; invalidations ${plan.invalidations.join(', ')}.`
        + ` Trader-confirmed and active; reason within these bounds.`;
};
