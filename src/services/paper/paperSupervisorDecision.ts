/**
 * Reads the decision a model gives about an open paper trade, and checks it. A stop may only move closer, and a trade
 * must be in enough profit before a part is closed. A decision that fails becomes HOLD.
 */
import type { PaperPosition } from './paperCore';
import { computePositionMetrics, signedRText, type SupervisorAction } from './paperTradeWatchCore';

export interface SupervisorDecision {
    action: SupervisorAction;
    newStopLoss?: number;
    closePct?: number;
    reason: string;
}

export interface ValidatedSupervisorDecision {
    ok: boolean;
    decision: SupervisorDecision;
    rejectedReason?: string;
}

const ACTIONS: readonly SupervisorAction[] = ['HOLD', 'TRAIL_BE', 'MODIFY_SL', 'PARTIAL_TP', 'CUT_EARLY'];
const MAX_REASON_CHARS = 260;

/** The least open profit for each step, in R. The model is asked for +0.5R; a little less allows for a moving price. */
const BREAK_EVEN_FROM_R = 0.45;
const PARTIAL_CLOSE_FROM_R = 0.25;
/** The break-even stop sits this far past the entry, to pay for the fees. A fraction of the entry price. */
const BREAK_EVEN_FEE_ROOM = 0.0004;

const isUsable = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const clamp = (n: number, min: number, max: number): number => Math.min(max, Math.max(min, n));

export const parseSupervisorDecision = (raw: string): SupervisorDecision => {
    const json = raw.match(/\{[\s\S]*\}/)?.[0];
    if (!json) return { action: 'HOLD', reason: 'Supervisor returned non-JSON; holding.' };
    let answer: Record<string, unknown>;
    try {
        answer = JSON.parse(json) as Record<string, unknown>;
    } catch {
        return { action: 'HOLD', reason: 'Supervisor JSON parse failed; holding.' };
    }
    const asked = String(answer.action ?? '').trim().toUpperCase();
    const action = ACTIONS.find(known => known === asked) ?? 'HOLD';
    const reason = typeof answer.reason === 'string' ? answer.reason.trim().slice(0, MAX_REASON_CHARS) : '';
    return {
        action,
        ...(isUsable(answer.newStopLoss) && answer.newStopLoss > 0 ? { newStopLoss: answer.newStopLoss } : {}),
        ...(isUsable(answer.closePct) ? { closePct: clamp(Math.round(answer.closePct), 10, 100) } : {}),
        reason: reason || `Supervisor selected ${action}.`,
    };
};

export const validateSupervisorDecision = (
    decision: SupervisorDecision,
    position: PaperPosition,
    markPrice: number,
): ValidatedSupervisorDecision => {
    const refuse = (rejectedReason: string): ValidatedSupervisorDecision =>
        ({ ok: false, decision: { action: 'HOLD', reason: decision.reason }, rejectedReason });
    const isLong = position.side === 'long';
    const isTighter = (stop: number): boolean => (isLong ? stop > position.stopLoss : stop < position.stopLoss);
    const isBeforePrice = (stop: number): boolean => (isLong ? stop < markPrice : stop > markPrice);
    const r = computePositionMetrics(position, markPrice).unrealizedR ?? 0;

    switch (decision.action) {
        case 'TRAIL_BE': {
            if (r < BREAK_EVEN_FROM_R) {
                return refuse(`TRAIL_BE refused: unrealized gain ${signedRText(r)} < +${BREAK_EVEN_FROM_R}R`);
            }
            const room = position.entryPrice * BREAK_EVEN_FEE_ROOM;
            const newStopLoss = Number((position.entryPrice + (isLong ? room : -room)).toPrecision(7));
            return isTighter(newStopLoss) && isBeforePrice(newStopLoss)
                ? { ok: true, decision: { ...decision, newStopLoss } }
                : refuse('TRAIL_BE refused: SL is already at or better than breakeven');
        }
        case 'MODIFY_SL': {
            const stop = decision.newStopLoss;
            if (!isUsable(stop) || stop <= 0) return refuse('MODIFY_SL refused: missing valid newStopLoss');
            if (!isTighter(stop)) {
                return refuse(`MODIFY_SL refused: never widen SL (${position.stopLoss} → ${stop})`);
            }
            return isBeforePrice(stop)
                ? { ok: true, decision }
                : refuse(`MODIFY_SL refused: ${stop} is already breached by live mark ${markPrice}`);
        }
        case 'PARTIAL_TP':
            return r < PARTIAL_CLOSE_FROM_R
                ? refuse(`PARTIAL_TP refused: unrealized gain ${signedRText(r)} < +${PARTIAL_CLOSE_FROM_R}R`)
                : { ok: true, decision: { ...decision, closePct: clamp(decision.closePct ?? 50, 25, 75) } };
        default:
            return { ok: true, decision };
    }
};
