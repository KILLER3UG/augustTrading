/** Each study against values worked out by hand or by a second, plain copy of the published formula. */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as ta from '../src/services/analysis/taLibrary';
import type { Kline } from '../src/services/analysis/MarketDataService';

const HOUR = 3_600_000;

const bar = (i: number, open: number, high: number, low: number, close: number, volume = 10, step = HOUR): Kline =>
    ({ time: 1_700_000_000_000 + i * step, open, high, low, close, volume });

const wave = (n: number, scale = 1, step = HOUR): Kline[] => {
    let close = 100;
    return Array.from({ length: n }, (_, i) => {
        const open = close;
        close = 100 + 6 * Math.sin(i / 5) + 3 * Math.sin(i / 1.7) + i * 0.05;
        return bar(i, open * scale, (Math.max(open, close) + 0.4) * scale, (Math.min(open, close) - 0.3) * scale, close * scale, 50 + 30 * Math.sin(i), step);
    });
};

const near = (got: number, want: number, within: number): void =>
    assert.ok(Math.abs(got - want) <= within, `got ${got}, want ${want}`);

const volatilityOf = (bars: Kline[]) => ta.TA_STUDIES.volatility.run(bars) as Record<string, number>;

test('volatility is scaled to a year by the length of the candles', () => {
    assert.equal(volatilityOf(wave(60)).historicalVolatilityAnnualization, 8760);
    assert.equal(volatilityOf(wave(60, 1, 24 * HOUR)).historicalVolatilityAnnualization, 365);
    const inSeconds = wave(60).map(b => ({ ...b, time: b.time / 1000 }));
    assert.equal(volatilityOf(inSeconds).historicalVolatilityAnnualization, 8760);
});

test('Connors RSI averages the RSI, the RSI of the streak and the rank of the newest change', () => {
    for (let n = 120; n < 220; n++) {
        const value = ta.connorsRsi(wave(n));
        assert.ok(value >= 0 && value <= 100, `${n}: ${value}`);
    }
    // Rising all the way: both RSIs read 100. Each percent gain is smaller than the last, so the rank is 0.
    const rising = Array.from({ length: 130 }, (_, i) => bar(i, 100 + i, 101 + i, 99 + i, 100 + i));
    near(ta.connorsRsi(rising), 200 / 3, 0.01);
});

test('the Mass Index sits at 25 while the bars keep one height, and rises when they widen', () => {
    const even = Array.from({ length: 60 }, (_, i) => bar(i, 100, 102, 98, 100));
    assert.equal(ta.massIndex(even), 25);
    const widening = even.map((b, i) => (i < 50 ? b : { ...b, high: 102 + (i - 49) * 2 }));
    assert.ok(ta.massIndex(widening) > 26);
});

test('SMI is 0 in the middle of the range and near 100 at the top', () => {
    assert.equal(ta.smi(Array.from({ length: 40 }, (_, i) => bar(i, 100, 102, 98, 100))), 0);
    near(ta.smi(Array.from({ length: 40 }, (_, i) => bar(i, 100, 102, 98, 101.9))), 95, 0.01);
});

test('Fisher stretches the extremes and stays finite', () => {
    const { value, trigger } = ta.fisherTransform(Array.from({ length: 60 }, (_, i) => bar(i, 100 + i, 101 + i, 99 + i, 100 + i)));
    assert.ok(value > 3 && value < 8 && trigger < value + 1, `${value} ${trigger}`);
});

test('Relative Vigor is the body as a share of the height', () => {
    near(ta.relativeVigor(Array.from({ length: 20 }, (_, i) => bar(i, 100, 104, 96, 102))), 0.25, 1e-9);
    near(ta.relativeVigor(Array.from({ length: 20 }, (_, i) => bar(i, 102, 104, 96, 100))), -0.25, 1e-9);
});

test('Relative Volatility is 100 when every close rises and 0 when every close falls', () => {
    const line = (step: number) => Array.from({ length: 60 }, (_, i) => bar(i, 500, 600, 400, 500 + step * i));
    assert.equal(ta.relativeVolatilityIndex(line(1)), 100);
    assert.equal(ta.relativeVolatilityIndex(line(-1)), 0);
});

test('the Schaff Trend Cycle stays in 0 to 100 and moves with the cycle', () => {
    const seen = Array.from({ length: 80 }, (_, i) => ta.schaffTrendCycle(wave(170 + i)));
    assert.ok(seen.every(v => v >= 0 && v <= 100));
    assert.ok(Math.max(...seen) > 90 && Math.min(...seen) < 10);
});

test('the Ulcer Index forgets a high older than its period', () => {
    const bars = Array.from({ length: 60 }, (_, i) => bar(i, 100, 101, 99, i === 0 ? 1000 : 100));
    assert.equal(ta.ulcerIndex(bars), 0);
});

test('Klinger is negative while volume sits on falling bars, also when they close at the low', () => {
    const falling = Array.from({ length: 80 }, (_, i) => bar(i, 200 - i, 201 - i, 199 - i, 199 - i, i < 60 ? 10 : 100));
    assert.ok(ta.klingerOscillator(falling) < 0);
});

test('Volume Flow counts the bars that clearly rose, and caps a spike', () => {
    const up = Array.from({ length: 230 }, (_, i) => bar(i, 100 + i, 101 + i, 99 + i, 100 + i));
    assert.equal(ta.volumeFlowIndicator(up), 100);
    assert.ok(ta.volumeFlowIndicator(up.map((b, i) => (i === 225 ? { ...b, volume: 1e9 } : b))) < 103);
    assert.equal(ta.volumeFlowIndicator(up.slice(0, 150)), 0);
});

test('ZLEMA follows a steady trend without lag', () => {
    near(ta.zlema(Array.from({ length: 120 }, (_, i) => bar(i, 100 + i, 101 + i, 99 + i, 100 + i)), 20), 219, 0.5);
});

test('VIDYA in a one-way market is a plain EMA', () => {
    const rising = Array.from({ length: 400 }, (_, i) => bar(i, 100 + i, 101 + i, 99 + i, 100 + i));
    near(ta.vidya(rising, 20), 499 - 9.5, 0.01);
});

test('the Chande Kroll stops lie an ATR inside the range', () => {
    const flat = Array.from({ length: 40 }, (_, i) => bar(i, 100, 102, 98, 100));
    assert.deepEqual(ta.chandeKrollStop(flat), { shortStop: 98, longStop: 102 });
});

test('the Alligator uses smoothed averages of the bar middles', () => {
    const { jaw, teeth, lips, jawLeading } = ta.alligator(Array.from({ length: 300 }, (_, i) => bar(i, 100 + i, 102 + i, 100 + i, 102 + i)));
    // On a steady climb a smoothed average trails by one less than its period.
    near(lips, 400 - 3 - 4, 0.01);
    near(teeth, 400 - 5 - 7, 0.01);
    near(jaw, 400 - 8 - 12, 0.01);
    assert.equal(jawLeading, true);
});

test('ZigZag marks the turn itself, however far the price ran before it', () => {
    const at = (closes: number[]) => ta.zigzag(closes.map((c, i) => bar(i, c, c, c, c)), 5);
    assert.deepEqual(at([100, 120, 150, 200, 190, 185]), { point: { index: 3, price: 200 }, label: 'high', confirmed: true });
    assert.deepEqual(at([100, 120, 150, 200, 190, 185, 150, 170]), { point: { index: 6, price: 150 }, label: 'low', confirmed: true });
    assert.equal(at([100, 99, 98, 90, 80]).confirmed, false);
});

test('a Williams fractal needs two bars on each side', () => {
    const highs = [10, 11, 15, 12, 11, 11];
    assert.deepEqual(ta.williamsFractal(highs.map((h, i) => bar(i, 5, h, 5, 6))), { type: 'bearish', index: 2 });
});

test('studies without a unit read the same on a coin priced a million times lower', () => {
    const [normal, tiny] = [wave(240), wave(240, 1e-6)].map(bars => [
        ta.ultimateOscillator(bars), ta.smi(bars), ta.connorsRsi(bars), ta.relativeVigor(bars), ta.relativeVolatilityIndex(bars),
        ta.massIndex(bars), ta.schaffTrendCycle(bars), ta.volumeFlowIndicator(bars), ta.fisherTransform(bars).value,
    ]);
    normal.forEach((v, i) => near(tiny[i], v, 0.02));
});
