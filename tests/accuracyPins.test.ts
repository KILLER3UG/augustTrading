/**
 * Accuracy pins:
 *  - O-115: provider ranking is on a SHRUNK win rate; one trade can neither
 *    brand a provider the worst nor the best, and a spread the 95 % intervals
 *    cannot separate never tells the arbiter to favour or distrust a seat.
 *  - O-16/O-18: the confidence word and the probability come from ONE ladder —
 *    every word's anchor probability maps back to the same word.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) {
    const backing = new Map<string, string>();
    g.localStorage = {
        getItem: (k: string) => (backing.has(k) ? backing.get(k) as string : null),
        setItem: (k: string, v: string) => { backing.set(k, String(v)); },
        removeItem: (k: string) => { backing.delete(k); },
        clear: () => backing.clear(),
        key: (i: number) => Array.from(backing.keys())[i] ?? null,
        get length() { return backing.size; },
    };
}
if (!g.window) {
    g.window = {
        setTimeout, clearTimeout, setInterval, clearInterval,
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
    };
}

const perf = await import('../src/services/backtesting/ModelPerformanceService');
const ladder = await import('../src/utils/confidenceLadder');
const proposed = await import('../src/services/trade/proposedTrade');

test('O-115: one trade moves a provider about five points from even, not to 0 % or 100 %', () => {
    const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
    assert.ok(near(perf.shrunkWinRate(0, 1), 45.45), 'one loss ≈ 45 %, not 0 %');
    assert.ok(near(perf.shrunkWinRate(100, 1), 54.55), 'one win ≈ 55 %, not 100 %');
    assert.equal(perf.shrunkWinRate(0, 0), 50, 'no trades is even, not the worst');
    assert.ok(Math.abs(perf.shrunkWinRate(70, 100) - 68.18) < 0.01, 'a real sample keeps most of its rate');
});

test('O-115: a one-trade provider is unranked, and an inseparable spread is not called a difference', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ids = ['zz-one', 'zz-good', 'zz-weak'] as any[];
    perf.generateWeightedVotingContext(ids); // creates the entries in the cache
    const data = perf.loadPerformanceData() as Record<string, { overallStats: { total: number; winRate: number } }>;
    data['zz-one'].overallStats = { ...data['zz-one'].overallStats, total: 1, winRate: 0 };
    data['zz-good'].overallStats = { ...data['zz-good'].overallStats, total: 20, winRate: 60 };
    data['zz-weak'].overallStats = { ...data['zz-weak'].overallStats, total: 20, winRate: 40 };
    const text = perf.generateWeightedVotingContext(ids);
    assert.match(text, /1\. \*\*ZZ-GOOD\*\*/, text);
    assert.match(text, /Unranked[^\n]*ZZ-ONE \(1\)/, 'one trade is listed as unranked, not as the worst');
    assert.doesNotMatch(text, /ZZ-ONE[^\n]*0\.0%/, 'no 0 % brand for a single loss');
    assert.doesNotMatch(text, /Strong differentiation|Favor ZZ-GOOD/, '60 % vs 40 % over 20 trades each is inside the noise');
    assert.match(text, /Similar accuracy levels/);
});

test('O-16/O-18: every confidence word anchors inside its own band of the one ladder', () => {
    for (const word of ['High', 'Medium', 'Low'] as const) {
        const p = proposed.probabilityForConfidence(word);
        assert.equal(ladder.probabilityToConfidence(p), word, `${word} anchors at ${p}`);
    }
    assert.equal(ladder.probabilityToConfidence(58), 'Medium', 'the stored "Low / 58 %" row could not be derived today');
    assert.equal(ladder.probabilityToConfidence(ladder.CONFIDENCE_LADDER.medium - 1), 'Low');
});

test('O-08: the desk is compared to the fixed rule call by call, and the verdict waits for an interval', async () => {
    const acc = await import('../src/services/signals/signalAccuracy');
    const row = (model: number, rule: number) => ({
        status: model > 0 ? 'won' : 'lost',
        resolution: { outcomeR: model, base: { ruleExpectancyR: rule } },
    }) as unknown as import('../src/types/signal').SignalRow;
    const thin = acc.compareToRule(Array.from({ length: 5 }, () => row(1, 0)));
    assert.equal(thin.verdict, 'thin');
    assert.equal(thin.ci, null, 'no interval under the pair floor');
    const beats = acc.compareToRule(Array.from({ length: 30 }, (_, i) => row(i % 3 === 0 ? -1 : 1.5, 0.1)));
    assert.equal(beats.verdict, 'beats_rule', JSON.stringify(beats));
    const noise = acc.compareToRule(Array.from({ length: 30 }, (_, i) => row(i % 2 === 0 ? 2 : -2, 0)));
    assert.equal(noise.verdict, 'cannot_tell');
    const loses = acc.compareToRule(Array.from({ length: 30 }, () => row(-1, 0.3)));
    assert.equal(loses.verdict, 'loses_to_rule');
    const legacy = acc.compareToRule([{ status: 'won', resolution: { outcomeR: 1, base: {} } } as unknown as import('../src/types/signal').SignalRow]);
    assert.equal(legacy.n, 0, 'a resolution without the rule R is not paired against zero');
});

test('O-150: the divergence RSI and the regime ATR are the chart’s numbers', async () => {
    const ci = await import('../src/services/trade/chartIndicators');
    const div = await import('../src/services/market/divergenceCore');
    const reg = await import('../src/services/market/regimeCore');
    let seed = 11;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    let p = 100;
    const k = Array.from({ length: 200 }, (_, i) => {
        const o = p; p *= 1 + (rnd() - 0.5) * 0.02;
        return { openTime: i, open: o, high: Math.max(o, p) * 1.002, low: Math.min(o, p) * 0.998, close: p, volume: 1 };
    }) as unknown as import('../src/types/message').Kline[];
    const closes = k.map(c => c.close);
    assert.deepEqual(div.rsiSeries(closes), ci.rsiSeries(closes));
    assert.deepEqual(
        reg.atrSeries(k),
        ci.atrSeries(k.map(c => c.high), k.map(c => c.low), closes).filter(v => v !== null),
    );
});

test('O-150: the packet the model reads carries the chart’s EMA, ATR and Bollinger', async () => {
    const ta = await import('../src/services/analysis/TechnicalAnalysisService');
    const ci = await import('../src/services/trade/chartIndicators');
    let seed = 23;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    let p = 80;
    const k = Array.from({ length: 260 }, (_, i) => {
        const o = p; p *= 1 + (rnd() - 0.5) * 0.02;
        return { time: 1e12 + i * 60_000, open: o, high: Math.max(o, p) * 1.003, low: Math.min(o, p) * 0.997, close: p, volume: 100 };
    });
    ta.clearIndicatorCache();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const got = ta.calculateIndicators(k as any) as any;
    const closes = k.map(c => c.close);
    // The packet rounds prices for the prompt; the tolerance is that rounding, not drift.
    const near = (a: number, b: number) => Math.abs(a - b) <= 1e-3 * Math.max(1, Math.abs(b));
    assert.ok(near(got.ema.ema20, ci.lastOf(ci.emaSeries(closes, 20))!), 'EMA20');
    assert.ok(near(got.ema.ema200, ci.lastOf(ci.emaSeries(closes, 200))!), 'EMA200');
    assert.ok(near(got.atr, ci.atrOf(k.map(c => c.high), k.map(c => c.low), closes, 14)!), 'ATR14');
    assert.ok(near(got.rsi.rsi14, ci.lastOf(ci.rsiSeries(closes, 14))!), 'RSI14 is the chart’s');
});
