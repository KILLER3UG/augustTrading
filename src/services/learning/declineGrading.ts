/**
 * declineGrading — what did each skip cost or save?
 *
 * `decline_trade` (and the trader's own "no" on a proposal) records a skip
 * with its reason and, usually, the levels that were rejected. Until now no
 * pass ever looked at what price did next, so "are we skipping winners?" was
 * unanswerable. This grades every skip once its window has played out:
 *
 *  - WITH a bracket (direction + entry + stop + first target): the levels run
 *    through the SAME resolver that grades emitted signals
 *    (`signals/signalResolver.resolveSignal`), over a 12h window. `r` is what
 *    taking the trade would have made after costs. `skip_cost` when r > 0.
 *  - WITHOUT a bracket (direction only): the signed % move in the declined
 *    direction 12h later. `skip_cost` when it moved at least
 *    `DECLINE_MISS_PCT` the declined way.
 *  - Neutral, or no tape reaching back far enough after `GIVE_UP_MS`:
 *    `ungradable`, written once so the pass stops retrying.
 *
 * Deterministic, capped per run, no model call. The grade is code's: the
 * model reads it through the case book and never writes it.
 */

import { getActiveUsername } from '../../utils/activeUser';
import type { DeclineGrade, DeclineRecord } from '../trade/declineLog';
import type { SignalCandle } from '../signals/signalResolver';

export const DECLINE_WINDOW_MS = 12 * 60 * 60 * 1000;
/** A level-less skip "missed" a move this big in its direction. */
export const DECLINE_MISS_PCT = 1;
/** Stop retrying a skip the tape can no longer reach. */
export const GIVE_UP_MS = 4 * 24 * 60 * 60 * 1000;
export const MAX_DECLINE_GRADES_PER_RUN = 8;

const BAR_MS = 5 * 60 * 1000;

/** Is this skip ready to grade (window over, not graded yet)? Pure. */
export const declineDue = (d: DeclineRecord, nowMs: number): boolean => {
    if (d.grade) return false;
    const at = Date.parse(d.createdAt);
    return Number.isFinite(at) && nowMs >= at + DECLINE_WINDOW_MS;
};

/** The bracket a skip carried, or null when it carried none. Pure. */
export const declineBracket = (d: DeclineRecord): { direction: 'long' | 'short'; entry: number; stop: number; target: number } | null => {
    if (d.direction !== 'Long' && d.direction !== 'Short') return null;
    const target = d.takeProfits?.[0];
    if (!(d.entry && d.stopLoss && target)) return null;
    const direction = d.direction === 'Long' ? 'long' : 'short';
    // A malformed bracket (stop on the wrong side) cannot be graded as a trade.
    if (direction === 'long' && !(d.stopLoss < d.entry && target > d.entry)) return null;
    if (direction === 'short' && !(d.stopLoss > d.entry && target < d.entry)) return null;
    return { direction, entry: d.entry, stop: d.stopLoss, target };
};

/** Signed % move in the declined direction from the first bar's open at or
 *  after the decline to the close of the bar that ends the window. Pure. */
export const declineMovePct = (d: DeclineRecord, candles: readonly SignalCandle[]): number | null => {
    if (d.direction !== 'Long' && d.direction !== 'Short') return null;
    const at = Date.parse(d.createdAt);
    const start = candles.find(c => c.time >= at - BAR_MS);
    const endAt = at + DECLINE_WINDOW_MS;
    // The last CLOSED bar inside the window, and it must reach the window's end
    // (within half an hour) — a feed that stops early grades nothing.
    const end = [...candles].reverse().find(c => c.time + BAR_MS <= endAt);
    if (!start || !end || end.time < at || end.time + BAR_MS < endAt - 30 * 60 * 1000 || !(start.open > 0)) return null;
    const raw = ((end.close - start.open) / start.open) * 100;
    return Math.round((d.direction === 'Long' ? raw : -raw) * 1000) / 1000;
};

type Resolve = (typeof import('../signals/signalResolver'))['resolveSignal'];

/** Grade one skip from candles that cover its window. Pure given `resolve`. */
export const gradeDecline = (d: DeclineRecord, candles: readonly SignalCandle[], resolve: Resolve, nowMs: number): DeclineGrade | null => {
    if (d.direction !== 'Long' && d.direction !== 'Short') {
        return { at: nowMs, kind: 'move', verdict: 'ungradable', reason: 'a Neutral skip has no direction to grade' };
    }
    const at = Date.parse(d.createdAt);
    const bracket = declineBracket(d);
    if (bracket) {
        const res = resolve({ ...bracket, emittedAt: at, expiresAt: at + DECLINE_WINDOW_MS }, candles, [], nowMs);
        if (!res) return null;
        const outcome = res.status === 'won' ? 'would_win'
            : res.status === 'lost' ? 'would_lose'
                : res.status === 'expired' ? 'would_expire' : 'never_triggered';
        const r = Math.round(res.outcomeR * 100) / 100;
        return {
            at: nowMs,
            kind: 'bracket',
            outcome,
            ...(outcome !== 'never_triggered' ? { r } : {}),
            verdict: outcome !== 'never_triggered' && r > 0 ? 'skip_cost' : 'skip_right',
        };
    }
    const move = declineMovePct(d, candles);
    if (move === null) return null;
    return { at: nowMs, kind: 'move', movePct: move, verdict: move >= DECLINE_MISS_PCT ? 'skip_cost' : 'skip_right' };
};

export interface DeclineGradeRun {
    attempted: number;
    graded: number;
    gaveUp: number;
}

/** Grade due skips, oldest first. Reads 5m candles from OKX, falling back to
 *  Binance (which reaches further back) when OKX does not cover the skip. */
export const gradeDueDeclines = async (user: string = getActiveUsername(), nowMs: number = Date.now()): Promise<DeclineGradeRun> => {
    const [{ listDeclines, writeDeclineGrades }, md, { resolveSignal }] = await Promise.all([
        import('../trade/declineLog'),
        import('../signals/signalMarketData'),
        import('../signals/signalResolver'),
    ]);
    const due = listDeclines(user)
        .filter(d => declineDue(d, nowMs))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
        .slice(0, MAX_DECLINE_GRADES_PER_RUN);
    const grades = new Map<string, DeclineGrade>();
    let gaveUp = 0;
    for (const d of due) {
        const at = Date.parse(d.createdAt);
        let candles: SignalCandle[] | null = null;
        const inst = md.okxInstId(d.symbol);
        if (inst) {
            const okx = await md.fetchOkxCandles(inst, '5m', 300);
            if (okx.ok && md.tapeCoversEmission(okx.candles, at)) candles = okx.candles;
        }
        if (!candles) {
            const bin = await md.fetchBinanceCandles(d.symbol, '5m', 1000);
            if (bin && md.tapeCoversEmission(bin, at)) candles = bin;
        }
        const grade = candles ? gradeDecline(d, candles, resolveSignal, nowMs) : null;
        if (grade) {
            grades.set(d.id, grade);
        } else if (nowMs - at > GIVE_UP_MS) {
            grades.set(d.id, { at: nowMs, kind: 'move', verdict: 'ungradable', reason: 'the tape no longer reaches back to this skip' });
            gaveUp += 1;
        }
    }
    if (grades.size > 0 && !writeDeclineGrades(grades, user)) {
        console.warn('[DeclineGrading] grades computed but NOT saved — the decline store refused the write');
        return { attempted: due.length, graded: 0, gaveUp: 0 };
    }
    if (grades.size > 0) {
        void import('./trainingData/trainingArchive').then(m => m.syncTrainingArchive({ user })).catch(() => {});
    }
    return { attempted: due.length, graded: grades.size - gaveUp, gaveUp };
};
