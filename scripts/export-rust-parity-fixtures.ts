/**
 * Writes the expected results for the Rust tests to crates/august-core/tests/fixtures/, by running the TypeScript code.
 * A Rust twin that differs then fails `cargo test --workspace`.
 * Every time and input is fixed, so the files change only when the code does.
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
import * as sig from '../src/services/signals/signalResolver';
import * as acc from '../src/services/signals/signalAccuracy';
import * as lane from '../src/services/signals/baselineLane';
import * as tm from '../src/services/market/tradeMathCore';
import * as der from '../src/services/market/derivativesCore';
import * as vp from '../src/services/market/volumeProfileCore';
import * as replay from '../src/services/market/setupReplayCore';
import * as csv from '../src/services/tracking/csvFillImportCore';
import * as candleReads from '../src/services/market/structure/candles';
import * as structureRead from '../src/services/market/structure/structureRead';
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

// ─── indicators: chartIndicators ───────────────────────────────────────────────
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
// Each case has all inputs, so one Rust loop can run them, and every result is covered. `drill` has the 1m candles of
// the bar that touches both entry and target.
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
// 500 bars from a fixed random series, on which both setups win and lose.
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
// Every 19th bar has much volume and little movement, in a range: what the absorption setup needs.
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
// Tapes of 1h bars. Together these seeds set off every detector on both sides.
const mirrored = (k: any): any => ({ ...k, open: +(200 - k.open).toFixed(4), high: +(200 - k.low).toFixed(4), low: +(200 - k.high).toFixed(4), close: +(200 - k.close).toFixed(4), takerBuyVolume: +(k.volume - k.takerBuyVolume).toFixed(2) });
write('smc_structure.json', [1, 2, 5, -5, 13, 33, 47, 252].map(seed => {
    const candles = seededTape(Math.abs(seed), 130).map(k => ({ ...k, time: k.time * 12 })).map(k => (seed < 0 ? mirrored(k) : k));
    const currentPrice = candles.at(-1).close;
    return { name: `tape${seed < 0 ? '-mirrored' : ''}-${Math.abs(seed)}`, input: { candles, currentPrice }, expected: smcExpected({ ...structureRead, ...candleReads }, swing, candles, currentPrice) };
}));

// ─── CSV import ────────────────────────────────────────────────────────────────
const binance = 'Symbol,Side,Realized Profit,Price,Qty,Fee,Date(UTC)\nBTCUSDT,BUY,125.50,64000,0.01,1.25,2026-11-03 14:21:07\nETHUSDT,SELL,-40.00,3100,0.20,0.60,2026-11-04 09:00:00';
const generic = 'symbol,side,entry,exit,pnl,size,fee,timestamp,notes\nSOLUSDT,short,150,145,22.5,10,0.3,2026-11-07T12:00:00Z,"scaled out, two fills"';
const bybitPosSide = 'symbol,side,posside,entry price,closed pnl,fee,time\nBTCUSDT,SELL,LONG,100,25,0.5,2024-01-01 00:00:00';
write('csv_import.json', [
    { name: 'csv-binance-two-rows', input: binance, expected: csv.parseExchangeFillsCsv(binance) },
    { name: 'csv-generic-quoted-notes', input: generic, expected: csv.parseExchangeFillsCsv(generic) },
    { name: 'csv-posside-wins', input: bybitPosSide, expected: csv.parseExchangeFillsCsv(bybitPosSide) },
    { name: 'csv-bom-crlf-same-as-plain', input: '\uFEFF' + binance.replace(/\n/g, '\r\n'), expected: csv.parseExchangeFillsCsv('\uFEFF' + binance.replace(/\n/g, '\r\n')) },
]);
