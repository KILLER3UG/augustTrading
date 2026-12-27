/**
 * Works out what each skipped trade would have done, 12 hours later.
 *
 * A skip with an entry, stop and target is graded like a real signal. One with only a direction is graded by how far
 * price moved. Code does the grading, the model only reads it.
 */

import { getActiveUsername } from '../../utils/activeUser';
import type { DeclineGrade, DeclineRecord } from '../trade/declineLog';
import type { SignalCandle } from '../signals/signalResolver';

export const DECLINE_WINDOW_MS = 12 * 60 * 60 * 1000;
/** Without levels, a move this big in percent means the skip cost something. */
export const DECLINE_MISS_PCT = 1;
/** After this, a skip without candles is marked as not gradable. */
export const GIVE_UP_MS = 4 * 24 * 60 * 60 * 1000;
export const MAX_DECLINE_GRADES_PER_RUN = 8;

const BAR_MS = 5 * 60 * 1000;

export const declineDue = (d: DeclineRecord, nowMs: number): boolean => {
    if (d.grade) return false;
    const at = Date.parse(d.createdAt);
    return Number.isFinite(at) && nowMs >= at + DECLINE_WINDOW_MS;
};

/** Null when the skip has no full set of levels, or its stop is on the wrong side. */
export const declineBracket = (d: DeclineRecord): { direction: 'long' | 'short'; entry: number; stop: number; target: number } | null => {
    if (d.direction !== 'Long' && d.direction !== 'Short') return null;
    const target = d.takeProfits?.[0];
    if (!(d.entry && d.stopLoss && target)) return null;
    const direction = d.direction === 'Long' ? 'long' : 'short';
    if (direction === 'long' && !(d.stopLoss < d.entry && target > d.entry)) return null;
    if (direction === 'short' && !(d.stopLoss > d.entry && target < d.entry)) return null;
    return { direction, entry: d.entry, stop: d.stopLoss, target };
};

/** The move in the skipped direction, in percent, from the skip to 12 hours later. */
export const declineMovePct = (d: DeclineRecord, candles: readonly SignalCandle[]): number | null => {
    if (d.direction !== 'Long' && d.direction !== 'Short') return null;
    const at = Date.parse(d.createdAt);
    const start = candles.find(c => c.time >= at - BAR_MS);
    const endAt = at + DECLINE_WINDOW_MS;
    // The last closed candle must reach within half an hour of the end, or the data stops too early to judge.
    const end = [...candles].reverse().find(c => c.time + BAR_MS <= endAt);
    if (!start || !end || end.time < at || end.time + BAR_MS < endAt - 30 * 60 * 1000 || !(start.open > 0)) return null;
    const raw = ((end.close - start.open) / start.open) * 100;
    return Math.round((d.direction === 'Long' ? raw : -raw) * 1000) / 1000;
};

type Resolve = (typeof import('../signals/signalResolver'))['resolveSignal'];

/** Null when the candles don't settle it yet. */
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

/** Oldest first, a few per run. Candles come from OKX, or from Binance, which goes further back. */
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
