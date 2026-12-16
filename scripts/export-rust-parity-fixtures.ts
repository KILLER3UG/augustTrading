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
import * as paper from '../src/services/paper/paperCore';
import * as csv from '../src/services/tracking/csvFillImportCore';
import * as pe from '../src/services/tracking/paperExecution';
import * as cb from '../src/services/learning/caseBook';
import * as dr from '../src/services/learning/deskRules';
import * as mem from '../src/services/learning/memoryRecallCore';
import * as oe from '../src/services/backtesting/outcomeEngine';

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
    { name: 'compare-thin', input: { pairs: 5 }, expected: acc.compareToRule(Array.from({ length: 5 }, (_, i) => ({ outcomeR: 1, base: { ruleExpectancyR: 0 } }) as any)) },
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
const sampleCase = (setup: string) => {
    const input = { symbol: 'BTCUSDT', interval: '5m', setup, direction: 'both', lookbackBars: 500, stopAtrMult: 1.5, targetR: 2 } as any;
    return { name: `replay-sample-${setup}`, input: { candles: sampleTape, replay: input }, expected: replay.runSetupReplay(sampleTape, input) };
};
write('market_replay.json', [
    sampleCase('trend_pullback'),
    sampleCase('sweep_structure_shift'),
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

// ─── paper & CSV ─────────────────────────────────────────────────────────
const papers = paper.createPaperAccount({ startingBalanceUsd: 10_000 }, T0);
const kill = paper.createPaperAccount({ startingBalanceUsd: 10_000, dailyDrawdownKillSwitchPct: 3 }, T0);
const killAfter: any = { ...kill, cashBalanceUsd: 9_700, dayStartEquityUsd: 10_000, dayKey: paper.utcDayKey(T0) };
const killOutcome = paper.evaluatePaperTick(killAfter, { symbol: 'BTCUSDT', timestamp: T0, price: 100, markPrices: { BTCUSDT: 100 } });
const binance = 'Symbol,Side,Realized Profit,Price,Qty,Fee,Date(UTC)\nBTCUSDT,BUY,125.50,64000,0.01,1.25,2026-11-03 14:21:07\nETHUSDT,SELL,-40.00,3100,0.20,0.60,2026-11-04 09:00:00';
const generic = 'symbol,side,entry,exit,pnl,size,fee,timestamp,notes\nSOLUSDT,short,150,145,22.5,10,0.3,2026-11-07T12:00:00Z,"scaled out, two fills"';
const bybitPosSide = 'symbol,side,posside,entry price,closed pnl,fee,time\nBTCUSDT,SELL,LONG,100,25,0.5,2024-01-01 00:00:00';
write('paper_csv.json', [
    { name: 'normalize-config-clamps', expected: paper.normalizePaperConfig({ startingBalanceUsd: 50, maxLeverage: 12.9, maxConcurrentPositions: NaN, makerFeeBps: 999, enabled: false } as any) },
    { name: 'funding-slots-boundaries', input: [T0 + 27_000_000, T0 + 59_400_000], expected: paper.utcFundingSlotsBetween(T0 + 27_000_000, T0 + 59_400_000) },
    { name: 'funding-slots-empty', input: [T0, T0], expected: paper.utcFundingSlotsBetween(T0, T0) },
    { name: 'isolated-liquidation-long-10x', input: [100, 'long', 10], expected: paper.isolatedLiquidationPrice(100, 'long', 10) },
    { name: 'isolated-liquidation-short-10x', input: [100, 'short', 10], expected: paper.isolatedLiquidationPrice(100, 'short', 10) },
    { name: 'sizing-notional', input: { entryPrice: 100, stopLoss: 99, side: 'long', equityUsd: 10_000, freeMarginUsd: 10_000, notionalUsd: 500, leverage: 5, limits: paper.DEFAULT_PAPER_RISK_LIMITS }, expected: paper.resolvePaperSizing({ entryPrice: 100, stopLoss: 99, side: 'long', equityUsd: 10_000, freeMarginUsd: 10_000, notionalUsd: 500, leverage: 5, limits: paper.DEFAULT_PAPER_RISK_LIMITS } as any) },
    { name: 'sizing-risk-exceeded', input: { riskPct: 5 }, expected: paper.resolvePaperSizing({ entryPrice: 100, stopLoss: 99, side: 'long', equityUsd: 10_000, freeMarginUsd: 10_000, leverage: 5, riskPct: 5, limits: paper.DEFAULT_PAPER_RISK_LIMITS } as any) },
    { name: 'sizing-invalid-geometry', input: { stopLoss: 100 }, expected: paper.resolvePaperSizing({ entryPrice: 100, stopLoss: 100, side: 'long', equityUsd: 10_000, freeMarginUsd: 10_000, notionalUsd: 500, leverage: 5, limits: paper.DEFAULT_PAPER_RISK_LIMITS } as any) },
    { name: 'fill-l2-walk', input: { notionalUsd: 500, quote: { depth: { asks: [{ price: 100.1, qty: 10 }], bids: [{ price: 99.9, qty: 10 }] } } }, expected: paper.resolveMarketFill('long', 500, { depth: { asks: [{ price: 100.1, qty: 10 }], bids: [{ price: 99.9, qty: 10 }] } } as any) },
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
    { name: 'coin-fold', input: ['btcusdt', 'ETH-USDT-SWAP', 'SOL/USDT', ''], expected: ['btcusdt', 'ETH-USDT-SWAP', 'SOL/USDT', ''].map(cb.coinOf) },
    { name: 'regime-fold', input: ['bull', 'Choppy range', 'neutral', '', 42], expected: ['bull', 'Choppy range', 'neutral', '', 42].map(x => cb.normaliseRegime(x)) },
    { name: 'similarity-direction-filter', input: { q: query, c: tradeCase({ dir: 'short' }) }, expected: cb.caseSimilarity(tradeCase({ dir: 'short' }), query) },
    { name: 'similarity-weighted', input: { q: query, c: tradeCase({}) }, expected: cb.caseSimilarity(tradeCase({}), query) },
    { name: 'recall-summary', input: { cases: recallCases, q: query }, expected: cb.similarCases(recallCases, query) },
    { name: 'wilson-bars', input: [[0, 8], [1, 8], [8, 8], [7, 8]], expected: [[0, 8], [1, 8], [8, 8], [7, 8]].map(([k, n]) => dr.wilson(k, n)) },
    { name: 't-crit', input: [7, 100], expected: [dr.tCrit95(7), dr.tCrit95(100)] },
    { name: 'mean-r-bounds', input: [-1, -1, -1, -1, -1, -1, -1, -1], expected: dr.meanRBounds([-1, -1, -1, -1, -1, -1, -1, -1]) },
    { name: 'situation-table-drops-anecdotes', input: { cases: 6 }, expected: cb.situationTable([...Array.from({ length: 5 }, (_, i) => tradeCase({ id: 'l' + i })), tradeCase({ id: 's', dir: 'short' })]) },
]);

// ─── memory recall ───────────────────────────────────────────────────────
const recallCase = (name: string, input: any) => ({ name, input, expected: mem.selectPreTurnMemories(input) });
const failureCase = (name: string, input: any) => ({ name, input, expected: mem.selectFailureEpisodes(input) });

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

