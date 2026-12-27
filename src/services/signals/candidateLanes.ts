/**
 * Two more fixed rules without a model, graded the same way as the one in `baselineLane`: buy, stop 1% below, target 2%
 * above, 4 hours to get there. They differ only in when they enter. `docs/engineering/benchmarks.md` has their results.
 * Their numbers come from `triggerCore`.
 */

import { SIGNAL_BAR_MS, type SignalCandle } from './signalResolver';
import { resolveLongLane, type BaselineLane } from './baselineLane';
import { RETEST_BAND_PCT, RETEST_WINDOW_MS, lastCompletedSession, sessionRangeFrom, type TriggerSession } from '../trade/triggerCore';

const RETEST_LANE_RULE = '4h high broken by 2 closes → retest within 0.2% → close 0.2% beyond → long · stop −1% · target +2% · 4h';
const SWEEP_LANE_RULE = 'first 5m bar above the last Asia/London/NY session high → long at its close · stop −1% · target +2% · 4h';

/** The level is set by this many bars before the break: 4 hours. */
export const RETEST_LOOKBACK_BARS = 48;
const BAND = RETEST_BAND_PCT / 100;
const WINDOW_BARS = Math.round(RETEST_WINDOW_MS / SIGNAL_BAR_MS);
const SESSIONS: readonly TriggerSession[] = ['Asia', 'London', 'NewYork'];

/** Enters when price breaks a level and comes back to it. One entry per break, and the next break waits for this one to end. */
export const retestEntryIndices = (candles: readonly SignalCandle[]): number[] => {
    const out: number[] = [];
    let i = RETEST_LOOKBACK_BARS + 1;
    while (i < candles.length) {
        const level = Math.max(...candles.slice(i - 1 - RETEST_LOOKBACK_BARS, i - 1).map(c => c.high));
        // Two closes in a row above a level that no close in the last 4 hours was above.
        if (!(candles[i - 1].close > level && candles[i].close > level)) { i += 1; continue; }
        let retested = false;
        let below = 0;
        let entered = -1;
        let j = i + 1;
        for (; j < candles.length && j <= i + WINDOW_BARS; j += 1) {
            const c = candles[j];
            below = c.close < level ? below + 1 : 0;
            if (below >= 2) break;
            if (!retested) {
                if (c.low <= level * (1 + BAND)) retested = true;
                continue;
            }
            if (c.close > level * (1 + BAND)) { entered = j; break; }
        }
        if (entered >= 0) out.push(entered);
        i = Math.max(j, i + 1) + 1;
    }
    return out;
};

/** Enters on the first bar that trades above the high of a finished session, within 24 hours after it. */
export const sweepEntryIndices = (candles: readonly SignalCandle[]): number[] => {
    if (candles.length === 0) return [];
    const seen = new Set<number>();
    const out = new Set<number>();
    const first = candles[0].time;
    const last = candles[candles.length - 1].time;
    for (const session of SESSIONS) {
        for (let t = first; t <= last; t += 24 * 3_600_000) {
            const win = lastCompletedSession(session, t + 24 * 3_600_000);
            if (seen.has(win.start) || win.end > last) continue;
            seen.add(win.start);
            const range = sessionRangeFrom(candles, win);
            if (!range) continue;
            const from = candles.findIndex(c => c.time >= win.end);
            if (from < 0) continue;
            for (let k = from; k < candles.length && candles[k].time < win.end + 24 * 3_600_000; k += 1) {
                if (candles[k].high > range.high) { out.add(k); break; }
            }
        }
    }
    return [...out].sort((a, b) => a - b);
};

export const retestLaneFor = (candles: readonly SignalCandle[]): BaselineLane & { outcomeRs: number[] } =>
    resolveLongLane(RETEST_LANE_RULE, candles, retestEntryIndices(candles));

export const sweepLaneFor = (candles: readonly SignalCandle[]): BaselineLane & { outcomeRs: number[] } =>
    resolveLongLane(SWEEP_LANE_RULE, candles, sweepEntryIndices(candles));
