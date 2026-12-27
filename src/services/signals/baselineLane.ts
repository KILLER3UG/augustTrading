/**
 * A simple fixed rule without a model, to compare August's signals with: when a 5-minute close crosses above its 20-bar
 * average, buy, with a stop 1% below, a target 2% above and 4 hours to get there.
 *
 * It is graded on the same prices in the same way as a signal. Its numbers are never tuned, or it would stop being a fair
 * comparison. It only buys.
 */

import { resolveSignal, SIGNAL_BAR_MS, type SignalBracket, type SignalCandle } from './signalResolver';
import { nanSeries, smaSeries } from '../trade/chartIndicators';

export const BASELINE_RULE = '5m close crosses above SMA20 → long at that close · stop −1% · target +2% · 4h';
export const BASELINE_STOP_PCT = 0.01;
export const BASELINE_REWARD_PCT = 0.02;
/** 4 hours of 5-minute bars. */
export const BASELINE_HORIZON_BARS = 48;
const SMA_PERIOD = 20;
/** Fewer bars than this give no result. */
const MIN_TAPE_BARS = SMA_PERIOD + 40;

export interface BaselineLane {
    rule: string;
    /** How often the rule entered. */
    signals: number;
    /** How often the entry price was reached. */
    fills: number;
    hitRate: number | null;
    expectancyR: number | null;
}

/** The 20-bar average, NaN until there are 20 bars. */
const sma20 = (closes: readonly number[]): number[] => nanSeries(smaSeries([...closes], SMA_PERIOD));

/** Grades a rule that buys at the close of each bar in the list. Every fixed rule uses this, so rules differ only in when
 *  they enter. `outcomeRs` has one result per entry, in order. */
export const resolveLongLane = (
    rule: string,
    candles: readonly SignalCandle[],
    entryIndices: readonly number[],
): BaselineLane & { outcomeRs: number[] } => {
    let signals = 0;
    let fills = 0;
    let wins = 0;
    const outcomeRs: number[] = [];
    // Only the bars that can matter are passed on. Passing all of them would be slow for a 30-day test.
    const span = BASELINE_HORIZON_BARS + 2;
    for (const i of entryIndices) {
        const entry = candles[i]?.close;
        if (!(typeof entry === 'number' && entry > 0)) continue;
        signals += 1;
        // The trade starts with the next bar, so the bar that gave the signal cannot grade it.
        const emittedAt = candles[i].time + SIGNAL_BAR_MS - 1;
        const bracket: SignalBracket = {
            direction: 'long',
            entry,
            stop: entry * (1 - BASELINE_STOP_PCT),
            target: entry * (1 + BASELINE_REWARD_PCT),
            emittedAt,
            expiresAt: emittedAt + BASELINE_HORIZON_BARS * SIGNAL_BAR_MS,
        };
        const draft = resolveSignal(bracket, candles.slice(i, i + span), [], bracket.expiresAt);
        if (!draft || draft.status === 'never_triggered') continue;
        fills += 1;
        if (draft.status === 'won') wins += 1;
        outcomeRs.push(draft.outcomeR);
    }
    return {
        rule,
        signals,
        fills,
        hitRate: fills > 0 ? wins / fills : null,
        expectancyR: fills > 0 ? outcomeRs.reduce((a, b) => a + b, 0) / fills : null,
        outcomeRs,
    };
};

/** The bars where the 5-minute close crosses above its 20-bar average. */
export const momentumEntryIndices = (candles: readonly SignalCandle[]): number[] => {
    const closes = candles.map(c => c.close);
    const sma = sma20(closes);
    const out: number[] = [];
    for (let i = SMA_PERIOD; i < candles.length; i += 1) {
        // Only the crossing itself. Every bar above the average would count one move many times.
        if (closes[i] > sma[i] && closes[i - 1] <= sma[i - 1]) out.push(i);
    }
    return out;
};

/** The results of the fixed rule. Null when there are too few bars. */
export const momentumBaselineFor = (candles: readonly SignalCandle[]): BaselineLane | null => {
    if (candles.length < MIN_TAPE_BARS) return null;
    const lane = resolveLongLane(BASELINE_RULE, candles, momentumEntryIndices(candles));
    return { rule: lane.rule, signals: lane.signals, fills: lane.fills, hitRate: lane.hitRate, expectancyR: lane.expectancyR };
};
