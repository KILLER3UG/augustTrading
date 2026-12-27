/** Grades how a trade was taken apart from how it ended: a good trade can lose, and a bad one can win. */

import { TradeOutcome } from '../../../types/enums';
import type { LoggedTrade } from '../../../types/trade';
import { parsePrice } from '../../../utils/parsePrice';

export type ReviewQuadrant =
    | 'good_call_good_luck'
    | 'good_call_bad_luck'
    | 'bad_call_good_luck'
    | 'bad_call_bad_luck';

export const QUADRANT_LABELS: Record<ReviewQuadrant, string> = {
    good_call_good_luck: 'good call, good luck',
    good_call_bad_luck: 'good call, bad luck',
    bad_call_good_luck: 'bad call, good luck',
    bad_call_bad_luck: 'bad call, bad luck',
};

const MIN_PLANNED_RR = 1.2;
const UNDISCIPLINED = /(fomo|revenge|over[\s-]?leverag\w*|chased|chasing|moved[\s_-]?(?:stop|sl))/i;

/** The price in a plan field, or undefined when it holds none. An imported trade can hold a number there. */
export const priceIn = (field: string | number | undefined): number | undefined => {
    const price = typeof field === 'string' ? parsePrice(field) : field ?? NaN;
    return Number.isFinite(price) ? price : undefined;
};

/** The planned R:R: the one saved with the plan, or else from its first entry, stop and first target. */
export const plannedRr = (analysis: LoggedTrade['analysis'] | undefined): number | undefined => {
    if (typeof analysis?.rrRatio === 'number' && Number.isFinite(analysis.rrRatio)) return analysis.rrRatio;
    const entry = priceIn(analysis?.entryPoints?.[0]?.price);
    const stop = priceIn(analysis?.stopLoss);
    const target = priceIn(analysis?.takeProfit?.[0]?.price);
    if (entry === undefined || stop === undefined || target === undefined) return undefined;
    return entry === stop || entry === target ? undefined : Math.abs(target - entry) / Math.abs(entry - stop);
};

/** Whether the trade was taken well. Every check must pass, and each one that fails gives a reason. */
export const evaluateProcessQuality = (trade: LoggedTrade): { goodProcess: boolean; reasons: string[] } => {
    const { analysis, followedPlan, mistakeTags, emotionalState, rootCauseClass } = trade;
    const reasons: string[] = [];
    if (followedPlan === false) reasons.push('Trade did not follow the published plan.');
    if (!String(analysis?.stopLoss ?? '').trim()) reasons.push('No defined stop loss at entry.');
    if (!analysis?.takeProfit?.length) reasons.push('No defined take profit at entry.');

    const rr = plannedRr(analysis);
    if (rr === undefined) {
        reasons.push('Planned R:R is unknown at entry (no stamped ratio and no usable entry/stop/target levels).');
    } else if (rr < MIN_PLANNED_RR) {
        reasons.push(`Planned R:R ${rr.toFixed(2)} is below the ${MIN_PLANNED_RR.toFixed(1)} floor.`);
    }
    const refusal = analysis?.gate?.refusal;
    if (refusal !== undefined) reasons.push(`The gate refused this plan at entry: ${refusal}`);

    const mood = [mistakeTags?.join(' ') ?? '', emotionalState ?? '', rootCauseClass ?? ''].join(' ');
    if (UNDISCIPLINED.test(mood)) reasons.push(`Undisciplined marker present at entry: ${mood.trim()}`);
    return { goodProcess: reasons.length === 0, reasons };
};

export const classifyTradeQuadrant = (trade: LoggedTrade): ReviewQuadrant =>
    `${evaluateProcessQuality(trade).goodProcess ? 'good' : 'bad'}_call_${trade.outcome === TradeOutcome.WIN ? 'good' : 'bad'}_luck`;
