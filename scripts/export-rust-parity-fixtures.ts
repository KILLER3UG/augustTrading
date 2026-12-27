/**
 * Golden parity fixtures for the Rust port (Phase 2).
 *
 * Runs the REAL TypeScript modules on deterministic inputs and writes compact
 * JSON to crates/august-core/tests/fixtures/. The Rust builders port each
 * module and assert against these files, so a port that drifts fails
 * `cargo test --workspace` instead of silently disagreeing with the desk.
 *
 * Offline and deterministic: no network, no Date.now, no Math.random. Every
 * `now`/timestamp is a literal. Re-run with:
 *   npx tsx scripts/export-rust-parity-fixtures.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installStorageShim, installWindowShim, installDocumentShim } from '../tests/helpers/testEnvironment';

installStorageShim();
installWindowShim({ timers: true, forwardTimerArgs: true, intervals: true });
installDocumentShim();

import * as rr from '../src/utils/riskReward';
import * as ci from '../src/services/trade/chartIndicators';
import * as ta from '../src/services/analysis/taLibrary';
import * as sig from '../src/services/signals/signalResolver';
import * as acc from '../src/services/signals/signalAccuracy';
import * as lane from '../src/services/signals/baselineLane';
import * as tm from '../src/services/market/tradeMathCore';
import * as der from '../src/services/market/derivativesCore';
import * as vp from '../src/services/market/volumeProfileCore';
import * as replay from '../src/services/market/setupReplayCore';
import * as paperCore from '../src/services/paper/paperCore';
import * as paperSizing from '../src/services/paper/paperSizing';
import * as paperFunding from '../src/services/paper/paperFundingCharge';
import * as paperTick from '../src/services/paper/paperTick';
import * as csv from '../src/services/tracking/csvFillImportCore';
import * as pe from '../src/services/tracking/paperExecution';
import { caseSimilarity, similarCases } from '../src/services/learning/caseBook/similarCases';
import { situationTable } from '../src/services/learning/caseBook/situationTable';
import { coinOf, normaliseRegime } from '../src/services/learning/caseBook/tradeCase';
import * as dr from '../src/services/learning/deskReview/gradeDeskRules';
import { selectFailureEpisodes } from '../src/services/learning/turnRecall/recallFailures';
import { selectPreTurnMemories } from '../src/services/learning/turnRecall/recallMemories';
import * as oe from '../src/services/backtesting/outcomeEngine';
import * as cw from '../src/utils/contextWindow';
import * as tac from '../src/services/analysis/toolArgCoercionCore';
import * as smc from '../src/utils/smcStructure';
import * as swing from '../src/services/market/swingStructureCore';
import { smcExpected } from '../tests/helpers/smcExpected';

const OUT = join('crates', 'august-core', 'tests', 'fixtures');
mkdirSync(OUT, { recursive: true });

type Case = { name: string; input?: unknown; expected: unknown };

const write = (file: string, cases: Case[]): void => {
    writeFileSync(join(OUT, file), JSON.stringify({ version: 1, cases }, null, 1) + '\n');
    console.log(`${file}: ${cases.length} cases`);
};

// ─── shared deterministic tape ──────────────────────────────────────────────
const T0 = 2_000_000_000_000;
const BAR = 300_000;
const kline = (time: number, open: number, high: number, low: number, close: number, volume = 10) =>
    ({ time, open, high, low, close, volume });
const waveBars = (n: number): any[] => Array.from({ length: n }, (_, i) => {
    const close = 100 + i + Math.sin(i / 3) * 2;
    return kline(i * 3_600_000, close - 0.5, close + 1, close - 1, close, 10);
});

// ─── indicators: riskReward ────────────────────────────────────────────────
write('risk_reward.json', [
    { name: 'nearest-target-wins', input: { entry: 100, stop: 95, takeProfits: [120, 108] }, expected: rr.plannedRiskReward({ entry: 100, stopLoss: 95, takeProfits: [120, 108] }) },
    { name: 'tie-keeps-first', input: { entry: 100, takeProfits: [110, 90] }, expected: rr.nearestTargetPrice(100, [110, 90]) },
    { name: 'targets-by-distance', input: { entry: 100, takeProfits: [120, 90, -5, 90] }, expected: rr.targetsByDistance(100, [120, 90, -5, 90]) },
    { name: 'inverted-long-is-refused', input: { entry: 100, stopLoss: 105, takeProfits: [110], direction: 'Long' }, expected: rr.plannedRiskRewardSigned({ entry: 100, stopLoss: 105, takeProfits: [110], direction: 'Long' }) },
    { name: 'short-with-nonpositive-target', input: { entry: 100, stopLoss: 102, takeProfits: [-5], direction: 'Short' }, expected: rr.plannedRiskRewardSigned({ entry: 100, stopLoss: 102, takeProfits: [-5], direction: 'Short' }) },
    { name: 'short-valid', input: { entry: 100, stopLoss: 102, takeProfits: [95], direction: 'Short' }, expected: rr.plannedRiskRewardSigned({ entry: 100, stopLoss: 102, takeProfits: [95], direction: 'Short' }) },
    { name: 'junk-levels', input: { entry: 'abc', stopLoss: {}, takeProfits: [110] }, expected: rr.plannedRiskReward({ entry: 'abc' as any, stopLoss: {} as any, takeProfits: [110] }) },
    { name: 'entry-equals-stop', input: { entry: 100, stopLoss: 100, takeProfits: [110] }, expected: rr.plannedRiskReward({ entry: 100, stopLoss: 100, takeProfits: [110] }) },
    { name: 'distances', input: { entry: 100, stopLoss: 95, takeProfits: [120, 108] }, expected: rr.riskRewardDistances({ entry: 100, stopLoss: 95, takeProfits: [120, 108] }) },
]);

// ─── indicators: chartIndicators + taLibrary ──────────────────────────────
const day1 = 1_700_000_000 - (1_700_000_000 % 86_400);
const vwapBars = [
    { time: day1, high: 101, low: 99, close: 100, volume: 2 },
    { time: day1 + 3_600, high: 103, low: 101, close: 102, volume: 2 },
    { time: day1 + 7_200, high: 104, low: 100, close: 102, volume: 0 },
    { time: day1 + 86_400, high: 105, low: 101, close: 103, volume: 2 },
];
const closes = [10, 11, 10, 12, 11, 13, 12, 14, 13, 15, 14, 16, 15, 17, 16, 18];
const hourly = waveBars(30);
write('indicators.json', [
    { name: 'sma-warmup', input: { values: [1, 2, 3, 4, 5, 6], period: 5 }, expected: ci.smaSeries([1, 2, 3, 4, 5, 6], 5) },
    { name: 'ema-seed', input: { values: [1, 2, 3, 4, 5, 6], period: 5 }, expected: ci.emaSeries([1, 2, 3, 4, 5, 6], 5) },
    { name: 'rsi-wilder', input: { closes, period: 14 }, expected: ci.rsiSeries(closes, 14) },
    { name: 'atr-wilder', input: { highs: hourly.map(b => b.high), lows: hourly.map(b => b.low), closes: hourly.map(b => b.close), period: 14 }, expected: ci.atrSeries(hourly.map(b => b.high), hourly.map(b => b.low), hourly.map(b => b.close), 14) },
    { name: 'bollinger', input: { closes: hourly.map(b => b.close), period: 20, mult: 2 }, expected: ci.bollingerSeries(hourly.map(b => b.close), 20, 2) },
    { name: 'macd', input: { closes: hourly.map(b => b.close) }, expected: ci.macdSeries(hourly.map(b => b.close)) },
    { name: 'tsi', input: { closes: hourly.map(b => b.close) }, expected: ci.tsiSeries(hourly.map(b => b.close)) },
    { name: 'vwap-session-utc', input: { candles: vwapBars, anchorTime: null }, expected: ci.vwapSeries(vwapBars) },
    { name: 'vwap-anchored', input: { candles: vwapBars, anchorTime: day1 + 3_600 }, expected: ci.vwapSeries(vwapBars, day1 + 3_600) },
    { name: 'stc-is-a-real-oscillator', input: { bars: 120 }, expected: ta.schaffTrendCycle(waveBars(120)) },
    { name: 'dema-warmup-zero', input: { bars: 30 }, expected: ta.dema(waveBars(30)) },
    { name: 'tema-warmup-zero', input: { bars: 50 }, expected: ta.tema(waveBars(50)) },
    { name: 'zigzag-flat', input: { bars: 10 }, expected: ta.zigzag(Array.from({ length: 10 }, (_, i) => kline(i * 3_600_000, 100, 100, 100, 100)), 5) },
    { name: 'zigzag-turns', input: { closes: [100, 120, 150, 200, 190, 185, 150, 170, 168] }, expected: ta.zigzag([100, 120, 150, 200, 190, 185, 150, 170, 168].map((c, i) => kline(i, c, c, c, c)), 5) },
    { name: 'supertrend-falling', input: { bars: 40 }, expected: ta.superTrend(Array.from({ length: 40 }, (_, i) => kline(i * 3_600_000, 200 - i, 201 - i, 199 - i, 200 - i, 5)), 10, 3) },
    { name: 'pivots', input: { bars: [{ open: 100, high: 110, low: 90, close: 100 }, { open: 100, high: 105, low: 95, close: 99 }] }, expected: ta.pivotPoints([kline(0, 100, 110, 90, 100), kline(1, 100, 105, 95, 99)]) },
    // O-168 D8: two UTC days of 6h bars, ms timestamps — the daily anchor itself.
    ((): any => {
        const day = 86_400_000; const t0 = 19_700 * day;
        const raw = [[100, 108, 97, 104], [104, 112, 101, 109], [109, 111, 99, 102], [102, 106, 95, 98], [98, 103, 96, 101], [101, 104, 99, 103]];
        const bars = raw.map(([o, h, l, c], i) => ({ time: t0 + i * 6 * 3_600_000, open: o, high: h, low: l, close: c }));
        return { name: 'pivots-daily', input: { bars }, expected: ta.pivotPoints(bars.map(b => kline(b.time, b.open, b.high, b.low, b.close))) };
    })(),
    { name: 'dpo', input: { bars: 22, period: 21 }, expected: ta.dpo(Array.from({ length: 22 }, (_, i) => kline(i * 3_600_000, i + 1, i + 1, i + 1, i + 1, 1)), 21) },
    { name: 'historical-volatility-hourly', input: { bars: 21 }, expected: ta.historicalVolatility(Array.from({ length: 21 }, (_, i) => kline(i * 3_600_000, 100, 101, 99, 100, 1)), 20, true, 365) },
]);

// ─── signals ──────────────────────────────────────────────────────────────
const bracket = (over: Record<string, unknown> = {}) => ({ direction: 'Long', entry: 100, stop: 99, target: 101, emittedAt: T0, expiresAt: T0 + 2 * BAR, ...over }) as any;
const candle = (time: number, open: number, high: number, low: number, close: number) => ({ time, open, high, low, close });
const coarse = (rows: number[][]) => rows.map(([o, h, l, c], i) => candle(T0 + i * BAR, o, h, l, c));
const tape600 = Array.from({ length: 600 }, (_, i) => {
    const close = 100 * (1 + 0.02 * Math.sin(i / 9) + 0.012 * Math.sin(i / 2.3) + 0.0002 * i);
    return candle(T0 + i * BAR, close, close * 1.001, close * 0.999, close);
});
const entries = lane.momentumEntryIndices(tape600);
// Self-contained resolution cases (the input carries the WHOLE call), so the
// Rust side replays them through one generic arm and every distinct terminal
// status is pinned — not only "lost". `drill` rows are 1-minute candles inside
// the coarse bar that spans entry AND target, so the resolver must order them.
const MIN = 60_000;
const minute = (bar: number, m: number, o: number, h: number, l: number, c: number) => candle(T0 + bar * BAR + m * MIN, o, h, l, c);
const resolved = (name: string, signal: any, rows: number[][], now: number, drill: any[] = []) =>
    ({ name, input: { signal, coarse: coarse(rows), drill, now }, expected: sig.resolveSignal(signal, coarse(rows), drill, now) });
const wide = bracket({ direction: 'long', stop: 95, target: 110, expiresAt: T0 + 6 * BAR });
const resolutionCases = [
    resolved('resolve-won', wide, [[101, 102, 99.5, 100.5], [100.5, 111, 100, 110]], T0 + 10 * BAR),
    resolved('resolve-lost', wide, [[101, 102, 99.5, 100], [100, 101, 94, 95]], T0 + 10 * BAR),
    resolved('resolve-expired', wide, [[101, 102, 99.5, 100], [100, 103, 98, 101], [101, 104, 97, 102], [102, 105, 99, 103], [103, 106, 100, 104], [104, 107, 101, 105], [105, 108, 102, 106]], T0 + 10 * BAR),
    resolved('resolve-never-triggered', wide, [[105, 108, 104, 106], [106, 109, 105, 107], [107, 109, 104, 108]], T0 + 10 * BAR),
    resolved('drill-entry-before-target', wide, [[103, 111, 94, 109]], T0 + 10 * BAR, [
        minute(0, 0, 103, 103.5, 101, 101.5), minute(0, 1, 101.5, 102, 99.8, 100.2), minute(0, 2, 100.2, 106, 100, 105.5),
        minute(0, 3, 105.5, 111, 105, 110.5), minute(0, 4, 110.5, 110.8, 94, 109)]),
    resolved('drill-entry-before-stop', wide, [[103, 111, 94, 96]], T0 + 10 * BAR, [
        minute(0, 0, 103, 103.5, 101, 101.5), minute(0, 1, 101.5, 102, 99.8, 100.2), minute(0, 2, 100.2, 100.5, 94, 95),
        minute(0, 3, 95, 111, 94.5, 108), minute(0, 4, 108, 109, 95.5, 96)]),
];
write('signals.json', [
    ...resolutionCases,
    { name: 'drill-waits-for-entry-minute', input: { signal: bracket(), coarse: coarse([[100, 101.2, 98.9, 100]]), drill: [] }, expected: null },
    { name: 'won-long-excursion', input: { bars: [[102, 103, 99.5, 101], [101, 104, 97.5, 103], [103, 112, 102, 111]] }, expected: sig.resolveSignal(bracket({ stop: 95, target: 110 }), coarse([[102, 103, 99.5, 101], [101, 104, 97.5, 103], [103, 112, 102, 111]]), [], T0 + 10 * BAR) },
    { name: 'ambiguous-stop-first', input: { bars: [[101, 102, 99, 101], [101, 115, 92, 105]] }, expected: sig.resolveSignal(bracket({ stop: 95, target: 110 }), coarse([[101, 102, 99, 101], [101, 115, 92, 105]]), [], T0 + 10 * BAR) },
    { name: 'gap-stop', input: { bars: [[100, 101, 99, 100], [92, 93, 91, 92]] }, expected: sig.resolveSignal(bracket({ stop: 95, target: 110 }), coarse([[100, 101, 99, 100], [92, 93, 91, 92]]), [], T0 + 10 * BAR) },
    { name: 'never-triggered', input: { bars: [[105, 108, 104, 106]] }, expected: sig.resolveSignal(bracket({ stop: 95, target: 110 }), coarse([[105, 108, 104, 106]]), [], T0 + 4 * BAR) },
    { name: 'empty-tape-before-expiry', input: { coarse: [] }, expected: sig.resolveSignal(bracket(), [], [], T0 + BAR) },
    { name: 'empty-tape-after-expiry', input: { coarse: [] }, expected: sig.resolveSignal(bracket(), [], [], T0 + 4 * BAR) },
    { name: 'wilson', input: [5, 10], expected: acc.wilsonInterval95(5, 10) },
    { name: 'wilson-empty', input: [0, 0], expected: acc.wilsonInterval95(0, 0) },
    { name: 'compare-thin', input: { pairs: 5 }, expected: acc.compareToRule(Array.from({ length: 5 }, () => ({ outcomeR: 1, base: { ruleExpectancyR: 0 } }) as any)) },
    { name: 'compare-beats', input: { n: 30 }, expected: acc.compareToRule(Array.from({ length: 30 }, (_, i) => ({ outcomeR: i % 3 === 0 ? -1 : 1.5, base: { ruleExpectancyR: 0.1 } }) as any)) },
    { name: 'base-rate-next-open', input: { candles: coarse([[100, 200, 99.5, 100], [100, 100.1, 99.9, 100], [100, 100.1, 99.9, 100], [100, 100.1, 99.9, 100]]) }, expected: acc.baseRateFor(bracket(), coarse([[100, 200, 99.5, 100], [100, 100.1, 99.9, 100], [100, 100.1, 99.9, 100], [100, 100.1, 99.9, 100]])) },
    { name: 'momentum-lane', input: { candles: 600, entries }, expected: { entries, lane: lane.momentumBaselineFor(tape600), outcomeRs: lane.resolveLongLane(lane.momentumBaselineFor(tape600)!.rule, tape600, entries).outcomeRs } },
    { name: 'momentum-thin-tape', input: { candles: 30 }, expected: lane.momentumBaselineFor(tape600.slice(0, 30)) },
]);

// ─── market & replay ─────────────────────────────────────────────────────
const flat = Array.from({ length: 40 }, (_, i) => kline(i * 900_000, 100, 100, 100, 100));
const tradeInput = { entry: 100, stopLoss: 98, takeProfits: [104, 108], takeProfitWeights: [0.5, 0.5], equityUsd: 10_000, riskPercent: 1, leverage: 5, direction: 'Long' } as any;
const replayBars = Array.from({ length: 60 }, (_, i) => (i === 39 ? kline(i * BAR, 98, 99, 93, 94) : i === 40 ? kline(i * BAR, 94, 97, 93.5, 96) : i === 41 ? kline(i * BAR, 96, 120, 80, 115) : kline(i * BAR, 100, 101, 95, 100)));
const replayInput = { symbol: 'BTCUSDT', interval: '5m', setup: 'trend_pullback', direction: 'Long', stopAtrMult: 1.5, targetR: 2 } as any;
// A seeded 500-bar tape (LCG — no Math.random) on which both replayed setups
// find REAL samples with wins and losses: the degenerate 60-bar tape above
// only ever proved two empty reads equal.
const lcg = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const seededTape = (seed: number, n: number): any[] => {
    const r = lcg(seed); let p = 100; const out: any[] = [];
    for (let i = 0; i < n; i++) {
        const o = p; const c = Math.max(1, o + Math.sin(i / 35) * 0.25 + (r() - 0.5) * 1.6);
        const h = Math.max(o, c) + r() * 1.2 + (r() < 0.06 ? 2.5 : 0);
        const l = Math.min(o, c) - r() * 1.2 - (r() < 0.06 ? 2.5 : 0);
        const v = 800 + r() * 900;
        out.push({ time: i * BAR, open: +o.toFixed(4), high: +h.toFixed(4), low: +l.toFixed(4), close: +c.toFixed(4), volume: +v.toFixed(2), takerBuyVolume: +(v * (0.3 + r() * 0.4)).toFixed(2) });
        p = c;
    }
    return out;
};
const sampleTape = seededTape(20, 500);
// Heavy volume that goes nowhere every 19th bar, on a tape that ranges between
// two levels: what the absorption branch needs, and the tape above never has.
const absorptionTape = seededTape(1, 500).map((b, i) => {
    if (i % 19 !== 0) return b;
    const volume = b.volume * 5;
    return { ...b, volume: +volume.toFixed(2), close: +(b.open + 0.05).toFixed(4), high: +(b.open + 1).toFixed(4), low: +(b.open - 1).toFixed(4), takerBuyVolume: +(volume * (i % 38 === 0 ? 0.75 : 0.25)).toFixed(2) };
});
const sampleCase = (setup: string, tape: any[] = sampleTape) => {
    const input = { symbol: 'BTCUSDT', interval: '5m', setup, direction: 'both', lookbackBars: 500, stopAtrMult: 1.5, targetR: 2 } as any;
    return { name: `replay-sample-${setup}`, input: { candles: tape, replay: input }, expected: replay.runSetupReplay(tape, input) };
};
write('market_replay.json', [
    sampleCase('trend_pullback'),
    sampleCase('sweep_structure_shift'),
    sampleCase('absorption_reversal', absorptionTape),
    { name: 'trade-math-blended', input: tradeInput, expected: tm.computeTradeMath(tradeInput, flat) },
    { name: 'trade-math-refuse-nan', expected: tm.computeTradeMath({ ...tradeInput, entry: NaN }, flat) },
    { name: 'trade-math-refuse-negative-stop', expected: tm.computeTradeMath({ ...tradeInput, stopLoss: -1 }, flat) },
    { name: 'trade-math-inverted', expected: tm.computeTradeMath({ ...tradeInput, stopLoss: 101, takeProfits: [99] }, flat) },
    { name: 'funding-drag-zero-short', expected: tm.computeFundingDrag({ entry: 100, stopLoss: 105, fundingRate: 0, settlements: 3, side: 'Short' } as any) },
    { name: 'funding-drag-long', expected: tm.computeFundingDrag({ entry: 100, stopLoss: 95, fundingRate: 0.0001, settlements: 3, side: 'Long' } as any) },
    { name: 'funding-ascending-sort', expected: der.fundingState([{ t: 1000, rate: 0.0001 }, { t: 1001, rate: 0.0001 }, { t: 1002, rate: 0.0001 }, { t: 1003, rate: 0.0005 }, { t: 1004, rate: 0.0005 }, { t: 1005, rate: 0.0005 }], null, [{ t: 1, close: 100 }, { t: 2, close: 101 }, { t: 3, close: 102 }], null, 2000) },
    { name: 'oi-price-divergence', expected: der.oiPriceState([{ t: 1, close: 100 }, { t: 2, close: 101 }, { t: 3, close: 102 }, { t: 4, close: 103 }], [{ t: 1, oi: 1000 }, { t: 2, oi: 990 }, { t: 3, oi: 980 }, { t: 4, oi: 970 }]) },
    { name: 'liquidation-bands-stressed', expected: der.liquidationRisk({ liquidationsUsd: 30, oiUsd: 1000, dominantSide: 'longs' }) },
    { name: 'liquidation-bands-cascade', expected: der.liquidationRisk({ liquidationsUsd: 60, oiUsd: 1000, dominantSide: 'shorts' }) },
    { name: 'liquidation-unavailable', expected: der.liquidationRisk({ liquidationsUsd: 10, oiUsd: 0, dominantSide: null }) },
    { name: 'volume-profile-tie', expected: vp.buildVolumeProfile([kline(0, 100, 101, 99, 100, 5), kline(1, 101, 102, 100, 101, 5), kline(2, 102, 103, 101, 102, 5), kline(3, 103, 104, 102, 103, 5), kline(4, 104, 105, 103, 104, 5)], { bins: 8 }) },
    { name: 'session-pocs-previous-day', expected: vp.sessionPocs([{ label: 'previous_utc_day', startMs: 0, endMs: 1000 }], [kline(500, 100, 102, 98, 101, 3), kline(600, 101, 103, 99, 102, 3), kline(700, 102, 104, 100, 103, 3), kline(800, 103, 105, 101, 104, 3), kline(900, 104, 106, 102, 105, 3), kline(1000, 105, 107, 103, 106, 3)]) },
    { name: 'naked-pocs', expected: vp.nakedPocs([{ label: 'w', startMs: 0, endMs: 1000, poc: 100, pocShare: 0.5 }] as any, [kline(2000, 100, 101, 99, 100, 1)], 1500) },
    { name: 'replay-stop-first', input: replayInput, expected: replay.runSetupReplay(replayBars, replayInput) },
    { name: 'replay-lookahead', input: { ...replayInput, barsAfter42Replaced: true }, expected: replay.runSetupReplay(replayBars.map((b, i) => (i >= 42 ? kline(i * BAR, 500, 900, 10, 800) : b)), replayInput) },
    { name: 'replay-unknown-setup', expected: replay.runSetupReplay(replayBars, { ...replayInput, setup: 'magic_unicorn' }) },
    { name: 'replay-insufficient', expected: replay.runSetupReplay(replayBars.slice(0, 39), replayInput) },
]);

// ─── smc structure (crates/august-core/src/smc.rs) ─────────────────────────
// Seeded tapes, 1h bars: the seeds are picked so that together they set off
// every detector on both sides.
const mirrored = (k: any): any => ({ ...k, open: +(200 - k.open).toFixed(4), high: +(200 - k.low).toFixed(4), low: +(200 - k.high).toFixed(4), close: +(200 - k.close).toFixed(4), takerBuyVolume: +(k.volume - k.takerBuyVolume).toFixed(2) });
write('smc_structure.json', [1, 2, 5, -5, 13, 33, 47, 252].map(seed => {
    const candles = seededTape(Math.abs(seed), 130).map(k => ({ ...k, time: k.time * 12 })).map(k => (seed < 0 ? mirrored(k) : k));
    const currentPrice = candles.at(-1).close;
    return { name: `tape${seed < 0 ? '-mirrored' : ''}-${Math.abs(seed)}`, input: { candles, currentPrice }, expected: smcExpected(smc, swing, candles, currentPrice) };
}));

// ─── paper & CSV ─────────────────────────────────────────────────────────
const kill = paperCore.createPaperAccount({ startingBalanceUsd: 10_000, dailyDrawdownKillSwitchPct: 3 }, T0);
const killAfter: any = { ...kill, cashBalanceUsd: 9_700, dayStartEquityUsd: 10_000, dayKey: paperCore.utcDayKey(T0) };
const killOutcome = paperTick.evaluatePaperTick(killAfter, { symbol: 'BTCUSDT', timestamp: T0, price: 100, markPrices: { BTCUSDT: 100 } });
const binance = 'Symbol,Side,Realized Profit,Price,Qty,Fee,Date(UTC)\nBTCUSDT,BUY,125.50,64000,0.01,1.25,2026-11-03 14:21:07\nETHUSDT,SELL,-40.00,3100,0.20,0.60,2026-11-04 09:00:00';
const generic = 'symbol,side,entry,exit,pnl,size,fee,timestamp,notes\nSOLUSDT,short,150,145,22.5,10,0.3,2026-11-07T12:00:00Z,"scaled out, two fills"';
const bybitPosSide = 'symbol,side,posside,entry price,closed pnl,fee,time\nBTCUSDT,SELL,LONG,100,25,0.5,2024-01-01 00:00:00';
write('paper_csv.json', [
    { name: 'normalize-config-clamps', expected: paperCore.normalizePaperConfig({ startingBalanceUsd: 50, maxLeverage: 12.9, maxConcurrentPositions: NaN, makerFeeBps: 999, enabled: false } as any) },
    { name: 'funding-slots-boundaries', input: [T0 + 27_000_000, T0 + 59_400_000], expected: paperFunding.utcFundingSlotsBetween(T0 + 27_000_000, T0 + 59_400_000) },
    { name: 'funding-slots-empty', input: [T0, T0], expected: paperFunding.utcFundingSlotsBetween(T0, T0) },
    { name: 'isolated-liquidation-long-10x', input: [100, 'long', 10], expected: paperCore.isolatedLiquidationPrice(100, 'long', 10) },
    { name: 'isolated-liquidation-short-10x', input: [100, 'short', 10], expected: paperCore.isolatedLiquidationPrice(100, 'short', 10) },
    { name: 'sizing-notional', input: { entryPrice: 100, stopLoss: 99, side: 'long', equityUsd: 10_000, freeMarginUsd: 10_000, notionalUsd: 500, leverage: 5, limits: paperCore.DEFAULT_PAPER_RISK_LIMITS }, expected: paperSizing.resolvePaperSizing({ entryPrice: 100, stopLoss: 99, side: 'long', equityUsd: 10_000, freeMarginUsd: 10_000, notionalUsd: 500, leverage: 5, limits: paperCore.DEFAULT_PAPER_RISK_LIMITS } as any) },
    { name: 'sizing-risk-exceeded', input: { riskPct: 5 }, expected: paperSizing.resolvePaperSizing({ entryPrice: 100, stopLoss: 99, side: 'long', equityUsd: 10_000, freeMarginUsd: 10_000, leverage: 5, riskPct: 5, limits: paperCore.DEFAULT_PAPER_RISK_LIMITS } as any) },
    { name: 'sizing-invalid-geometry', input: { stopLoss: 100 }, expected: paperSizing.resolvePaperSizing({ entryPrice: 100, stopLoss: 100, side: 'long', equityUsd: 10_000, freeMarginUsd: 10_000, notionalUsd: 500, leverage: 5, limits: paperCore.DEFAULT_PAPER_RISK_LIMITS } as any) },
    { name: 'fill-l2-walk', input: { notionalUsd: 500, quote: { depth: { asks: [{ price: 100.1, qty: 10 }], bids: [{ price: 99.9, qty: 10 }] } } }, expected: paperSizing.resolveMarketFill('long', 500, { depth: { asks: [{ price: 100.1, qty: 10 }], bids: [{ price: 99.9, qty: 10 }] } } as any) },
    { name: 'kill-switch-arms-on-equity-drawdown', input: { account: killAfter }, expected: { active: killOutcome.account?.killSwitchActive, events: killOutcome.events?.length ?? 0 } },
    { name: 'csv-binance-two-rows', input: binance, expected: csv.parseExchangeFillsCsv(binance) },
    { name: 'csv-generic-quoted-notes', input: generic, expected: csv.parseExchangeFillsCsv(generic) },
    { name: 'csv-posside-wins', input: bybitPosSide, expected: csv.parseExchangeFillsCsv(bybitPosSide) },
    { name: 'csv-bom-crlf-same-as-plain', input: '\uFEFF' + binance.replace(/\n/g, '\r\n'), expected: csv.parseExchangeFillsCsv('\uFEFF' + binance.replace(/\n/g, '\r\n')) },
]);

// ─── paper execution (first port pilot) ──────────────────────────────────
// paperExecution.ts is pure, so every number is replayed exactly in Rust.
// Non-finite numbers have no JSON spelling: they are written as sentinel
// strings ('NaN', 'Infinity', '-Infinity') and read back on the Rust side.
const jsonSafe = (v: unknown): unknown => {
    if (typeof v === 'number') {
        if (Number.isFinite(v)) return v;
        return Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity';
    }
    if (Array.isArray(v)) return v.map(jsonSafe);
    if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(v as Record<string, unknown>)) {
            if (val !== undefined) out[key] = jsonSafe(val);
        }
        return out;
    }
    return v;
};
const peCase = (name: string, input: unknown, expected: unknown): Case =>
    ({ name, input: jsonSafe(input), expected: jsonSafe(expected) });
const peEntry = (over: Record<string, unknown> = {}): any => ({ direction: 'Long', referencePrice: 100, ...over });
const peExit = (over: Record<string, unknown> = {}): any => ({ direction: 'Long', exitKind: 'sl', referencePrice: 100, ...over });
const peNetR = (over: Record<string, unknown> = {}): any => ({ entryPrice: 100, exitPrice: 110, stopPrice: 95, direction: 'Long', ...over });
const peRows = [
    { id: 'real', simulated: false },
    { id: 'sim', simulated: true },
    { id: 'analysis-sim', analysis: { simulated: true } },
    { id: 'analysis-real', analysis: { simulated: false } },
    { id: 'plain' },
    { id: 'analysis-null', analysis: null },
];
// Every partial the normalizer and the formatter can be handed, once.
const peAssumptionCases: [string, any][] = [
    ['undefined', null],
    ['empty-object', {}],
    ['valid', { feeBps: 2.5, spreadBps: 0, slippageBps: 12.25 }],
    ['negative-rejected', { feeBps: -1, spreadBps: -0.5, slippageBps: -2 }],
    ['zero-accepted', { feeBps: 0, spreadBps: 0, slippageBps: 0 }],
    ['partial-falls-back', { feeBps: 7 }],
    ['gap-mode-ignored', { gapFillMode: 'close' }],
    ['nan-infinity-rejected', { feeBps: NaN, spreadBps: Infinity, slippageBps: 7 }],
    ['number-formatting-edges', { feeBps: 1e-7, spreadBps: 1e21, slippageBps: 4 }],
];
const peFlagCases: [string, any][] = [
    ['true', { id: 'r', simulated: true }],
    ['false', { id: 'r', simulated: false }],
    ['analysis-true', { id: 'r', analysis: { simulated: true } }],
    ['analysis-false', { id: 'r', analysis: { simulated: false } }],
    ['analysis-null', { id: 'r', analysis: null }],
    ['absent', { id: 'r' }],
    ['both-flags', { id: 'r', simulated: false, analysis: { simulated: true } }],
    ['null-trade', null],
];
const peFilterCases: [string, any[] | undefined, any][] = [
    ['real-default', peRows, undefined],
    ['real-explicit', peRows, 'real'],
    ['simulated', peRows, 'simulated'],
    ['all', peRows, 'all'],
    ['empty', [], 'real'],
    ['undefined-list', undefined, 'real'],
];
const peCountCases: [string, any[] | undefined][] = [
    ['mixed', peRows],
    ['all-simulated', [{ simulated: true }, { analysis: { simulated: true } }]],
    ['none-simulated', [{ simulated: false }, {}]],
    ['empty', []],
    ['undefined-list', undefined],
];
const peStatCounts: [string, number][] = [
    ['zero', 0],
    ['three', 3],
    ['negative', -2],
    ['fraction', 2.9],
    ['nan', NaN],
    ['infinity', Infinity],
];
const peEntryCases: [string, any][] = [
    ['long-normal', peEntry()],
    ['short-normal', peEntry({ direction: 'Short' })],
    ['long-gap-open-beyond', peEntry({ barOpen: 101 })],
    ['short-gap-open-beyond', peEntry({ direction: 'Short', barOpen: 99 })],
    ['long-gap-open-not-adverse', peEntry({ barOpen: 99 })],
    ['short-gap-open-not-adverse', peEntry({ direction: 'Short', barOpen: 101 })],
    ['bar-open-zero-ignored', peEntry({ barOpen: 0 })],
    ['bar-open-negative-ignored', peEntry({ barOpen: -5 })],
    ['bar-open-nan-ignored', peEntry({ barOpen: NaN })],
    ['ref-under-one', peEntry({ referencePrice: 0.5 })],
    ['ref-tiny', peEntry({ referencePrice: 0.00000123456789 })],
    ['ref-zero', peEntry({ referencePrice: 0 })],
    ['ref-negative', peEntry({ referencePrice: -100 })],
    ['custom-assumptions', peEntry({ assumptions: { feeBps: 2, spreadBps: 10, slippageBps: 5 } })],
    ['zero-assumptions', peEntry({ assumptions: { feeBps: 0, spreadBps: 0, slippageBps: 0 } })],
    ['ref-nan', peEntry({ referencePrice: NaN })],
    ['ref-infinity', peEntry({ referencePrice: Infinity })],
];
const peExitCases: [string, any][] = [
    ['long-sl-normal', peExit()],
    ['short-sl-normal', peExit({ direction: 'Short' })],
    ['long-sl-gap-below', peExit({ barOpen: 95 })],
    ['short-sl-gap-above', peExit({ direction: 'Short', barOpen: 105 })],
    ['long-sl-open-not-adverse', peExit({ barOpen: 101 })],
    ['long-manual-gap-below', peExit({ exitKind: 'manual', barOpen: 95 })],
    ['long-tp-normal', peExit({ exitKind: 'tp', referencePrice: 110 })],
    ['long-tp-gap-above', peExit({ exitKind: 'tp', referencePrice: 110, barOpen: 115 })],
    ['short-tp-gap-below', peExit({ direction: 'Short', exitKind: 'tp', referencePrice: 110, barOpen: 105 })],
    ['long-tp-open-not-better', peExit({ exitKind: 'tp', referencePrice: 110, barOpen: 105 })],
    ['tp-tiny-reference', peExit({ exitKind: 'tp', referencePrice: 0.5 })],
    ['custom-assumptions', peExit({ assumptions: { feeBps: 2, spreadBps: 10, slippageBps: 5 } })],
    ['bar-open-zero-ignored', peExit({ barOpen: 0 })],
];
const peNetRCases: [string, any][] = [
    ['long-win', peNetR()],
    ['long-loss', peNetR({ exitPrice: 90 })],
    ['short-win', peNetR({ direction: 'Short', exitPrice: 90, stopPrice: 105 })],
    ['short-loss', peNetR({ direction: 'Short', exitPrice: 110, stopPrice: 105 })],
    ['entry-zero', peNetR({ entryPrice: 0 })],
    ['entry-negative', peNetR({ entryPrice: -5, stopPrice: -10, exitPrice: -1 })],
    ['zero-risk', peNetR({ stopPrice: 100 })],
    ['entry-nan', peNetR({ entryPrice: NaN })],
    ['exit-infinity', peNetR({ exitPrice: Infinity })],
    // move/risk = -0.03125/6.25 -> -0.005 -> x100 = exactly -0.5:
    // Math.round gives -0 (toward +Infinity), Rust f64::round would give -1.
    ['round-half-toward-positive-infinity', peNetR({ entryPrice: 100, exitPrice: 99.96875, stopPrice: 93.75 })],
    ['custom-assumptions', peNetR({ assumptions: { feeBps: 2, spreadBps: 10, slippageBps: 5 } })],
];
write('paper_execution.json', [
    peCase('constants', null, { defaultAssumptions: pe.DEFAULT_PAPER_FILL_ASSUMPTIONS, receipt: pe.PAPER_EXECUTION_RECEIPT }),
    ...peAssumptionCases.map(([suffix, p]) => peCase(`normalize-${suffix}`, p, pe.normalizePaperFillAssumptions(p))),
    ...peAssumptionCases.map(([suffix, p]) => peCase(`format-${suffix}`, p, pe.formatPaperFillAssumptions(p))),
    ...peFlagCases.map(([suffix, t]) => peCase(`is-simulated-${suffix}`, t, pe.isSimulatedTrade(t))),
    ...peFilterCases.map(([suffix, list, mode]) => peCase(`filter-${suffix}`, { trades: list, mode }, pe.filterTradesBySimulationMode(list, mode))),
    ...peCountCases.map(([suffix, list]) => peCase(`count-${suffix}`, list, pe.countSimulatedTrades(list))),
    ...peStatCounts.map(([suffix, n]) => peCase(`stats-${suffix}`, n, pe.paperStatsExclusionNotice(n))),
    ...peEntryCases.map(([suffix, input]) => peCase(`entry-${suffix}`, input, pe.computePaperEntryFill(input))),
    ...peExitCases.map(([suffix, input]) => peCase(`exit-${suffix}`, input, pe.computePaperExitFill(input))),
    ...peNetRCases.map(([suffix, input]) => peCase(`netr-${suffix}`, input, pe.computePaperNetR(input))),
]);

// ─── outcome engine ──────────────────────────────────────────────────────
// The scan walks literal candles and the resolution is derived from the scan
// by the same TS code, so one case pins both halves. Non-finite numbers go
// through jsonSafe (sentinel strings); `undefined` fields are simply absent.
const oeTape = (rows: number[][], start = 0): any[] =>
    rows.map(([open, high, low, close], i) => kline(T0 + (start + i) * BAR, open, high, low, close));
const oeCase = (name: string, input: unknown, expected: unknown): Case =>
    ({ name, input: jsonSafe(input), expected: jsonSafe(expected) });
const oeScanCase = (name: string, klines: any[], entry: number, stop: number, tps: number[], isLong: boolean, options?: any): Case => {
    const scan = oe.scanTradeOutcome(klines, entry, stop, tps, isLong, options);
    return oeCase(`scan-${name}`, { klines, entryPrice: entry, stopLoss: stop, takeProfits: tps, isLong, options }, { scan, outcome: oe.resolveOutcomeFromScan(scan) });
};
const oeExcursionCase = (name: string, klines: any[], entryIndex: number, exitIndex: number, entryPrice: number, isLong: boolean): Case =>
    oeCase(`excursions-${name}`, { klines, entryIndex, exitIndex, entryPrice, isLong }, oe.computeTradeExcursions(klines, entryIndex, exitIndex, entryPrice, isLong));

const oeLadder = [105, 110, 120];
const oeExcTape = oeTape([[100, 102, 98, 100], [100, 105, 95, 100], [100, 103, 97, 100], [100, 101, 99, 100]]);
write('outcome_engine.json', [
    // Terminal statuses: TP1 (then breakeven), TP2, TP3, lost, never triggered, invalid.
    oeScanCase('tp1-then-breakeven', oeTape([[100, 101, 99, 100], [100, 106, 99, 105], [105, 106, 99, 100], [100, 111, 100, 110]]), 100, 95, oeLadder, true),
    oeScanCase('tp2-run', oeTape([[100, 101, 99, 100], [100, 106, 99, 105], [105, 111, 101, 110], [110, 112, 105, 111]]), 100, 95, oeLadder, true),
    oeScanCase('tp3-run', oeTape([[100, 101, 99, 100], [100, 106, 99, 105], [105, 111, 101, 110], [110, 121, 109, 120]]), 100, 95, oeLadder, true),
    oeScanCase('lost-latest-sl-touch', oeTape([[100, 101, 99, 100], [100, 96, 94, 95], [95, 97, 93, 94]]), 100, 95, oeLadder, true),
    oeScanCase('never-triggered', oeTape([[105, 108, 104, 106], [106, 109, 105, 107]]), 100, 95, oeLadder, true),
    oeScanCase('invalid-inverted-long', oeTape([[100, 101, 99, 100]]), 100, 105, [110], true),
    // Same-candle ambiguity: the resting stop fills first → LOSS.
    oeScanCase('same-candle-sl-and-tp', oeTape([[100, 101, 99, 100], [100, 106, 94, 100]]), 100, 95, oeLadder, true),
    // An SL wick does not end the scan; a later-candle TP wins.
    oeScanCase('sl-then-tp-later-candle', oeTape([[100, 101, 99, 100], [100, 96, 94, 95], [95, 106, 96, 105]]), 100, 95, oeLadder, true),
    // Gap through the stop (open 93) but inside the 150% zone → recovery wins.
    oeScanCase('gap-through-stop-recovery', oeTape([[100, 101, 99, 100], [93, 96, 93.5, 94], [94, 111, 96, 110]]), 100, 95, oeLadder, true),
    // 150% zone breach before TP1 is a hard-stop LOSS at the zone price.
    oeScanCase('zone-breach-before-tp1', oeTape([[100, 101, 99, 100], [99, 100, 92, 93]]), 100, 95, oeLadder, true),
    // After TP1 the zone is disarmed; the breakeven stop manages the remainder.
    oeScanCase('zone-disarmed-after-tp1', oeTape([[100, 101, 99, 100], [100, 106, 99, 105], [100, 101, 91, 95]]), 100, 95, oeLadder, true),
    // Short direction, mirrored.
    oeScanCase('short-tp2-run', oeTape([[100, 101, 99, 100], [99, 101, 94, 95], [95, 99, 89, 90]]), 100, 105, [95, 90, 80], false),
    oeScanCase('short-lost', oeTape([[100, 101, 99, 100], [99, 106, 99, 105], [100, 106, 100, 104]]), 100, 105, [95, 90, 80], false),
    oeScanCase('short-zone-breach', oeTape([[100, 101, 99, 100], [100, 108, 99, 104]]), 100, 105, [95, 90, 80], false),
    // excludeFormingCandle drops the last (in-progress) candle, but only when >1.
    oeScanCase('exclude-forming-candle', oeTape([[100, 101, 99, 100], [100, 106, 99, 105]]), 100, 95, oeLadder, true, { excludeFormingCandle: true }),
    oeScanCase('exclude-single-candle', oeTape([[100, 106, 99, 105]]), 100, 95, oeLadder, true, { excludeFormingCandle: true }),
    // The fill candle is ambiguous when it did not open executable: no TP credit.
    oeScanCase('ambiguous-entry-candle', oeTape([[101, 106, 99, 105], [100, 101, 99, 100]]), 100, 95, oeLadder, true),
    // startIndex means "already filled": no ambiguity gate, entry detection skipped.
    oeScanCase('start-index-credits-entry-candle', oeTape([[101, 106, 99, 105], [100, 101, 99, 100]]), 100, 95, oeLadder, true, { startIndex: 0 }),
    oeScanCase('start-index-skips-entry', oeTape([[100, 101, 99, 100], [101, 106, 99, 105]]), 100, 95, oeLadder, true, { startIndex: 1 }),
    oeScanCase('start-index-minus-one', oeTape([[100, 101, 99, 100]]), 100, 95, oeLadder, true, { startIndex: -1 }),
    // Degenerate plans and prices.
    oeScanCase('zero-risk-invalid', oeTape([[100, 101, 99, 100]]), 100, 100, [110], true),
    oeScanCase('nan-entry', oeTape([[100, 101, 99, 100]]), NaN, 95, [110], true),
    oeScanCase('nan-tp', oeTape([[100, 101, 99, 100], [100, 102, 94, 95]]), 100, 95, [NaN], true),
    // A zero entry makes the drawdown 0/0 = NaN: Math.max propagates it.
    oeScanCase('entry-zero-max-drawdown-nan', oeTape([[0, 1, 0, 0], [0, 11, 1, 10]]), 0, -5, [10], true),
    // TP ordering: TP1..TP3 can all print in one candle, and TP3 alone is legal.
    oeScanCase('all-tps-same-candle', oeTape([[100, 101, 99, 100], [100, 121, 99, 120]]), 100, 95, oeLadder, true),
    oeScanCase('tp3-without-tp1-tp2', oeTape([[100, 101, 99, 100], [100, 121, 99, 120]]), 100, 95, [0, 0, 120], true),
    oeScanCase('tp1-on-fill-candle', oeTape([[100, 106, 99, 105]]), 100, 95, oeLadder, true),
    oeScanCase('duplicate-tp-not-repeated', oeTape([[100, 101, 99, 100], [100, 106, 99, 105], [105, 107, 101, 106]]), 100, 95, oeLadder, true),

    // computeTradeExcursions: the [entryIndex, exitIndex] window, clamped.
    oeExcursionCase('inclusive-window', oeExcTape, 1, 2, 100, true),
    oeExcursionCase('short-window', oeExcTape, 1, 2, 100, false),
    oeExcursionCase('entry-negative-clamped', oeExcTape, -3, 1, 100, true),
    oeExcursionCase('exit-beyond-tape', oeExcTape, 1, 99, 100, true),
    // An exit before the entry clamps to the entry bar, not an empty window.
    oeExcursionCase('exit-before-entry', oeExcTape, 2, 0, 100, true),
    oeExcursionCase('entry-beyond-tape', oeExcTape, 10, 12, 100, true),
    oeExcursionCase('empty-tape', [], 0, 0, 100, true),
    oeExcursionCase('entry-price-zero', oeExcTape, 0, 3, 0, true),
    oeExcursionCase('entry-price-negative', oeExcTape, 0, 3, -100, true),
    oeExcursionCase('entry-price-nan', oeExcTape, 0, 3, NaN, true),
    oeExcursionCase('non-integer-entry', oeExcTape, 1.5, 2, 100, true),
    oeExcursionCase('nan-entry-index', oeExcTape, NaN, 2, 100, true),
    oeExcursionCase('malformed-bar-skipped', oeTape([[100, 102, 98, 100], [100, NaN, 90, 100], [100, 104, 96, 100]]), 0, 2, 100, true),
    oeExcursionCase('single-bar', oeExcTape, 1, 1, 100, true),
    oeExcursionCase('flat-tape', oeTape([[100, 100, 100, 100]]), 0, 0, 100, true),

    // toLeveragedExcursionPct: Math.round is half toward +Infinity.
    oeCase('leveraged-thirds', [0.056, 3], oe.toLeveragedExcursionPct(0.056, 3)),
    oeCase('leveraged-no-leverage', [1.23, null], oe.toLeveragedExcursionPct(1.23, undefined)),
    oeCase('leveraged-zero-leverage', [1.23, 0], oe.toLeveragedExcursionPct(1.23, 0)),
    oeCase('leveraged-negative-leverage', [1.23, -2], oe.toLeveragedExcursionPct(1.23, -2)),
    oeCase('leveraged-nan-raw', [NaN, 2], oe.toLeveragedExcursionPct(NaN, 2)),
    oeCase('leveraged-half-toward-positive-infinity', [-0.05, 1], oe.toLeveragedExcursionPct(-0.05, 1)),
    // 0.25 is exact in binary, so JSON round-trips it: -2.5 is a negative half
    // where Math.round goes toward +Infinity (-2) and Rust's f64::round (-3) does not.
    oeCase('leveraged-negative-half', [-0.25, 1], oe.toLeveragedExcursionPct(-0.25, 1)),
    oeCase('leveraged-half-up', [0.05, 1], oe.toLeveragedExcursionPct(0.05, 1)),
    oeCase('leveraged-zero-times-infinity', [0, Infinity], oe.toLeveragedExcursionPct(0, Infinity)),
    oeCase('leveraged-infinity', [1, Infinity], oe.toLeveragedExcursionPct(1, Infinity)),

    // realizedRFromPrices: price levels only, null when unmeasurable.
    oeCase('realized-long-win', { entryPrice: 100, stopPrice: 95, exitPrice: 110, isLong: true }, oe.realizedRFromPrices(100, 95, 110, true)),
    oeCase('realized-long-loss', { entryPrice: 100, stopPrice: 95, exitPrice: 90, isLong: true }, oe.realizedRFromPrices(100, 95, 90, true)),
    oeCase('realized-short-win', { entryPrice: 100, stopPrice: 105, exitPrice: 90, isLong: false }, oe.realizedRFromPrices(100, 105, 90, false)),
    oeCase('realized-short-loss', { entryPrice: 100, stopPrice: 105, exitPrice: 110, isLong: false }, oe.realizedRFromPrices(100, 105, 110, false)),
    oeCase('realized-zero-risk', { entryPrice: 100, stopPrice: 100, exitPrice: 110, isLong: true }, oe.realizedRFromPrices(100, 100, 110, true)),
    oeCase('realized-entry-zero', { entryPrice: 0, stopPrice: 5, exitPrice: 10, isLong: true }, oe.realizedRFromPrices(0, 5, 10, true)),
    oeCase('realized-nan-entry', { entryPrice: NaN, stopPrice: 95, exitPrice: 110, isLong: true }, oe.realizedRFromPrices(NaN, 95, 110, true)),
    oeCase('realized-infinity-exit', { entryPrice: 100, stopPrice: 95, exitPrice: Infinity, isLong: true }, oe.realizedRFromPrices(100, 95, Infinity, true)),
    oeCase('realized-fractional', { entryPrice: 100, stopPrice: 95, exitPrice: 102.5, isLong: true }, oe.realizedRFromPrices(100, 95, 102.5, true)),

    // formatDurationMs: floor, then h/m; NaN and negatives keep JS spelling.
    oeCase('duration-zero', 0, oe.formatDurationMs(0)),
    oeCase('duration-seconds', 59999, oe.formatDurationMs(59999)),
    oeCase('duration-minute', 60000, oe.formatDurationMs(60000)),
    oeCase('duration-hour', 3600000, oe.formatDurationMs(3600000)),
    oeCase('duration-90m', 5400000, oe.formatDurationMs(5400000)),
    oeCase('duration-negative-minute', -60000, oe.formatDurationMs(-60000)),
    oeCase('duration-nan', NaN, oe.formatDurationMs(NaN)),
]);
// ─── learning ────────────────────────────────────────────────────────────
const tradeCase = (over: Record<string, unknown>): any => ({ id: 'c1', kind: 'signal', coin: 'SOL', dir: 'long', at: 1_700_000_000_000, situation: { regime: 'range', session: 'Asia' }, r: 1, movePct: 2, worked: true, note: '', ...over });
const query = { coin: 'SOLUSDT', dir: 'long', situation: { regime: 'range', session: 'Asia' } } as any;
const recallCases = [tradeCase({ id: 'a', r: -1, worked: false }), tradeCase({ id: 'b', r: -0.8, worked: false }), tradeCase({ id: 'c', r: 2, worked: true }), tradeCase({ id: 'd', coin: 'BTC', situation: {} })];
write('learning.json', [
    { name: 'coin-fold', input: ['btcusdt', 'ETH-USDT-SWAP', 'SOL/USDT', ''], expected: ['btcusdt', 'ETH-USDT-SWAP', 'SOL/USDT', ''].map(coinOf) },
    { name: 'regime-fold', input: ['bull', 'Choppy range', 'neutral', '', 42], expected: ['bull', 'Choppy range', 'neutral', '', 42].map(x => normaliseRegime(x)) },
    { name: 'similarity-direction-filter', input: { q: query, c: tradeCase({ dir: 'short' }) }, expected: caseSimilarity(tradeCase({ dir: 'short' }), query) },
    { name: 'similarity-weighted', input: { q: query, c: tradeCase({}) }, expected: caseSimilarity(tradeCase({}), query) },
    { name: 'recall-summary', input: { cases: recallCases, q: query }, expected: similarCases(recallCases, query) },
    { name: 'wilson-bars', input: [[0, 8], [1, 8], [8, 8], [7, 8]], expected: [[0, 8], [1, 8], [8, 8], [7, 8]].map(([k, n]) => dr.wilson(k, n)) },
    { name: 't-crit', input: [7, 100], expected: [dr.tCrit95(7), dr.tCrit95(100)] },
    { name: 'mean-r-bounds', input: [-1, -1, -1, -1, -1, -1, -1, -1], expected: dr.meanRBounds([-1, -1, -1, -1, -1, -1, -1, -1]) },
    { name: 'situation-table-drops-anecdotes', input: { cases: 6 }, expected: situationTable([...Array.from({ length: 5 }, (_, i) => tradeCase({ id: 'l' + i })), tradeCase({ id: 's', dir: 'short' })]) },
]);

// ─── memory recall ───────────────────────────────────────────────────────
const recallCase = (name: string, input: any) => ({ name, input, expected: selectPreTurnMemories(input) });
const failureCase = (name: string, input: any) => ({ name, input, expected: selectFailureEpisodes(input) });

const memCtx = { symbol: 'BTCUSDT', session: 'London', regime: 'range:tight' };
const emoji = '😀'.repeat(60);
const nineBlocks = Array.from({ length: 9 }, (_, i) => `## [2026-10-0${(i % 9) + 1}]\n- BTCUSDT London range note ${i}`).join('\n');
const rankMd = [
    '## [2026-10-01]',
    '- BTCUSDT London range chop autopsy rule',
    '- BTCUSDT note',
    '- London chop note',
    '- general note',
    '## [2026-10-02]',
    '- BTCUSDT London',
].join('\n');
const decline = (over: Record<string, unknown> = {}) => ({
    symbol: 'BTCUSDT', direction: 'Long', reason: 'BTCUSDT London chop chase',
    regime: 'chop', session: 'London', createdAt: '2026-11-27T08:00:00Z', ...over,
});
const stopOut = (over: Record<string, unknown> = {}) => ({
    symbol: 'BTCUSDT', direction: 'Long', outcomeR: -1, mfeR: 0.12,
    regime: 'chop', session: 'London', ...over,
});

write('memory_recall.json', [
    // ── selectPreTurnMemories ──
    recallCase('preturn-empty-notebook', memCtx),
    recallCase('preturn-no-context', { memoryMd: '## [2026-10-01]\n- BTCUSDT London range note' }),
    recallCase('preturn-max-zero', { ...memCtx, memoryMd: nineBlocks, maxItems: 0 }),
    recallCase('preturn-max-negative', { ...memCtx, memoryMd: nineBlocks, maxItems: -3 }),
    recallCase('preturn-max-fraction', { ...memCtx, memoryMd: nineBlocks, maxItems: 2.9 }),
    recallCase('preturn-max-clamped-eight', { ...memCtx, memoryMd: nineBlocks, maxItems: 100 }),
    recallCase('preturn-default-three', { ...memCtx, memoryMd: nineBlocks }),
    recallCase('preturn-rank-and-skip-zero', { ...memCtx, memoryMd: rankMd }),
    recallCase('preturn-score-tie-stable', {
        symbol: 'SOLUSDT',
        profileEntries: [
            { slug: 'same', description: 'SOL first', body: '', updatedAt: '2026-01-01' },
            { slug: 'same', description: 'SOL second', body: '', updatedAt: '2026-01-01' },
        ],
    }),
    recallCase('preturn-updated-at-desc', {
        symbol: 'SOLUSDT',
        profileEntries: [
            { slug: 'old', description: 'SOL old', body: '', updatedAt: '2025-01-01' },
            { slug: 'new', description: 'SOL new', body: '', updatedAt: '2026-01-01' },
            { slug: 'none', description: 'SOL none', body: '' },
        ],
    }),
    recallCase('preturn-id-ascending', {
        symbol: 'SOLUSDT',
        profileEntries: [
            { slug: 'b', description: 'SOL b', body: '' },
            { slug: 'a', description: 'SOL a', body: '' },
        ],
    }),
    recallCase('preturn-dedupe-snippet', {
        symbol: 'BTCUSDT',
        memoryMd: ['## [2026-10-01]', '- BTCUSDT repeated text', '- BTCUSDT repeated text', '- BTCUSDT unique'].join('\n'),
    }),
    recallCase('preturn-profile-filters', {
        symbol: 'BTCUSDT',
        profileEntries: [
            { slug: 'sensitive-true', description: 'BTC sensitive', body: '', sensitive: true },
            { slug: 'sensitive-false', description: 'BTC visible', body: '', sensitive: false },
            { slug: 'deleted', description: 'BTC deleted', body: '', deletedAt: '2026-01-01' },
            { slug: 'deleted-empty', description: 'BTC deleted empty', body: '', deletedAt: '' },
            { slug: 'invalidated', description: 'BTC invalidated', body: '', invalidatedAt: '2026-01-01' },
            { slug: 'invalidated-empty', description: 'BTC invalidated empty', body: '', invalidatedAt: '' },
        ],
    }),
    recallCase('preturn-unicode-utf16-budget', { symbol: 'BTCUSDT', memoryMd: `## [2026-10-01]\n- ${'a'.repeat(101)}${emoji} BTC` }),
    recallCase('preturn-budget-exact-220', { symbol: 'BTCUSDT', memoryMd: `## [2026-10-01]\n- BTC ${'a'.repeat(96)}${emoji}` }),
    recallCase('preturn-budget-over-220', { symbol: 'BTCUSDT', memoryMd: `## [2026-10-01]\n- BTC ${'a'.repeat(97)}${emoji}` }),
    recallCase('preturn-crlf', { ...memCtx, memoryMd: '## [2026-10-01]\r\n- BTCUSDT London range sweep\r\n- second note\r\n' }),
    recallCase('preturn-preamble-block', { symbol: 'BTCUSDT', memoryMd: 'BTCUSDT journal opening line\n##\t[2026-10-02]\n- BTCUSDT note' }),
    recallCase('preturn-bullet-continuation', {
        symbol: 'BTCUSDT',
        memoryMd: ['## [2026-10-01]', '- BTCUSDT London range', '  continuation line', '  - BTCUSDT nested bullet', 'BTCUSDT plain line after'].join('\n'),
    }),
    recallCase('preturn-paragraph-merge', {
        symbol: 'BTCUSDT',
        memoryMd: ['## [2026-10-01]', 'BTCUSDT paragraph one', 'second line joins', '- bullet after', '  continuation'].join('\n'),
    }),
    recallCase('preturn-word-boundary', {
        symbol: 'BTCUSDT',
        memoryMd: ['## [2026-10-01]', '- BTCXUSDT glued prefix', '- xBTC glued suffix', '- BTC-USD dashed', '- btcusdt lower'].join('\n'),
    }),
    recallCase('preturn-autopsy-cue', {
        symbol: 'BTCUSDT',
        memoryMd: ['## [2026-10-01]', '- BTCUSDT rule never chase', '- BTCUSDT ordinary note'].join('\n'),
    }),
    recallCase('preturn-session-new-york', {
        session: 'New York',
        memoryMd: ['## [2026-10-01]', '- new york open drive', '- ny lunch fade', '- newyork compressed', '- london open'].join('\n'),
    }),
    recallCase('preturn-regime-chop', {
        regime: 'Range: tight',
        memoryMd: ['## [2026-10-01]', '- chop compression note', '- ranging note', '- trend note'].join('\n'),
    }),
    recallCase('preturn-symbol-suffix', {
        symbol: 'ETHUSDT',
        memoryMd: ['## [2026-10-01]', '- ETH swing', '- ETHUSDT note', '- PERP only'].join('\n'),
    }),
    recallCase('preturn-symbol-perp-suffix', {
        symbol: 'SOLPERP',
        memoryMd: ['## [2026-10-01]', '- SOL swing', '- SOLPERP note'].join('\n'),
    }),
    recallCase('preturn-profile-search-parts', {
        symbol: 'BTCUSDT',
        profileEntries: [
            { slug: 'plain-slug', title: 'BTC title', description: 'nothing here', body: 'body text' },
            { slug: 'alias-holder', description: 'nothing', body: 'body', aliases: ['BTC alias'] },
        ],
    }),
    recallCase('preturn-profile-summary-fallback', {
        symbol: 'BTCUSDT',
        profileEntries: [
            { slug: 'desc-empty', description: '   ', body: 'BTC body fallback' },
            { slug: 'no-summary', description: '', body: '' },
        ],
    }),
    recallCase('preturn-profile-budget-200', {
        symbol: 'BTCUSDT',
        profileEntries: [
            { slug: 'exact', description: `BTC ${'b'.repeat(196)}`, body: '' },
            { slug: 'over', description: `BTC ${'b'.repeat(197)}`, body: '' },
        ],
    }),
    // ── selectFailureEpisodes ──
    failureCase('failure-empty', { symbol: 'BTCUSDT', session: 'London', regime: 'chop' }),
    failureCase('failure-no-context', { declines: [decline()], immediateStopOuts: [stopOut()] }),
    failureCase('failure-max-zero', { symbol: 'BTCUSDT', session: 'London', regime: 'chop', declines: [decline(), decline()], maxItems: 0 }),
    failureCase('failure-cap-default-two', {
        symbol: 'BTCUSDT', session: 'London', regime: 'chop',
        declines: [decline({ id: 'd1' }), decline({ id: 'd2', reason: 'BTCUSDT London chop second' })],
        immediateStopOuts: [stopOut({ id: 's1' }), stopOut({ id: 's2', mfeR: 0.2 })],
    }),
    failureCase('failure-max-clamped-four', {
        symbol: 'BTCUSDT',
        declines: Array.from({ length: 6 }, (_, i) => decline({ id: `d${i}`, reason: `BTCUSDT chase ${i}`, createdAt: `2026-01-0${i + 1}` })),
        maxItems: 99,
    }),
    failureCase('failure-max-fraction', {
        symbol: 'BTCUSDT',
        declines: [decline({ id: 'a' }), decline({ id: 'b', reason: 'BTCUSDT second' }), decline({ id: 'c', reason: 'BTCUSDT third' })],
        maxItems: 1.9,
    }),
    failureCase('failure-unstated-reason', {
        symbol: 'BTCUSDT',
        declines: [
            decline({ id: 'dot', reason: 'Trader rejected BTCUSDT Long without a stated reason.' }),
            decline({ id: 'plain', reason: 'Trader rejected BTCUSDT Long without a stated reason' }),
            decline({ id: 'plural', reason: 'Trader rejected BTCUSDT Long without a stated reasons' }),
            decline({ id: 'other', reason: 'BTCUSDT no reason given' }),
        ],
    }),
    failureCase('failure-stopout-filters', {
        symbol: 'BTCUSDT',
        immediateStopOuts: [
            stopOut({ id: 'mfe-boundary', mfeR: 0.3 }),
            stopOut({ id: 'winner', outcomeR: 0 }),
            stopOut({ id: 'kept-a', mfeR: 0.29 }),
            stopOut({ id: 'null-outcome', outcomeR: null }),
            stopOut({ id: 'missing-mfe', mfeR: undefined }),
            stopOut({ id: 'kept-b', mfeR: 0.1 }),
        ],
    }),
    failureCase('failure-tofixed-tie', { symbol: 'BTCUSDT', immediateStopOuts: [stopOut({ outcomeR: -1.125, mfeR: 0.125 })] }),
    failureCase('failure-tofixed-negative-half', { symbol: 'BTCUSDT', immediateStopOuts: [stopOut({ outcomeR: -0.125, mfeR: 0.005 })] }),
    failureCase('failure-closed-at', {
        symbol: 'BTCUSDT',
        immediateStopOuts: [stopOut({ id: 'epoch', closedAtMs: 0 }), stopOut({ id: 'later', outcomeR: -2, closedAtMs: 2_000_000_000_000 })],
    }),
    failureCase('failure-closed-at-negative', { symbol: 'BTCUSDT', immediateStopOuts: [stopOut({ closedAtMs: -1 })] }),
    failureCase('failure-closed-at-invalid', { symbol: 'BTCUSDT', immediateStopOuts: [stopOut({ closedAtMs: null })] }),
    failureCase('failure-dedupe-text', {
        symbol: 'BTCUSDT',
        declines: [decline({ id: 'first' }), decline({ id: 'second' })],
    }),
    failureCase('failure-sort-at-desc', {
        symbol: 'BTCUSDT',
        declines: [decline({ id: 'jan', createdAt: '2026-01-01T00:00:00Z' }), decline({ id: 'feb', createdAt: '2026-02-01T00:00:00Z', reason: 'BTCUSDT London chop again' })],
    }),
    failureCase('failure-sort-id', {
        symbol: 'BTCUSDT',
        declines: [decline({ id: 'b' }), decline({ id: 'a', reason: 'BTCUSDT London chop other' })],
    }),
    failureCase('failure-stable-tie', {
        symbol: 'BTCUSDT',
        declines: [decline({ id: 'same', reason: 'BTCUSDT first reason' }), decline({ id: 'same', reason: 'BTCUSDT second reason' })],
    }),
    failureCase('failure-direction-neutral', { symbol: 'BTCUSDT', declines: [decline({ direction: 'Neutral' })] }),
    failureCase('failure-regime-colon', {
        regime: 'Trend: strong',
        declines: [decline({ regime: 'trending', reason: 'generic note' })],
    }),
    failureCase('failure-playbook', { symbol: 'BTCUSDT', immediateStopOuts: [stopOut({ playbook: 'liquidity_sweep' })] }),
    failureCase('failure-id-fallback', {
        symbol: 'BTCUSDT',
        declines: [decline({ symbol: 'BTCUSDT' })],
        immediateStopOuts: [stopOut()],
    }),
    failureCase('failure-session-new-york', { session: 'New_York', declines: [decline({ session: 'NY', reason: 'generic note' })] }),
    failureCase('failure-unicode-clip', {
        symbol: 'BTCUSDT',
        declines: [decline({ reason: `BTCUSDT ${'é'.repeat(50)}${emoji}zzz` })],
    }),
    failureCase('failure-reason-exact-180', {
        symbol: 'BTCUSDT',
        declines: [decline({ reason: `BTCUSDT ${'y'.repeat(172)}` })],
    }),
    failureCase('failure-symbol-in-text-only', {
        symbol: 'BTCUSDT',
        declines: [decline({ symbol: 'SOLUSDT', reason: 'BTCUSDT swept then reversed' })],
    }),
]);

// ─── context window ──────────────────────────────────────────────────────
// Every exported function of utils/contextWindow: the constants, window
// resolution (against a primed measured-limit store), the two budget
// computations, and the provider error-text reader. Literal inputs only;
// non-finite numbers go through jsonSafe (sentinel strings).
const cwResolve = (name: string, config: any, measured: [string, string, number][] = []): Case => {
    cw.resetMeasuredContextWindows();
    for (const [providerId, modelId, tokens] of measured) cw.recordMeasuredContextWindow(providerId, modelId, tokens);
    const expected = cw.resolveContextWindow(config);
    cw.resetMeasuredContextWindows();
    return { name, input: { config, measured }, expected };
};
const cwCeiling = (name: string, windowTokens: any, outputReserveTokens: any): Case =>
    ({ name, input: jsonSafe([windowTokens, outputReserveTokens]), expected: cw.promptTokenCeiling(windowTokens, outputReserveTokens) });
const cwOutputBudget = (name: string, windowTokens: any, promptTokens: any, framingTokens: any): Case =>
    ({ name, input: jsonSafe([windowTokens, promptTokens, framingTokens]), expected: cw.outputTokenBudget(windowTokens, promptTokens, framingTokens) });
const cwIsContextError = (name: string, message: string | null): Case =>
    ({ name, input: message, expected: cw.isContextLengthError(message) });
const cwLimit = (name: string, message: string | null): Case =>
    ({ name, input: message, expected: cw.contextLengthLimitFromError(message) });
type CwMeasuredOp =
    | { op: 'record'; providerId: string; modelId: string; tokens: number }
    | { op: 'read'; providerId: string; modelId: string }
    | { op: 'reset' };
const cwMeasured = (name: string, ops: CwMeasuredOp[]): Case => {
    cw.resetMeasuredContextWindows();
    const expected = ops.map(op => {
        if (op.op === 'record') { cw.recordMeasuredContextWindow(op.providerId, op.modelId, op.tokens); return null; }
        if (op.op === 'reset') { cw.resetMeasuredContextWindows(); return null; }
        return cw.measuredContextWindow(op.providerId, op.modelId);
    });
    cw.resetMeasuredContextWindows();
    return { name, input: { ops: jsonSafe(ops) }, expected };
};
const cwLongPrefix = 'x'.repeat(200_000);

write('context_window.json', [
    // ── constants ──
    {
        name: 'constants',
        input: null,
        expected: {
            defaultContextWindowTokens: cw.DEFAULT_CONTEXT_WINDOW_TOKENS,
            wireFramingSafetyTokens: cw.WIRE_FRAMING_SAFETY_TOKENS,
            defaultOutputReserveTokens: cw.DEFAULT_OUTPUT_RESERVE_TOKENS,
            minKeepMessages: cw.MIN_KEEP_MESSAGES,
            compactionTriggerRatio: cw.COMPACTION_TRIGGER_RATIO,
        },
    },

    // ── resolveContextWindow: the override → measured → 1M ladder ──
    cwResolve('resolve-default-unknown-model', { id: 'p', name: 'P', selectedModel: 'any-model' }),
    cwResolve('resolve-default-empty-model', { id: 'p', name: 'P', selectedModel: '' }),
    cwResolve('resolve-default-no-model', { id: 'p', name: 'P' }),
    cwResolve('resolve-default-empty-config', {}),
    cwResolve('resolve-default-catalog-window-ignored', { id: 'p', name: 'P', selectedModel: 'm', modelContextWindows: { m: 16_384 } }),
    cwResolve('resolve-default-zero-override', { id: 'p', selectedModel: 'm', contextWindowTokens: 0 }),
    cwResolve('resolve-default-negative-override', { id: 'p', selectedModel: 'm', contextWindowTokens: -100 }),
    cwResolve('resolve-default-fraction-override', { id: 'p', selectedModel: 'm', contextWindowTokens: 0.5 }),
    cwResolve('resolve-user-override', { id: 'p', selectedModel: 'm', contextWindowTokens: 262_144 }),
    cwResolve('resolve-user-override-fractional', { id: 'p', selectedModel: 'm', contextWindowTokens: 131_072.9 }),
    cwResolve('resolve-user-override-grouping', { id: 'p', selectedModel: 'm', contextWindowTokens: 12_345_678 }),
    cwResolve('resolve-per-model-wins', { id: 'p', selectedModel: 'm', contextWindowTokens: 262_144, modelOverrides: { m: { contextWindow: 65_536 } } }),
    cwResolve('resolve-per-model-zero-falls-through', { id: 'p', selectedModel: 'm', contextWindowTokens: 262_144, modelOverrides: { m: { contextWindow: 0 } } }),
    cwResolve('resolve-per-model-other-model-ignored', { id: 'p', selectedModel: 'm', modelOverrides: { other: { contextWindow: 65_536 } } }),
    cwResolve('resolve-per-model-without-selected-model', { id: 'p', selectedModel: '', modelOverrides: { '': { contextWindow: 65_536 } } }),
    cwResolve('resolve-per-model-fractional', { id: 'p', selectedModel: 'm', modelOverrides: { m: { contextWindow: 65_536.9 } } }),
    cwResolve('resolve-measured-wins-over-default', { id: 'kilocode', name: 'Kilocode', selectedModel: 'ernie' }, [['kilocode', 'ernie', 131_072]]),
    cwResolve('resolve-measured-unnamed-provider', { id: 'p', selectedModel: 'm' }, [['p', 'm', 131_072]]),
    cwResolve('resolve-measured-empty-name', { id: 'p', name: '', selectedModel: 'm' }, [['p', 'm', 131_072]]),
    cwResolve('resolve-measured-below-band', { id: 'p', selectedModel: 'm' }, [['p', 'm', 511]]),
    cwResolve('resolve-measured-above-band', { id: 'p', selectedModel: 'm' }, [['p', 'm', 100_000_001]]),
    cwResolve('resolve-measured-at-band', { id: 'p', selectedModel: 'm' }, [['p', 'm', 512]]),
    cwResolve('resolve-measured-fractional', { id: 'p', selectedModel: 'm' }, [['p', 'm', 131_072.9]]),
    cwResolve('resolve-user-beats-measured', { id: 'p', selectedModel: 'm', contextWindowTokens: 262_144 }, [['p', 'm', 131_072]]),
    cwResolve('resolve-per-model-beats-measured', { id: 'p', selectedModel: 'm', modelOverrides: { m: { contextWindow: 65_536 } } }, [['p', 'm', 131_072]]),
    cwResolve('resolve-measured-model-mismatch', { id: 'p', selectedModel: 'm' }, [['p', 'other', 131_072]]),
    cwResolve('resolve-measured-empty-provider-id', { selectedModel: 'm' }, [['', 'm', 131_072]]),
    cwResolve('resolve-measured-empty-model-id', { id: 'p', selectedModel: '' }, [['p', '', 131_072]]),

    // ── promptTokenCeiling: min(90% of window, window − reserve − framing), floored at 1024 ──
    cwCeiling('ceiling-1m-8192', 1_000_000, 8_192),
    cwCeiling('ceiling-1m-4096', 1_000_000, 4_096),
    cwCeiling('ceiling-1m-zero-reserve-defaults', 1_000_000, 0),
    cwCeiling('ceiling-1m-null-reserve', 1_000_000, null),
    cwCeiling('ceiling-1m-100k-reserve', 1_000_000, 100_000),
    cwCeiling('ceiling-131072', 131_072, 8_192),
    cwCeiling('ceiling-131072-zero-reserve', 131_072, 0),
    cwCeiling('ceiling-zero-window-defaults', 0, 4_096),
    cwCeiling('ceiling-negative-defaults', -1, -1),
    cwCeiling('ceiling-null-null', null, null),
    cwCeiling('ceiling-small-window-floor', 1_000, 4_096),
    cwCeiling('ceiling-small-window-zero-reserve', 1_000, 0),
    cwCeiling('ceiling-five-k', 5_000, 0),
    cwCeiling('ceiling-ten-k', 10_000, 4_096),
    cwCeiling('ceiling-twenty-k', 20_000, 4_096),
    cwCeiling('ceiling-fractions-floor-to-zero', 0.5, 0.5),
    cwCeiling('ceiling-fractional-inputs', 1_000.9, 100.9),
    cwCeiling('ceiling-huge-window', 1e300, 4_096),
    cwCeiling('ceiling-1e21', 1e21, 4_096),
    cwCeiling('ceiling-nan-window', NaN, 4_096),
    cwCeiling('ceiling-infinity-window', Infinity, 4_096),
    cwCeiling('ceiling-negative-infinity-window', -Infinity, 4_096),
    cwCeiling('ceiling-nan-reserve', 2_048, NaN),
    cwCeiling('ceiling-two-k-window', 2_048, 4_096),

    // ── outputTokenBudget: max(0, window − prompt − framing) ──
    cwOutputBudget('output-budget-1m-500k', 1_000_000, 500_000, null),
    cwOutputBudget('output-budget-1m-500k-zero-framing', 1_000_000, 500_000, 0),
    cwOutputBudget('output-budget-1m-500k-8192-framing', 1_000_000, 500_000, 8_192),
    cwOutputBudget('output-budget-1m-zero-prompt', 1_000_000, 0, 4_096),
    cwOutputBudget('output-budget-1m-null-null', 1_000_000, null, null),
    cwOutputBudget('output-budget-zero-window-defaults', 0, 100, null),
    cwOutputBudget('output-budget-over-window-clamps', 1_000, 2_000, null),
    cwOutputBudget('output-budget-prompt-fraction-floors', 10_000, 9_999.9, null),
    cwOutputBudget('output-budget-negative-prompt-clamps', 10_000, -50, null),
    cwOutputBudget('output-budget-nan-window', NaN, 100, null),
    cwOutputBudget('output-budget-nan-prompt', 10_000, NaN, null),
    cwOutputBudget('output-budget-infinity-prompt', 10_000, Infinity, null),
    cwOutputBudget('output-budget-negative-infinity-prompt', 10_000, -Infinity, null),
    cwOutputBudget('output-budget-fractional-framing-floors', 10_000, 5, 0.5),
    cwOutputBudget('output-budget-negative-framing-defaults', 10_000, 5, -1),
    cwOutputBudget('output-budget-fractional-inputs', 10_000.9, 20.9, 10.9),
    cwOutputBudget('output-budget-huge-window', 1e300, 1, 4_096),
    cwOutputBudget('output-budget-tiny-window', 100, 0, 0),
    cwOutputBudget('output-budget-exact-fit', 8_192, 4_096, 4_096),
    cwOutputBudget('output-budget-one-over', 8_193, 4_096, 4_096),
    cwOutputBudget('output-budget-small', 512, 1, 1),

    // ── isContextLengthError: classification only ──
    cwIsContextError('is-context-error-openai-shape', 'maximum context length is 128000 tokens'),
    cwIsContextError('is-context-error-possessive', "This model's maximum context length is 128000 tokens."),
    cwIsContextError('is-context-error-rate-limit', 'Rate limit reached for requests'),
    cwIsContextError('is-context-error-429', '429 Too Many Requests'),
    cwIsContextError('is-context-error-anthropic', 'prompt is too long: 210000 tokens > 200000 maximum'),
    cwIsContextError('is-context-error-payload', 'Request payload too large'),
    cwIsContextError('is-context-error-input-too-long', 'input is too long for requested model'),
    cwIsContextError('is-context-error-underscore', 'context_length_exceeded'),
    cwIsContextError('is-context-error-size', 'context size 1234'),
    cwIsContextError('is-context-error-window', 'context window exceeded'),
    cwIsContextError('is-context-error-too-many-tokens', 'too many tokens'),
    cwIsContextError('is-context-error-token-count', 'token count exceeds 32768'),
    cwIsContextError('is-context-error-overflow', 'context overflow'),
    cwIsContextError('is-context-error-invalid-request', 'invalid_request_error: max_tokens'),
    cwIsContextError('is-context-error-invalid-request-unrelated', 'invalid_request_error: something unrelated'),
    cwIsContextError('is-context-error-invalid-request-80', 'invalid_request' + 'a'.repeat(80) + 'token'),
    cwIsContextError('is-context-error-invalid-request-81', 'invalid_request' + 'a'.repeat(81) + 'token'),
    cwIsContextError('is-context-error-invalid-request-emoji-78', 'invalid_request' + '😀'.repeat(39) + 'token'),
    cwIsContextError('is-context-error-invalid-request-emoji-100', 'invalid_request' + '😀'.repeat(50) + 'token'),
    cwIsContextError('is-context-error-invalid-request-newline', 'invalid_request\n' + 'a'.repeat(10) + 'token'),
    cwIsContextError('is-context-error-invalid-request-line-separator', 'invalid_request\u2028' + 'a'.repeat(10) + 'token'),
    cwIsContextError('is-context-error-uppercase', 'MAXIMUM CONTEXT LENGTH IS 128000 TOKENS'),
    cwIsContextError('is-context-error-unicode-space-nel', 'context\u0085length'),
    cwIsContextError('is-context-error-unicode-space-bom', 'context\uFEFFlength'),
    cwIsContextError('is-context-error-unicode-space-2028', 'context\u2028length'),
    cwIsContextError('is-context-error-double-space', 'context  length'),
    cwIsContextError('is-context-error-double-underscore', 'context__length'),
    cwIsContextError('is-context-error-hyphen', 'CONTEXT-WINDOW'),
    cwIsContextError('is-context-error-plural-contexts', 'contexts length'),
    cwIsContextError('is-context-error-kelvin-case', 'to\u212Aen count'),
    cwIsContextError('is-context-error-long-s-case', 'too many token\u017F'),
    cwIsContextError('is-context-error-empty', ''),
    cwIsContextError('is-context-error-null', null),
    cwIsContextError('is-context-error-long-message', cwLongPrefix + ' context length 500'),

    // ── contextLengthLimitFromError: the stated limit, or null ──
    cwLimit('limit-from-error-openai', 'maximum context length is 128000 tokens'),
    cwLimit('limit-from-error-openai-commas', 'Maximum context length is 200,000 tokens. However, your messages resulted in 250,000 tokens.'),
    cwLimit('limit-from-error-max-of', 'max context length of 32768 tokens'),
    cwLimit('limit-from-error-context-length-is', 'context length is 8192 tokens'),
    cwLimit('limit-from-error-anthropic', 'prompt is too long: 210000 tokens > 200000 maximum'),
    cwLimit('limit-from-error-prompt-first-number', 'prompt is too long: 210000 tokens, max 200000'),
    cwLimit('limit-from-error-n-ctx', 'n_ctx: 4096'),
    cwLimit('limit-from-error-context-size', 'context_size = 2048'),
    cwLimit('limit-from-error-context-window', 'context window is 131072 tokens'),
    cwLimit('limit-from-error-context-of', 'the context of 500000 tokens'),
    cwLimit('limit-from-error-model-context-window', 'model context window: 32768'),
    cwLimit('limit-from-error-max-model-len', 'max model len 8192'),
    cwLimit('limit-from-error-input-token-limit', 'input token limit = 1000000'),
    cwLimit('limit-from-error-exceeds-context', 'exceeds the context of 100000'),
    cwLimit('limit-from-error-beyond-context', 'beyond the context limit: 90000'),
    cwLimit('limit-from-error-over-token-budget', 'over token budget 70000'),
    cwLimit('limit-from-error-exceeds-input', 'exceeds input 64000'),
    cwLimit('limit-from-error-token-count-fallback', 'token count exceeds 32768'),
    cwLimit('limit-from-error-maximum-context-fallback', 'supports a maximum of 32768 context tokens'),
    cwLimit('limit-from-error-two-numbers-fallback', 'your 200000 token request supports a maximum of 32768 context tokens'),
    cwLimit('limit-from-error-overflow-fallback', 'context overflow with 100000 tokens'),
    cwLimit('limit-from-error-no-digit', 'context length exceeded'),
    cwLimit('limit-from-error-below-band', 'context length is 100 tokens'),
    cwLimit('limit-from-error-zero', 'context length is 0 tokens'),
    cwLimit('limit-from-error-511', 'context length is 511 tokens'),
    cwLimit('limit-from-error-512', 'context length is 512 tokens'),
    cwLimit('limit-from-error-upper-band', 'context length is 100000000 tokens'),
    cwLimit('limit-from-error-above-band', 'context length is 100000001 tokens'),
    cwLimit('limit-from-error-overflow-digits', 'context length is 999999999999 tokens'),
    cwLimit('limit-from-error-huge-digits', 'maximum context length is ' + '9'.repeat(400) + ' tokens'),
    cwLimit('limit-from-error-comma-only-capture', 'maximum context length is ,,, tokens'),
    cwLimit('limit-from-error-comma-weird-grouping', 'maximum context length is 1,2,3 tokens'),
    cwLimit('limit-from-error-decimal-tail', 'context window 131072.5'),
    cwLimit('limit-from-error-fullwidth-digits', 'maximum context length is １２８０００ tokens'),
    cwLimit('limit-from-error-arabic-indic-digits', 'maximum context length is ١٢٨٠٠٠ tokens'),
    cwLimit('limit-from-error-nbsp', 'maximum context length is\u00A0128000 tokens'),
    cwLimit('limit-from-error-bom', 'maximum context length is\uFEFF128000 tokens'),
    cwLimit('limit-from-error-newline', 'maximum context length is\n128000 tokens'),
    cwLimit('limit-from-error-dot-stops-at-newline', 'prompt is too long: 5000 tokens\nmax 4000'),
    cwLimit('limit-from-error-uppercase', 'MAXIMUM CONTEXT LENGTH IS 64000 TOKENS'),
    cwLimit('limit-from-error-413', 'HTTP 413 request payload too large (200000 bytes)'),
    cwLimit('limit-from-error-413-small', 'request payload too large (600 bytes)'),
    cwLimit('limit-from-error-not-context', 'Rate limit reached: try again in 20000 ms'),
    cwLimit('limit-from-error-empty', ''),
    cwLimit('limit-from-error-null', null),
    cwLimit('limit-from-error-long-message', cwLongPrefix + ' maximum context length is 64000 tokens'),
    cwLimit('limit-from-error-n-ctx-context', 'n_ctx over context length: 4096'),
    cwLimit('limit-from-error-context-of-pattern', 'token count issue: context of 500000 tokens'),
    cwLimit('limit-from-error-exceeds-pattern', 'token count error: exceeds the context of 100000'),
    cwLimit('limit-from-error-beyond-pattern', 'token count warning: beyond context limit 90000'),
    cwLimit('limit-from-error-max-model-len-context', 'context length exceeded: max model len 8192'),
    cwLimit('limit-from-error-input-token-limit-context', 'context length exceeded: input token limit = 1000000'),
    // Dialect pins: a char-counting port (instead of UTF-16 units) or Rust's
    // default \s / \b would capture the first number; JS yields the second.
    cwLimit('limit-from-error-emoji-gap-utf16', 'token count exceeds 9999 context' + '😀'.repeat(11) + '64000'),
    cwLimit('limit-from-error-bom-gap-distinguishes', 'maximum context length is\uFEFF 64000 tokens 9999'),
    cwLimit('limit-from-error-nel-gap-distinguishes', 'maximum context length is\u0085 64000 tokens 9999'),
    cwLimit('limit-from-error-line-separator-gap', 'prompt is too long: 64000 tokens\u2028max 9999'),
    cwLimit('limit-from-error-ascii-word-boundary', 'request payload too large émaximum 64000 ' + 'x'.repeat(80) + ' 9999'),

    // ── the measured-limit store: record/read/reset, in order ──
    cwMeasured('measured-record-read', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: 131_072 },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-last-write-wins', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: 1_000 },
        { op: 'record', providerId: 'p', modelId: 'm', tokens: 2_000 },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-below-band', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: 511 },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-at-lower-band', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: 512 },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-at-upper-band', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: 100_000_000 },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-above-band', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: 100_000_001 },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-floor', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: 131_072.9 },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-nan-ignored', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: NaN },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-infinity-ignored', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: Infinity },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-negative-ignored', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: -1_000 },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-empty-model-ignored', [
        { op: 'record', providerId: 'p', modelId: '', tokens: 131_072 },
        { op: 'read', providerId: 'p', modelId: '' },
    ]),
    cwMeasured('measured-empty-provider-key', [
        { op: 'record', providerId: '', modelId: 'm', tokens: 1_000 },
        { op: 'read', providerId: '', modelId: 'm' },
    ]),
    cwMeasured('measured-provider-is-part-of-key', [
        { op: 'record', providerId: 'a', modelId: 'm', tokens: 1_000 },
        { op: 'read', providerId: 'b', modelId: 'm' },
    ]),
    cwMeasured('measured-model-case-sensitive', [
        { op: 'record', providerId: 'p', modelId: 'M', tokens: 1_000 },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
    cwMeasured('measured-reset', [
        { op: 'record', providerId: 'p', modelId: 'm', tokens: 1_000 },
        { op: 'read', providerId: 'p', modelId: 'm' },
        { op: 'reset' },
        { op: 'read', providerId: 'p', modelId: 'm' },
    ]),
]);


// ─── tool arg coercion ────────────────────────────────────────────────────
// toolArgCoercionCore is the JS-semantics boundary itself, so the fixture
// records the JS-only values JSON cannot spell: non-finite numbers, -0 and
// undefined are tagged ({ $number: 'NaN' }, { $number: '-0' },
// { $undefined: true }) and decoded before the call on both sides. Every
// expected value is produced by the real TS function, never written by hand;
// inputs are literals (or literal repeats for the deep-nesting cases).
const tacNumber = (n: number): unknown => {
    if (!Number.isFinite(n)) return { $number: Number.isNaN(n) ? 'NaN' : n > 0 ? 'Infinity' : '-Infinity' };
    if (Object.is(n, -0)) return { $number: '-0' };
    return n;
};
const tacEnc = (v: unknown): unknown => {
    if (typeof v === 'number') return tacNumber(v);
    if (v === undefined) return { $undefined: true };
    if (Array.isArray(v)) return v.map(tacEnc);
    if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(v as Record<string, unknown>)) out[key] = tacEnc(val);
        return out;
    }
    return v;
};
const tacCase = (name: string, input: unknown, expected: unknown): Case =>
    ({ name, input: tacEnc(input), expected: tacEnc(expected) });
const tacStrip = (name: string, raw: string): Case => tacCase(name, raw, tac.stripJsonMarkdownFences(raw));
const tacParse = (name: string, raw: string): Case => tacCase(name, raw, tac.parseTolerantJsonObject(raw));
const tacCanonical = (name: string, value: unknown): Case => tacCase(name, value, tac.canonicalizeArgsForHash(value));
const tacCoerce = (name: string, tool: string, args: unknown): Case =>
    tacCase(name, { tool, args }, tac.coerceToolArguments(tool, args as Record<string, unknown> | null | undefined));
const tacFormat = (name: string, input: any): Case =>
    tacCase(name, input, tac.formatTypedRepairRejection(input));
const tacStamp = (name: string, content: string, autoRepairRemaining: number): Case =>
    tacCase(name, { content, autoRepairRemaining }, tac.stampAutoRepairBudgetOnRejection(content, autoRepairRemaining));
const tacAudit = (name: string, records: Array<[string, string[], number]>, resetAfter?: number): Case => {
    tac.resetCoercionAuditForTests();
    records.forEach(([tool, coercions, at], index) => {
        if (index === resetAfter) tac.resetCoercionAuditForTests();
        tac.recordCoercionAudit(tool, coercions, at);
    });
    if (resetAfter === records.length) tac.resetCoercionAuditForTests();
    const expected = [...tac.getCoercionAuditLog()];
    tac.resetCoercionAuditForTests();
    return tacCase(name, { records, ...(resetAfter === undefined ? {} : { resetAfter }) }, expected);
};
const tacDeepArray = (depth: number): unknown => { let v: unknown = 1; for (let i = 0; i < depth; i += 1) v = [v]; return v; };
const tacDeepObject = (depth: number): unknown => { let v: unknown = 'leaf'; for (let i = 0; i < depth; i += 1) v = { k: v }; return v; };
const tacDeepText = (depth: number): string => `${'['.repeat(depth)}1${']'.repeat(depth)}`;
const tacTyped = (remaining = 1): string => tac.formatTypedRepairRejection({
    tool: 'present_trade', errorCode: 'invalid_stop', expectedConstraint: 'stopLoss < entry',
    repairHint: 'Move the stop below entry', autoRepairRemaining: remaining,
});

write('tool_arg_coercion.json', [
    // ── stripJsonMarkdownFences: fences, languages and trailing commas ──
    tacStrip('strip-plain-json', '{"a":1}'),
    tacStrip('strip-fenced-json', '```json\n{"a":1}\n```'),
    tacStrip('strip-fenced-bare', '```\n[1,2]\n```'),
    tacStrip('strip-fenced-jsonc-language-shadowed', '```jsonc\n{"a":1}\n```'),
    tacStrip('strip-fenced-javascript', '```javascript\n{"a":1}\n```'),
    tacStrip('strip-fenced-uppercase-language', '```JSON\n{"a":1}\n```'),
    tacStrip('strip-fenced-crlf', '```json\r\n{"a":1}\r\n```'),
    tacStrip('strip-fenced-inner-backticks', '```\n```\n```'),
    tacStrip('strip-trailing-comma-object', '{"a":1,}'),
    tacStrip('strip-trailing-comma-array', '[1,2,]'),
    tacStrip('strip-trailing-comma-nested', '{"a":[1,2,],}'),
    tacStrip('strip-trailing-comma-inside-string', '{"a":",}"}'),
    tacStrip('strip-trailing-comma-escaped-quote', '{"a":"x\\",}"}'),
    tacStrip('strip-trailing-comma-keeps-whitespace', '{"a":1 , \n }'),
    tacStrip('strip-trailing-comma-at-end', ','),
    tacStrip('strip-empty', ''),
    tacStrip('strip-whitespace-only', '  \n\t '),
    tacStrip('strip-js-whitespace-trim', '\u00a0\uFEFF{"a":1}\u2028'),
    tacStrip('strip-open-fence-only', '```json\n{"a":1}'),
    tacStrip('strip-trailing-text-after-fence', '```json\nA\n```\ntrailing'),
    tacStrip('strip-fence-language-stripped-without-close', '```jsonc\nA'),

    // ── parseTolerantJsonObject: what JSON.parse accepts after cleaning ──
    tacParse('parse-valid-object', '{"a":1,"b":[true,null,"x"],"c":{"d":"e"}}'),
    tacParse('parse-trailing-comma', '{"a":1,}'),
    tacParse('parse-single-quotes-refused', "{'a':1}"),
    tacParse('parse-unquoted-keys-refused', '{a:1}'),
    tacParse('parse-truncated-refused', '{"a":'),
    tacParse('parse-array-wrapped', '[1,2]'),
    tacParse('parse-string-wrapped', '"hi"'),
    tacParse('parse-null-wrapped', 'null'),
    tacParse('parse-number-wrapped', '42'),
    tacParse('parse-boolean-wrapped', 'false'),
    tacParse('parse-empty-refused', ''),
    tacParse('parse-garbage-refused', 'nope'),
    tacParse('parse-duplicate-keys-last-wins', '{"a":1,"b":2,"a":3}'),
    tacParse('parse-duplicate-nested-last-wins', '{"a":{"x":1,"x":2}}'),
    tacParse('parse-escaped-unicode', '{"s":"\\u00e9\\ud83d\\ude00\\n\\t\\"\\\\\\/"}'),
    tacParse('parse-nan-literal-refused', '{"a":NaN}'),
    tacParse('parse-infinity-literal-refused', '{"a":Infinity}'),
    tacParse('parse-leading-zero-refused', '{"a":01}'),
    tacParse('parse-plus-number-refused', '{"a":+1}'),
    tacParse('parse-overflow-is-infinity', '{"a":1e400,"b":-1e400}'),
    tacParse('parse-negative-zero', '{"a":-0,"b":-0.0e-0}'),
    tacParse('parse-unicode-keys', '{"é":1,"日":2,"😀":3}'),
    tacParse('parse-json-whitespace', ' \t\r\n {"a" : 1} \n'),
    tacParse('parse-nbsp-inside-refused', '{"a":\u00a01}'),
    tacParse('parse-bom-trimmed', '\uFEFF{"a":1}'),
    tacParse('parse-nbsp-trimmed', '\u00a0{"a":1}'),
    tacParse('parse-nested-fenced-repair', '```json\n{"a":{"b":[1,2,]},}\n```'),
    tacParse('parse-deep-array', tacDeepText(100)),
    tacParse('parse-deep-object', JSON.stringify(tacDeepObject(100))),

    // ── canonicalizeArgsForHash: key order is irrelevant, value type is not ──
    tacCanonical('canonical-key-order', { b: 2, a: 1, nested: { z: 9, m: 4 } }),
    tacCanonical('canonical-key-order-reversed', { nested: { m: 4, z: 9 }, a: 1, b: 2 }),
    tacCanonical('canonical-value-type-number', { x: 1 }),
    tacCanonical('canonical-value-type-string', { x: '1' }),
    tacCanonical('canonical-value-type-boolean', { x: true }),
    tacCanonical('canonical-value-type-boolean-string', { x: 'true' }),
    tacCanonical('canonical-number-formatting', { a: 1, b: 1e21, c: 1e-7, d: 0.000001, e: 1e20, f: 0.1 + 0.2, g: 5e-324, h: 1.7976931348623157e308, i: 9007199254740993, j: -0, k: 1.5e-7 }),
    tacCanonical('canonical-non-finite', { a: NaN, b: Infinity, c: -Infinity }),
    tacCanonical('canonical-null-and-undefined', { a: null, b: undefined, c: 0 }),
    tacCanonical('canonical-undefined-dropped', { a: undefined }),
    tacCanonical('canonical-array', [1, '1', [2], { b: 1, a: 2 }]),
    tacCanonical('canonical-array-undefined', [undefined, 1]),
    tacCanonical('canonical-top-undefined', undefined),
    tacCanonical('canonical-top-null', null),
    tacCanonical('canonical-top-string', 'hi'),
    tacCanonical('canonical-top-boolean', true),
    tacCanonical('canonical-empty-object', {}),
    tacCanonical('canonical-empty-array', []),
    tacCanonical('canonical-integer-keys-reordered', { 10: 'a', 2: 'b' }),
    tacCanonical('canonical-leading-zero-key-not-index', { '01': 'a', 2: 'b' }),
    tacCanonical('canonical-index-upper-bound', { '4294967295': 'a', '!x': 1, 2: 2 }),
    tacCanonical('canonical-index-upper-bound-minus-one', { '4294967294': 'a', '!x': 1, 2: 2 }),
    tacCanonical('canonical-unicode-keys', { 'é': 1, e: 2, 'α': 3, '日': 4, a: 5 }),
    tacCanonical('canonical-string-escaping', { s: 'a"b\\c\n\t\u0001\u001f' }),
    tacCanonical('canonical-non-ascii-kept-literal', { s: 'é😀日' }),
    tacCanonical('canonical-deep-array', tacDeepArray(100)),
    tacCanonical('canonical-deep-object', tacDeepObject(100)),

    // ── coerceToolArguments: aliases, numeric strings, scalar → array ──
    tacCoerce('coerce-present-trade-aliases', 'present_trade', { stop_loss: 95, take_profits: 110, risk_pct: '1.5', skill_slug: 'x', entry_price: '100' }),
    tacCoerce('coerce-present-trade-target-exists', 'present_trade', { stopLoss: 90, stop_loss: 100 }),
    tacCoerce('coerce-present-trade-target-null-blocks-alias', 'present_trade', { entry: null, entry_price: 100 }),
    tacCoerce('coerce-present-trade-target-undefined-allows-alias', 'present_trade', { entry: undefined, entry_price: 100 }),
    tacCoerce('coerce-present-trade-alias-chain-order', 'present_trade', { entry_price: '100', entryPrice: '200' }),
    tacCoerce('coerce-present-trade-direction-long-spaced', 'present_trade', { direction: ' long ' }),
    tacCoerce('coerce-present-trade-direction-long-canonical', 'present_trade', { direction: 'Long' }),
    tacCoerce('coerce-present-trade-direction-short-upper', 'present_trade', { direction: 'SHORT' }),
    tacCoerce('coerce-present-trade-direction-unknown', 'present_trade', { direction: 'sideways' }),
    tacCoerce('coerce-present-trade-direction-non-string', 'present_trade', { direction: 5 }),
    tacCoerce('coerce-present-trade-numeric-strings', 'present_trade', { entry: '5', stopLoss: '5.0', riskPct: '1e3' }),
    tacCoerce('coerce-present-trade-bad-numeric-strings', 'present_trade', { entry: '', stopLoss: 'abc', riskPct: '1e400' }),
    tacCoerce('coerce-present-trade-hex-not-numeric', 'present_trade', { entry: '0x10' }),
    tacCoerce('coerce-present-trade-comma-numbers', 'present_trade', { entry: '1,234.5', stopLoss: '+1,000' }),
    tacCoerce('coerce-present-trade-numeric-whitespace', 'present_trade', { entry: ' 5 ' }),
    tacCoerce('coerce-present-trade-dot-forms', 'present_trade', { entry: '.5', stopLoss: '5.' }),
    tacCoerce('coerce-present-trade-negative-zero', 'present_trade', { entry: '-0' }),
    tacCoerce('coerce-present-trade-take-profits-scalar', 'present_trade', { takeProfits: '110' }),
    tacCoerce('coerce-present-trade-take-profits-array-mixed', 'present_trade', { takeProfits: ['110', 120, 'x', null, '1e2'] }),
    tacCoerce('coerce-present-trade-take-profits-null', 'present_trade', { takeProfits: null }),
    tacCoerce('coerce-present-trade-take-profits-nan-number', 'present_trade', { takeProfits: NaN }),
    tacCoerce('coerce-present-trade-boolean-values', 'present_trade', { entry: true, stopLoss: false }),
    tacCoerce('coerce-present-trade-boolean-strings', 'present_trade', { entry: 'true', stopLoss: 'null', riskPct: 'false' }),
    tacCoerce('coerce-paper-order-aliases', 'paper_order', { side: 'LONG', entryPrice: '100', stopLoss: '95', takeProfits: '110', riskPct: '2', notionalUsd: '500', leverage: '5', positionId: 'p', orderId: 'o', skillSlug: 's' }),
    tacCoerce('coerce-paper-order-side-canonical', 'paper_order', { side: 'short' }),
    tacCoerce('coerce-paper-order-side-spaced', 'paper_order', { side: ' Short ' }),
    tacCoerce('coerce-trade-math-aliases', 'trade_math', { stopLoss: '95', takeProfits: '110', entryPrice: '100', tpWeights: '0.5', equityUsd: '10000', riskPercent: '1', expectedHoldHours: '4', leverage: '2' }),
    tacCoerce('coerce-trade-math-tp-weights-array', 'trade_math', { tp_weights: ['0.5', '0.5'] }),
    tacCoerce('coerce-trade-math-entry-alias-order', 'trade_math', { entry_price: 100, entryPrice: 200 }),
    tacCoerce('coerce-unknown-tool', 'nope', { a: '5' }),
    tacCoerce('coerce-null-args', 'present_trade', null),
    tacCoerce('coerce-undefined-args', 'present_trade', undefined),
    tacCoerce('coerce-array-args', 'present_trade', [1, 2]),
    tacCoerce('coerce-string-args', 'present_trade', 'abc'),
    tacCoerce('coerce-number-args', 'present_trade', 5),
    tacCoerce('coerce-empty-object', 'present_trade', {}),

    // ── formatTypedRepairRejection: one compact machine-readable payload ──
    tacFormat('format-basic', { tool: 'present_trade', errorCode: 'invalid_stop', expectedConstraint: 'stopLoss < entry', repairHint: 'Move the stop below entry', autoRepairRemaining: 1 }),
    tacFormat('format-with-field-and-message', { tool: 'paper_order', errorCode: 'bad_side', field: 'side', expectedConstraint: 'side is long or short', repairHint: 'Use long or short', autoRepairRemaining: 2, message: 'custom receipt' }),
    tacFormat('format-zero-remaining-overrides-hint', { tool: 'present_trade', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: 0 }),
    tacFormat('format-negative-remaining-clamped', { tool: 'present_trade', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: -2 }),
    tacFormat('format-fraction-remaining-floored', { tool: 'present_trade', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: 2.9 }),
    tacFormat('format-nan-remaining', { tool: 'present_trade', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: NaN }),
    tacFormat('format-infinity-remaining', { tool: 'present_trade', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: Infinity }),
    tacFormat('format-empty-field-omitted', { tool: 'present_trade', errorCode: 'e', field: '', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: 1 }),
    tacFormat('format-null-field-omitted', { tool: 'present_trade', errorCode: 'e', field: null, expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: 1 }),
    tacFormat('format-empty-message-kept', { tool: 'present_trade', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: 1, message: '' }),
    tacFormat('format-null-message-defaults', { tool: 'present_trade', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: 1, message: null }),
    tacFormat('format-remaining-1e21', { tool: 't', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: 1e21 }),
    tacFormat('format-remaining-1e20', { tool: 't', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', autoRepairRemaining: 1e20 }),

    // ── stampAutoRepairBudgetOnRejection: rewrite an existing payload ──
    tacStamp('stamp-direct', tacTyped(0), 2),
    tacStamp('stamp-prefixed', `legacy line\n${tacTyped(0)}`, 3),
    tacStamp('stamp-prefix-not-json', 'legacy line\n{not json', 2),
    tacStamp('stamp-non-typed-json', '{"a":1}', 2),
    tacStamp('stamp-kind-missing', '{"tool":"x"}', 2),
    tacStamp('stamp-tool-not-string', '{"kind":"typed_repair_rejection","tool":5}', 2),
    tacStamp('stamp-null-json', 'null', 2),
    tacStamp('stamp-array-json', '[1]', 2),
    tacStamp('stamp-malformed', 'nope', 2),
    tacStamp('stamp-newline-brace-at-start', `\n${tacTyped(0)}`, 2),
    tacStamp('stamp-first-newline-brace-wins', `a{b\n${tacTyped(0)}`, 2),
    tacStamp('stamp-missing-optional-fields', '{"kind":"typed_repair_rejection","tool":"x"}', 2),
    tacStamp('stamp-message-preserved', JSON.stringify({ kind: 'typed_repair_rejection', tool: 'x', errorCode: 'e', expectedConstraint: 'c', repairHint: 'h', message: 'keep me', autoRepairRemaining: 1 }), 2),
    tacStamp('stamp-field-preserved', JSON.stringify({ kind: 'typed_repair_rejection', tool: 'x', field: 'f', autoRepairRemaining: 1 }), 0),
    tacStamp('stamp-extra-keys-dropped', JSON.stringify({ kind: 'typed_repair_rejection', tool: 'x', extra: 1, autoRepairRemaining: 1 }), 1),
    tacStamp('stamp-nan-remaining', tacTyped(0), NaN),
    tacStamp('stamp-crlf-prefix', `head\r\n${tacTyped(0)}`, 1),

    // ── the coercion audit log: record / read / reset, capped at 100 ──
    tacAudit('audit-record-and-read', [['present_trade', ['a', 'b'], 1000], ['paper_order', ['c'], 2000]]),
    tacAudit('audit-empty-coercions-skipped', [['x', [], 1], ['y', ['k'], 2]]),
    tacAudit('audit-cap-keeps-last-100', Array.from({ length: 102 }, (_, i) => ['t', [`c${i}`], i] as [string, string[], number])),
    tacAudit('audit-reset-after-two', [['a', ['1'], 1], ['b', ['2'], 2], ['c', ['3'], 3]], 2),
    tacAudit('audit-reset-at-end', [['a', ['1'], 1]], 1),
]);