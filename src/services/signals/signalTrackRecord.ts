/** How the recorded signals turned out, by coin, by group and by who made them. The model reads this before its next call. */

import type { SignalRow } from '../../types/signal';
import { getActiveUsername } from '../../utils/activeUser';
import { scoreSignals, type SignalScorecard } from './signalAccuracy';
import { calibrateByDimensions, calibrationVerdict, type CalibrationVerdict, type SignalCalibrationBucket } from './signalCalibration';
import { readSignals } from './signalLedger';

const signalsOn = (coin: string | undefined, user: string): SignalRow[] =>
    readSignals(user).filter(r => !coin || r.signal.coin === coin);

/** The results next to what the same levels would have done at any time. `thin` means too few signals to say anything. */
export const signalScorecard = (coin?: string, user: string = getActiveUsername()): SignalScorecard =>
    scoreSignals(signalsOn(coin, user));

/** Whether a higher conviction has really meant a better result. */
export const signalCalibrationFor = (coin?: string, user: string = getActiveUsername()): CalibrationVerdict =>
    calibrationVerdict(signalsOn(coin, user));

/** Results by playbook, market regime, trend agreement and whether the trader had drawings on the chart. */
export const signalDimensionsFor = (user: string = getActiveUsername(), maxBuckets = 6): SignalCalibrationBucket[] =>
    calibrateByDimensions(readSignals(user)).slice(0, maxBuckets);

/** Who made the call. Older signals have no name, and all of them came from August itself. */
export const harnessOf = (row: { signal: { harness?: string } }): string => row.signal.harness || 'desk';

export interface HarnessTrackRecord {
    harness: string;
    /** All of its signals, entered or not. */
    emitted: number;
    scorecard: SignalScorecard;
    calibration: CalibrationVerdict;
}

/** The record of August itself and of each outside agent, with the most graded first. */
export const signalTrackRecord = (
    filter: { harness?: string; coin?: string } = {},
    user: string = getActiveUsername(),
): HarnessTrackRecord[] => {
    const byHarness = new Map<string, SignalRow[]>();
    for (const row of signalsOn(filter.coin, user)) {
        const harness = harnessOf(row);
        if (filter.harness && harness !== filter.harness) continue;
        byHarness.set(harness, [...(byHarness.get(harness) ?? []), row]);
    }
    return [...byHarness]
        .map(([harness, rows]) => ({
            harness, emitted: rows.length, scorecard: scoreSignals(rows), calibration: calibrationVerdict(rows),
        }))
        .sort((a, b) => b.scorecard.fills - a.scorecard.fills || a.harness.localeCompare(b.harness));
};
