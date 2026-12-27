/**
 * How well the trader keeps to their own rules, from the trade log: rules kept or broken, what each mistake cost,
 * trades after the first loss of a day, and winning days that ended in a loss.
 */

import { phtDayKey } from './timezone';
import { LoggedTrade } from '../types/trade';
import { TradeOutcome } from '../types/enums';
import { rowPnlUsd } from '../services/validation/SessionGuardService';
import { parsePrice } from './analysisUtils';

interface DisciplineRow {
    label: string;
    n: number;
    winRate: number;
    profitFactor: number;
    avgR: number | null;
    totalPnlUsd: number;
}

interface MistakeCostRow {
    tag: string;
    n: number;
    totalPnlUsd: number;
}

interface DisciplineAnalytics {
    adherence: { followed: DisciplineRow; broken: DisciplineRow };
    /** Most expensive first. */
    mistakeCost: MistakeCostRow[];
    /** Trades of a day before and after its first loss. */
    afterFirstRed: { after: DisciplineRow; before: DisciplineRow };
    /** Days that were in profit and ended in a loss. */
    giveback: { days: number; dayPnls: number[] };
    rSample: number;
    avgR: number | null;
    /** `n` counts the trades with a measured worst move. `capture` needs more data, so it has its own count. */
    excursion: {
        n: number;
        meanMaePct: number | null;
        captureN: number;
        meanCapturePct: number | null;
    };
}

/**
 * How much of the best move the trade kept, in percent. Null when one side wasn't measured. Not limited to 100, because
 * more than that means the two measurements disagree.
 */
export const captureEfficiencyPct = (t: LoggedTrade): number | null => {
    const best = t.maxFavorableExcursion;
    const realized = t.pnlPercent;
    if (typeof best !== 'number' || !Number.isFinite(best) || best <= 0) return null;
    if (typeof realized !== 'number' || !Number.isFinite(realized)) return null;
    return Math.round(Math.max(0, (realized / best) * 100) * 10) / 10;
};

const isClosed = (t: LoggedTrade): boolean =>
    t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS;

/** The session guard uses the same conversion. */
const pnlUsd = (t: LoggedTrade): number => rowPnlUsd(t, 10_000, 1);

const emptyRow = (label: string): DisciplineRow => ({
    label, n: 0, winRate: 0, profitFactor: 0, avgR: null, totalPnlUsd: 0,
});

const buildRow = (label: string, trades: LoggedTrade[]): DisciplineRow => {
    const closed = trades.filter(isClosed);
    if (closed.length === 0) return emptyRow(label);
    const wins = closed.filter(t => t.outcome === TradeOutcome.WIN);
    const losses = closed.filter(t => t.outcome === TradeOutcome.LOSS);
    const grossWin = wins.reduce((s, t) => s + pnlUsd(t), 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + pnlUsd(t), 0));
    const rs = closed.map(effectiveRMultiple).filter((r): r is number => r !== undefined);
    return {
        label,
        n: closed.length,
        winRate: (wins.length / closed.length) * 100,
        profitFactor: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : 0),
        avgR: rs.length > 0 ? rs.reduce((s, r) => s + r, 0) / rs.length : null,
        totalPnlUsd: closed.reduce((s, t) => s + pnlUsd(t), 0),
    };
};

/** The day in the Philippines. A UTC day would split an evening of trading in two. */
const dayKey = (ts: string | undefined): string | null => {
    if (!ts) return null;
    const t = Date.parse(ts);
    return Number.isFinite(t) ? phtDayKey(t) || null : null;
};

export const buildDisciplineAnalytics = (trades: LoggedTrade[]): DisciplineAnalytics => {
    const followed = trades.filter(t => t.followedPlan === true);
    const broken = trades.filter(t => t.followedPlan === false);

    const tagPnl = new Map<string, { n: number; pnl: number }>();
    for (const t of trades) {
        for (const tag of t.mistakeTags ?? []) {
            const cur = tagPnl.get(tag) ?? { n: 0, pnl: 0 };
            cur.n += 1;
            cur.pnl += pnlUsd(t);
            tagPnl.set(tag, cur);
        }
    }
    const mistakeCost: MistakeCostRow[] = [...tagPnl.entries()]
        .map(([tag, v]) => ({ tag, n: v.n, totalPnlUsd: v.pnl }))
        .sort((a, b) => a.totalPnlUsd - b.totalPnlUsd);

    // A day without a loss counts as before.
    const after: LoggedTrade[] = [];
    const before: LoggedTrade[] = [];
    const byDay = new Map<string, LoggedTrade[]>();
    for (const t of trades) {
        const key = dayKey(t.timestamp);
        if (!key) continue;
        byDay.set(key, [...(byDay.get(key) ?? []), t]);
    }
    for (const dayTrades of byDay.values()) {
        const ordered = [...dayTrades].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
        let redSeen = false;
        for (const t of ordered) {
            if (redSeen) after.push(t);
            else before.push(t);
            if (t.outcome === TradeOutcome.LOSS) redSeen = true;
        }
    }

    const givebackDays: number[] = [];
    for (const dayTrades of byDay.values()) {
        const ordered = [...dayTrades].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
        let running = 0;
        let peaked = false;
        for (const t of ordered) {
            if (!isClosed(t)) continue;
            running += pnlUsd(t);
            if (running > 0) peaked = true;
        }
        if (peaked && running < 0) givebackDays.push(running);
    }

    const rs = trades.filter(isClosed).map(effectiveRMultiple).filter((r): r is number => r !== undefined);

    // Averaged only over trades with a measurement. The others are unknown, not zero.
    const mae = trades.map(t => t.maxAdverseExcursion).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const capture = trades.map(captureEfficiencyPct).filter((v): v is number => v !== null);

    return {
        adherence: {
            followed: buildRow('Followed plan', followed),
            broken: buildRow('Broke plan', broken),
        },
        mistakeCost,
        afterFirstRed: {
            after: buildRow('After first red', after),
            before: buildRow('Before first red', before),
        },
        giveback: { days: givebackDays.length, dayPnls: givebackDays },
        rSample: rs.length,
        avgR: rs.length > 0 ? rs.reduce((s, r) => s + r, 0) / rs.length : null,
        excursion: {
            n: mae.length,
            meanMaePct: mae.length > 0 ? Math.round((mae.reduce((s, v) => s + v, 0) / mae.length) * 10) / 10 : null,
            captureN: capture.length,
            meanCapturePct: capture.length > 0
                ? Math.round((capture.reduce((s, v) => s + v, 0) / capture.length) * 10) / 10
                : null,
        },
    };
};

/**
 * A result in R. `pnlPercent` includes leverage and the distance to the stop doesn't, so the leverage is divided out.
 * Without one it counts as 1.
 */
export const computeRMultiple = (
    entry: string | undefined,
    stopLoss: string | undefined,
    pnlPercent: number | undefined,
    leverage?: number,
): number | undefined => {
    const num = (v?: string): number | undefined => {
        const n = parsePrice(v ?? '');
        return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const e = num(entry);
    const s = num(stopLoss);
    if (!e || !s || typeof pnlPercent !== 'number' || !Number.isFinite(pnlPercent)) return undefined;
    const stopMovePct = (Math.abs(e - s) / e) * 100;
    if (stopMovePct <= 0) return undefined;
    const lev = typeof leverage === 'number' && leverage > 0 ? leverage : 1;
    const r = pnlPercent / (stopMovePct * lev);
    return Number.isFinite(r) ? r : undefined;
};

/**
 * The measured R, else worked out from the entry, the stop and the result. The saved `rMultiple` is the last choice: in
 * old rows it is too high by the leverage.
 */
export const effectiveRMultiple = (t: LoggedTrade): number | undefined => {
    if (typeof t.realizedR === 'number' && Number.isFinite(t.realizedR)) return t.realizedR;
    const derived = computeRMultiple(
        t.analysis?.entryPoints?.[0]?.price,
        t.analysis?.stopLoss,
        t.pnlPercent,
        t.leverage,
    );
    if (derived !== undefined) return derived;
    return typeof t.rMultiple === 'number' && Number.isFinite(t.rMultiple) ? t.rMultiple : undefined;
};
