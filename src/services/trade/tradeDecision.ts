/**
 * What happens when the trader answers a plan card.
 * - Approve: the trade is logged and followed, and the model is told. If the price has moved too far or the plan is too
 * old, the card asks again first.
 * - Reject: noted in the same list as the model's own declines, with a reason if given.
 * - Undo: for a few seconds after Approve, everything is taken back.
 * The model's note is only information; it allows nothing.
 */

import { harnessTurn } from '../../utils/harnessMarks';
import { fmtPrice } from '../../utils/formatters';
import { recordDecline, type DeclineRecord } from './declineLog';
import { collectLiveMarketContextForSymbol } from './scopedRulesRuntime';

// Limits

/** After this time a plan is too old to approve. */
export const PROPOSAL_VALIDITY_MS = 30 * 60_000;

/** A plan is out of date when the price has moved more than this share of the stop distance. */
const DRIFT_STOP_FRACTION = 0.5;

/** How long Approve can be undone. */
export const UNDO_WINDOW_MS = 12_000;

// Is the plan still valid?

interface ProposalStaleness {
    /** True when the plan should not be approved without a re-confirm. */
    stale: boolean;
    /** True specifically because the proposal outlived its validity window. */
    expired: boolean;
    /** mark − entry, signed. null when no live mark is available. */
    drift: number | null;
    /** drift as a percent of the entry. null when no live mark. */
    driftPct: number | null;
    /** |stop − entry| — the ruler the drift threshold is measured against. */
    stopDistance: number | null;
    /** Human sentences the card prints verbatim, in reading order. */
    reasons: string[];
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Compares a plan with the live price and the clock. What isn't known (no stop, no price, no time) doesn't count as out
 * of date.
 */
export const assessProposalStaleness = (input: {
    entry?: unknown;
    stopLoss?: unknown;
    mark?: number | null;
    presentedAt?: number | null;
    nowMs?: number;
}): ProposalStaleness => {
    const reasons: string[] = [];
    const entry = finite(input.entry) ? input.entry : null;
    const stopLoss = finite(input.stopLoss) ? input.stopLoss : null;
    const mark = finite(input.mark) ? input.mark : null;
    const nowMs = input.nowMs ?? Date.now();

    const stopDistance = entry !== null && stopLoss !== null ? Math.abs(stopLoss - entry) : null;

    // Age: only a real timestamp can expire. `0` is "never presented", not
    // "presented at the epoch".
    const ageMs = input.presentedAt && input.presentedAt > 0 ? Math.max(0, nowMs - input.presentedAt) : null;
    const expired = ageMs !== null && ageMs > PROPOSAL_VALIDITY_MS;
    if (expired && ageMs !== null) {
        const mins = Math.round(ageMs / 60_000);
        reasons.push(`This plan is ${mins}m old — past its ${Math.round(PROPOSAL_VALIDITY_MS / 60_000)}m validity window. The market it was priced against has moved on.`);
    }

    let drift: number | null = null;
    let driftPct: number | null = null;
    if (mark !== null && entry !== null && entry !== 0) {
        drift = mark - entry;
        driftPct = (drift / entry) * 100;
        const driftedPastStop = stopDistance !== null && stopDistance > 0
            && Math.abs(drift) > DRIFT_STOP_FRACTION * stopDistance;
        if (driftedPastStop && stopDistance !== null) {
            const dir = drift > 0 ? 'above' : 'below';
            reasons.push(`The live mark ${fmtPrice(mark)} is ${dir} the proposed entry ${fmtPrice(entry)} by ${Math.abs(driftPct).toFixed(2)}% — more than ${Math.round(DRIFT_STOP_FRACTION * 100)}% of the stop distance (${fmtPrice(stopDistance)}). The R:R you would be approving is not the plan on this card.`);
        }
    }

    return {
        stale: reasons.length > 0,
        expired,
        drift,
        driftPct,
        stopDistance,
        reasons,
    };
};

// The note after Approve

/** One note per decision, also after a double tap. */
const receiptedPlans = new Set<string>();
const MAX_RECEIPTS = 500;

export const hasApprovalReceipt = (planId: string): boolean => receiptedPlans.has(planId);

export const markApprovalReceipt = (planId: string): void => {
    if (!planId) return;
    if (receiptedPlans.size >= MAX_RECEIPTS) {
        const oldest = receiptedPlans.values().next();
        if (!oldest.done) receiptedPlans.delete(oldest.value);
    }
    receiptedPlans.add(planId);
};

/** After an undo, a new Approve is a new decision and gets its own note. */
export const clearApprovalReceipt = (planId: string): void => { receiptedPlans.delete(planId); };

export const __clearApprovalReceiptsForTests = (): void => { receiptedPlans.clear(); };

/**
 * The note that tells the model about the approval. It asks for a short status and nothing more. The tools that change
 * a trade only make proposals anyway.
 */
export const formatApprovalReceiptForModel = (p: {
    planId?: string;
    symbol: string;
    direction: 'Long' | 'Short';
    entry: number;
    stopLoss: number;
    takeProfits: number[];
    rowId: string;
    watchArmed: boolean;
    /** The day's limits at that moment: 'clear' or the warnings. The limits themselves are enforced in code. */
    sessionGuard?: string;
}): string => harnessTurn(
    `[APPROVAL RECEIPT — the app, not the trader] The trader APPROVED your plan`
    + `${p.planId ? ` ${p.planId}` : ''}: ${p.direction} ${p.symbol} entry ${p.entry}, stop ${p.stopLoss}, targets ${p.takeProfits.join('/')}.`
    + ` It is logged as journal row "${p.rowId}" (PENDING — the harness settles it from the tape).`
    + ` ${p.watchArmed ? 'The level watch is armed and will wake you on a hit.' : 'No level watch is armed for it.'}`
    + `${p.sessionGuard ? ` Session guard: ${p.sessionGuard}.` : ''}`
    + ` This receipt is a record, not a request: do not move levels, close the trade or change risk on your own — any of those needs a fresh proposal card the trader confirms. You may acknowledge the approval in one short line.`,
);

/** Tells the model that the approval was taken back. */
export const formatApprovalUndoneForModel = (p: { planId?: string; rowId: string }): string =>
    harnessTurn(
        `[APPROVAL UNDONE — the app, not the trader] The trader undid the approval of plan`
        + `${p.planId ? ` ${p.planId}` : ''} within the undo window: journal row "${p.rowId}" is deleted and nothing is tracked.`
        + ` Do not reference it as an open or logged trade. A new proposal card is required before anything is logged again.`,
    );

// Reject

/** Writes the trader's refusal into the list `decline_trade` uses. A reason is optional. */
export const recordTraderDecline = (p: {
    symbol?: string;
    direction?: 'Long' | 'Short';
    entry?: number;
    stopLoss?: number;
    takeProfits?: number[];
    planId?: string;
}, reason?: string): DeclineRecord | null => {
    const base = `The trader declined the proposal${p.planId ? ` (plan ${p.planId})` : ''}`;
    const liveCtx = p.symbol ? collectLiveMarketContextForSymbol(p.symbol) : null;
    return recordDecline({
        symbol: p.symbol,
        direction: p.direction,
        entry: p.entry,
        stopLoss: p.stopLoss,
        takeProfits: p.takeProfits,
        reason: reason && reason.trim() ? `${base}: ${reason.trim()}` : `${base} without a stated reason.`,
        ...(liveCtx?.regime ? { regime: liveCtx.regime } : {}),
        ...(liveCtx?.session ? { session: liveCtx.session } : {}),
        source: 'desk',
    });
};

// Undo

/**
 * The approvals that can still be undone, by the id of the chat entry. Kept outside the card, because the list removes
 * cards that are scrolled away.
 */
const undoWindows = new Map<string, { rowId: string; planId?: string; deadline: number }>();

export const markUndoWindow = (entryId: string, rowId: string, planId?: string, nowMs = Date.now()): void => {
    if (!entryId || !rowId) return;
    if (undoWindows.size >= MAX_RECEIPTS) {
        const oldest = undoWindows.keys().next();
        if (!oldest.done) undoWindows.delete(oldest.value);
    }
    undoWindows.set(entryId, { rowId, planId, deadline: nowMs + UNDO_WINDOW_MS });
};

export const undoWindowOf = (entryId: string, nowMs = Date.now()): { rowId: string; planId?: string; msLeft: number } | undefined => {
    const w = undoWindows.get(entryId);
    if (!w) return undefined;
    const msLeft = w.deadline - nowMs;
    if (msLeft <= 0) {
        // The window closed: forget it so the map does not grow forever.
        undoWindows.delete(entryId);
        return undefined;
    }
    return { rowId: w.rowId, planId: w.planId, msLeft };
};

/** The undo is being executed (or the window expired and a caller is cleaning
 *  up): forget the window. */
export const clearUndoWindow = (entryId: string): void => { undoWindows.delete(entryId); };

export const __clearUndoWindowsForTests = (): void => { undoWindows.clear(); };
