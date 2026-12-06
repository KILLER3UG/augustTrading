/**
 * O-163: the fixed rule lanes. The baseline and the two candidate lanes share
 * one resolution path (`baselineLane` › `resolveLongLane`); slicing the tape
 * per entry must not change a single grade, and each candidate enters where
 * its declared rule says and nowhere else.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveLongLane, momentumEntryIndices, momentumBaselineFor, BASELINE_HORIZON_BARS, BASELINE_STOP_PCT, BASELINE_REWARD_PCT } from '../src/services/signals/baselineLane';
import { retestEntryIndices, sweepEntryIndices, RETEST_LOOKBACK_BARS } from '../src/services/signals/candidateLanes';
import { resolveSignal, SIGNAL_BAR_MS, type SignalCandle } from '../src/services/signals/signalResolver';

const T0 = Date.UTC(2026, 10, 1);
const bar = (i: number, close: number, spread = 0.001): SignalCandle => ({
    time: T0 + i * SIGNAL_BAR_MS, open: close, high: close * (1 + spread), low: close * (1 - spread), close,
});

/** A deterministic wavy tape: enough crosses and swings for every lane. */
const wavy = (n: number): SignalCandle[] => Array.from({ length: n }, (_, i) =>
    bar(i, 100 * (1 + 0.02 * Math.sin(i / 9) + 0.012 * Math.sin(i / 2.3) + 0.0002 * i)));

test('slicing the tape per entry grades every entry exactly as the whole tape does', () => {
    const tape = wavy(600);
    const entries = momentumEntryIndices(tape);
    assert.ok(entries.length > 10);
    const lane = resolveLongLane('x', tape, entries);
    const whole: number[] = [];
    for (const i of entries) {
        const emittedAt = tape[i].time + SIGNAL_BAR_MS - 1;
        const entry = tape[i].close;
        const d = resolveSignal({
            direction: 'long', entry, stop: entry * (1 - BASELINE_STOP_PCT), target: entry * (1 + BASELINE_REWARD_PCT),
            emittedAt, expiresAt: emittedAt + BASELINE_HORIZON_BARS * SIGNAL_BAR_MS,
        }, tape, [], emittedAt + BASELINE_HORIZON_BARS * SIGNAL_BAR_MS);
        if (d && d.status !== 'never_triggered') whole.push(d.outcomeR);
    }
    assert.deepEqual(lane.outcomeRs, whole);
    const base = momentumBaselineFor(tape);
    assert.equal(base?.fills, whole.length);
    assert.equal(momentumBaselineFor(tape.slice(0, 30)), null, 'a short tape is not a sample');
});

test('retest: a break, a pullback to the level, then a close beyond the band enters once', () => {
    const tape: SignalCandle[] = [];
    let i = 0;
    for (; i <= RETEST_LOOKBACK_BARS + 1; i += 1) tape.push(bar(i, 100, 0.0005));   // level ≈ 100.05
    tape.push(bar(i++, 100.4, 0.0005), bar(i++, 100.5, 0.0005));                     // two closes above: armed
    tape.push(bar(i++, 100.08, 0.0005));                                             // low within 0.2%: the retest
    const entryAt = i;
    tape.push(bar(i++, 100.6, 0.0005));                                              // close > level × 1.002: entry
    for (let k = 0; k < 10; k += 1) tape.push(bar(i++, 100.6, 0.0005));
    assert.deepEqual(retestEntryIndices(tape), [entryAt]);

    const failed = tape.slice(0, entryAt - 1).concat([bar(entryAt - 1, 99.9, 0.0005), bar(entryAt, 99.8, 0.0005), bar(entryAt + 1, 100.6, 0.0005)]);
    assert.deepEqual(retestEntryIndices(failed), [], 'two closes back below drop the break');
});

test('sweep: the first bar above a completed session high enters, once per session', () => {
    // Asia is 00:00–07:00 UTC; the tape starts at 00:00 on T0's day.
    const tape: SignalCandle[] = [];
    for (let i = 0; i < 84; i += 1) tape.push(bar(i, 100, 0.001));       // Asia: high 100.1
    tape.push(bar(84, 99.9, 0.001));                                      // 07:00, below
    tape.push(bar(85, 100.2, 0.001));                                     // high 100.3 > 100.1: the sweep
    for (let i = 86; i < 100; i += 1) tape.push(bar(i, 100.4, 0.001));    // later bars above: no second entry
    assert.deepEqual(sweepEntryIndices(tape), [85]);
});
