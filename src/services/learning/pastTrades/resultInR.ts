import type { LoggedTrade } from '../../../types';
import { parsePrice } from '../../../utils/analysisUtils';
import { nearestTargetPrice } from '../../../utils/riskReward';

/** For a win when the plan has no usable target. */
const DEFAULT_WIN_R = 1.5;

/**
 * An estimate of a trade's result in R, from its planned prices. Undefined when the plan has no usable entry and stop.
 * A price the trader corrected counts first. Without one, a win ends at the target closest to the entry, as the plan card shows
 * it, and a loss at the planned stop. A loss at a stop that was moved further away is more than 1R.
 */
export const resultInR = ({ analysis, outcome, correctedTakeProfit, correctedStopLoss }: LoggedTrade): number | undefined => {
    if (!analysis) return undefined;
    const entry = parsePrice(analysis.entryPoints?.[0]?.price || '');
    const stop = parsePrice(analysis.stopLoss || '');
    if (!isFinite(entry) || !isFinite(stop) || entry === stop) return undefined;
    const risk = Math.abs(entry - stop);

    if (outcome === 'WIN') {
        const corrected = parsePrice(correctedTakeProfit || '');
        const exit = isFinite(corrected) && corrected !== entry
            ? corrected
            : nearestTargetPrice(entry, (analysis.takeProfit ?? []).map(t => parsePrice(t?.price ?? '')));
        return exit === null ? DEFAULT_WIN_R : +(Math.abs(exit - entry) / risk).toFixed(2);
    }
    if (outcome === 'LOSS') {
        const usedStop = parsePrice(correctedStopLoss || analysis.stopLoss || '');
        return isFinite(usedStop) && usedStop !== entry ? -Math.abs(entry - usedStop) / risk : -1;
    }
    return 0;
};
