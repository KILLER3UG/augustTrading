/**
 * D2 (O-150): every EMA in the app is seeded like the chart's — the SMA of
 * the first `period` values — so the projection cone, the TA library and the
 * chart legend read the same average off the same tape.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const ci = await import('../src/services/trade/chartIndicators');
const ta = await import('../src/services/analysis/taLibrary');
const pp = await import('../src/services/trade/priceProjection');

const ramp = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i / 7) * 5 + i * 0.1);
const bars = ramp.map((close, i) => ({ time: i * 3_600_000, open: close - 0.2, high: close + 0.5, low: close - 0.5, close, volume: 10 }));

test('taLibrary.emaOf is the chart EMA, value for value, NaN in the warm-up', () => {
    const lib = ta.emaOf(ramp, 20);
    const chart = ci.emaSeries(ramp, 20);
    for (let i = 0; i < ramp.length; i += 1) {
        if (chart[i] === null) assert.ok(Number.isNaN(lib[i]), `bar ${i} should still be warming up`);
        else assert.ok(Math.abs(lib[i] - (chart[i] as number)) < 1e-9, `bar ${i}: ${lib[i]} vs ${chart[i]}`);
    }
});

test('composed studies warm up after the inner pass and never return NaN', () => {
    // DEMA(20) needs 39 bars; under that it reads 0, never NaN.
    assert.equal(ta.dema(bars.slice(0, 30) as never, 20), 0);
    assert.ok(Number.isFinite(ta.dema(bars as never, 20)) && ta.dema(bars as never, 20) !== 0);
    assert.equal(ta.tema(bars.slice(0, 50) as never, 20), 0);
    assert.ok(Number.isFinite(ta.tema(bars as never, 20)) && ta.tema(bars as never, 20) !== 0);
    assert.ok(Number.isFinite(ta.zlema(bars.slice(0, 22) as never, 20)));
    assert.ok(Number.isFinite(ta.ppo(bars as never)));
    assert.ok(Number.isFinite(ta.tsi(bars as never)));
    // DEMA's EMA-of-EMA is the chart's composed EMA (the one TSI uses).
    const e1 = ci.emaSeries(ramp, 20);
    const e2 = ci.emaFromSeries(e1, 20);
    const want = 2 * (ci.lastOf(e1) as number) - (ci.lastOf(e2) as number);
    assert.ok(Math.abs(ta.dema(bars as never, 20) - want) < 0.01, `${ta.dema(bars as never, 20)} vs ${want}`);
});

test('the projection cone reads its trend off the chart EMA', () => {
    const p = pp.projectPrices(bars, 12);
    assert.ok(['up', 'down', 'range'].includes(p.trend));
    // A 20-candle tape (the minimum) still projects: drift needs no warm-up history.
    const short = pp.projectPrices(bars.slice(0, pp.PROJECTION_MIN_CANDLES), 6);
    assert.equal(short.trend.length > 0, true);
    for (const x of [...short.base, ...short.bull, ...short.bear]) assert.ok(Number.isFinite(x));
});
