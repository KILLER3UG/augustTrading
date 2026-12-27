/** What the trader does after a loss: how long losing runs get, and how fast the same coin is traded again. */
import { roundTo2, roundTo4 } from './rounding';
import type { AutopsyRow } from './autopsyRows';

const REVENGE_WINDOW_MS = 30 * 60_000;

/** A trade opened soon after a losing one on the same coin. */
export interface RevengeCluster {
    priorId: string;
    reentryId: string;
    symbol: string;
    gapMinutes: number;
    priorOutcomeR: number;
    reentryOutcomeR: number;
}

export interface LossBehavior {
    revengeClusters: RevengeCluster[];
    maxLossStreak: number;
    postLossSample: number;
    /** The average result of the trades that came right after a loss. */
    postLossExpectancyR: number | null;
}

/** Expects the rows in the order they closed. */
export const readLossBehavior = (rows: readonly AutopsyRow[]): LossBehavior => {
    const revengeClusters: RevengeCluster[] = [];
    // Kept per coin, so a trade on another coin in between does not hide a re-entry.
    const lastLossBySymbol = new Map<string, AutopsyRow>();
    const postLossOutcomes: number[] = [];
    let maxLossStreak = 0;
    let curStreak = 0;

    for (let i = 0; i < rows.length; i += 1) {
        const cur = rows[i];
        if (cur.outcomeR <= 0) {
            curStreak += 1;
            if (curStreak > maxLossStreak) maxLossStreak = curStreak;
        } else {
            curStreak = 0;
        }
        if (i > 0 && rows[i - 1].outcomeR <= 0) {
            postLossOutcomes.push(cur.outcomeR);
        }
        const priorLoss = lastLossBySymbol.get(cur.symbol);
        if (priorLoss) {
            const gapMs = cur.openedAtMs - priorLoss.closedAtMs;
            if (gapMs >= 0 && gapMs <= REVENGE_WINDOW_MS) {
                revengeClusters.push({
                    priorId: priorLoss.id,
                    reentryId: cur.id,
                    symbol: cur.symbol,
                    gapMinutes: roundTo2(gapMs / 60_000),
                    priorOutcomeR: roundTo4(priorLoss.outcomeR),
                    reentryOutcomeR: roundTo4(cur.outcomeR),
                });
            }
        }
        if (cur.outcomeR <= 0) {
            lastLossBySymbol.set(cur.symbol, cur);
        } else {
            lastLossBySymbol.delete(cur.symbol);
        }
    }

    const postLossExpectancyR = postLossOutcomes.length > 0
        ? roundTo4(postLossOutcomes.reduce((s, v) => s + v, 0) / postLossOutcomes.length)
        : null;

    return { revengeClusters, maxLossStreak, postLossSample: postLossOutcomes.length, postLossExpectancyR };
};
