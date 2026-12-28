/**
 * TypeScript and Rust must give the same numbers. `scripts/export-rust-parity-fixtures.ts` writes the fixtures from the
 * TypeScript code and the Rust tests check against them. This checks today's TypeScript against the same files, each as
 * exactly as the Rust test that uses it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asArr, asNum, asObj, asStr, compare, fixtureReader, kline, replayCase, type Bar } from './helpers/fixtureCases';
import { installStorageShim, installWindowShim, installDocumentShim } from './helpers/testEnvironment';

// Same shims, same order, as the exporter: these modules reach storage/timers
// at import time.
installStorageShim();
installWindowShim({ timers: true, forwardTimerArgs: true, intervals: true });
installDocumentShim();

const rr = await import('../src/utils/riskReward');
const ci = await import('../src/services/trade/chartIndicators');
const sig = await import('../src/services/signals/signalResolver');
const acc = await import('../src/services/signals/signalAccuracy');
const lane = await import('../src/services/signals/baselineLane');
const tm = await import('../src/services/market/tradeMathCore');
const der = await import('../src/services/market/derivativesCore');
const vp = await import('../src/services/market/volumeProfileCore');
const replay = await import('../src/services/market/setupReplayCore');
const csv = await import('../src/services/tracking/csvFillImportCore');

const FIXTURE_DIR = join('crates', 'august-core', 'tests', 'fixtures');
const cases = fixtureReader(FIXTURE_DIR);

// ─── deterministic tapes, as the exporter and the Rust tests rebuild them ──

const T0 = 2_000_000_000_000;
const BAR = 300_000;

const replayBars = (): Bar[] => Array.from({ length: 60 }, (_, i) => {
    const t = i * BAR;
    if (i === 39) return kline(t, 98, 99, 93, 94);
    if (i === 40) return kline(t, 94, 97, 93.5, 96);
    if (i === 41) return kline(t, 96, 120, 80, 115);
    return kline(t, 100, 101, 95, 100);
});

const candle = (time: number, open: number, high: number, low: number, close: number) =>
    ({ time, open, high, low, close });
const coarse = (rows: number[][]): ReturnType<typeof candle>[] =>
    rows.map(([open, high, low, close], i) => candle(T0 + i * BAR, open, high, low, close));

const tape600 = (): ReturnType<typeof candle>[] => Array.from({ length: 600 }, (_, i) => {
    const close = 100 * (1 + 0.02 * Math.sin(i / 9) + 0.012 * Math.sin(i / 2.3) + 0.0002 * i);
    return candle(T0 + i * BAR, close, close * 1.001, close * 0.999, close);
});

const bracket = (over: Record<string, unknown> = {}) =>
    ({ direction: 'Long', entry: 100, stop: 99, target: 101, emittedAt: T0, expiresAt: T0 + 2 * BAR, ...over });

const flatTape = (): Bar[] => Array.from({ length: 40 }, (_, i) => kline(i * 900_000, 100, 100, 100, 100));
const tradeInput = { entry: 100, stopLoss: 98, takeProfits: [104, 108], takeProfitWeights: [0.5, 0.5], equityUsd: 10_000, riskPercent: 1, leverage: 5, direction: 'Long' };
const replayInput = { symbol: 'BTCUSDT', interval: '5m', setup: 'trend_pullback', direction: 'Long', stopAtrMult: 1.5, targetR: 2 };

// ─── risk_reward.json (crates/august-core/src/math.rs) ─────────────────────

test('rust parity: risk_reward.json', () => {
    for (const c of cases('risk_reward.json')) {
        replayCase(c.name, () => {
            const i = asObj(c.input);
            let actual: unknown;
            switch (c.name) {
                case 'nearest-target-wins':
                    actual = rr.plannedRiskReward({ entry: asNum(i.entry), stopLoss: asNum(i.stop), takeProfits: asArr(i.takeProfits) as number[] });
                    break;
                case 'junk-levels':
                case 'entry-equals-stop':
                    actual = rr.plannedRiskReward({ entry: i.entry, stopLoss: i.stopLoss, takeProfits: asArr(i.takeProfits) } as never);
                    break;
                case 'tie-keeps-first':
                    actual = rr.nearestTargetPrice(asNum(i.entry), asArr(i.takeProfits) as number[]);
                    break;
                case 'targets-by-distance':
                    actual = rr.targetsByDistance(asNum(i.entry), asArr(i.takeProfits) as number[]);
                    break;
                case 'inverted-long-is-refused':
                case 'short-with-nonpositive-target':
                case 'short-valid':
                    actual = rr.plannedRiskRewardSigned(i as never);
                    break;
                case 'distances':
                    actual = rr.riskRewardDistances(i as never);
                    break;
                default:
                    throw new Error('unhandled fixture case');
            }
            compare(actual, c.expected, c.name);
        });
    }
});

// ─── indicators.json (crates/august-core/src/indicators.rs) ────────────────────

test('rust parity: indicators.json', () => {
    for (const c of cases('indicators.json')) {
        replayCase(c.name, () => {
            const i = asObj(c.input);
            switch (c.name) {
                case 'sma-warmup':
                case 'ema-seed':
                case 'rsi-wilder':
                case 'atr-wilder':
                case 'bollinger':
                case 'macd':
                case 'tsi':
                case 'vwap-session-utc':
                case 'vwap-anchored': {
                    let actual: unknown;
                    if (c.name === 'sma-warmup') actual = ci.smaSeries(asArr(i.values) as number[], asNum(i.period));
                    else if (c.name === 'ema-seed') actual = ci.emaSeries(asArr(i.values) as number[], asNum(i.period));
                    else if (c.name === 'rsi-wilder') actual = ci.rsiSeries(asArr(i.closes) as number[], asNum(i.period));
                    else if (c.name === 'atr-wilder') actual = ci.atrSeries(asArr(i.highs) as number[], asArr(i.lows) as number[], asArr(i.closes) as number[], asNum(i.period));
                    else if (c.name === 'bollinger') actual = ci.bollingerSeries(asArr(i.closes) as number[], asNum(i.period), asNum(i.mult));
                    else if (c.name === 'macd') actual = ci.macdSeries(asArr(i.closes) as number[]);
                    else if (c.name === 'tsi') actual = ci.tsiSeries(asArr(i.closes) as number[]);
                    else actual = ci.vwapSeries(asArr(i.candles) as never, (i.anchorTime ?? null) as number | null);
                    compare(actual, c.expected, c.name, 'close');
                    break;
                }
                default:
                    throw new Error('unhandled fixture case');
            }
        });
    }
});

// ─── signals.json (crates/august-core/src/signals.rs) ──────────────────────

test('rust parity: signals.json', () => {
    for (const c of cases('signals.json')) {
        replayCase(c.name, () => {
            const i = asObj(c.input);
            let actual: unknown;
            switch (c.name) {
                case 'resolve-won':
                case 'resolve-lost':
                case 'resolve-expired':
                case 'resolve-never-triggered':
                case 'drill-entry-before-target':
                case 'drill-entry-before-stop':
                    actual = sig.resolveSignal(i.signal as never, asArr(i.coarse) as never, asArr(i.drill) as never, asNum(i.now));
                    break;
                case 'drill-waits-for-entry-minute':
                    // Where the fixture says null, the exporter's clock was before the bars. Use the signal's own time
                    // instead, as Rust does.
                    actual = sig.resolveSignal(i.signal as never, asArr(i.coarse) as never, asArr(i.drill) as never, T0);
                    break;
                case 'won-long-excursion':
                case 'ambiguous-stop-first':
                case 'gap-stop':
                case 'never-triggered': {
                    const now = c.name === 'never-triggered' ? T0 + 4 * BAR : T0 + 10 * BAR;
                    const b = bracket({ stop: 95, target: 110 });
                    actual = sig.resolveSignal(b as never, coarse(asArr(i.bars) as number[][]) as never, [], now);
                    break;
                }
                case 'empty-tape-before-expiry':
                    actual = sig.resolveSignal(bracket() as never, [], [], T0 + BAR);
                    break;
                case 'empty-tape-after-expiry':
                    actual = sig.resolveSignal(bracket() as never, [], [], T0 + 4 * BAR);
                    break;
                case 'wilson':
                case 'wilson-empty': {
                    const pair = asArr(i);
                    actual = acc.wilsonInterval95(asNum(pair[0]), asNum(pair[1]));
                    break;
                }
                case 'compare-thin':
                    actual = acc.compareToRule(Array.from({ length: asNum(i.pairs) }, () => ({ outcomeR: 1, base: { ruleExpectancyR: 0 } }) as never));
                    break;
                case 'compare-beats':
                    actual = acc.compareToRule(Array.from({ length: asNum(i.n) }, (_, idx) => ({ outcomeR: idx % 3 === 0 ? -1 : 1.5, base: { ruleExpectancyR: 0.1 } }) as never));
                    break;
                case 'base-rate-next-open':
                    actual = acc.baseRateFor(bracket() as never, asArr(i.candles) as never);
                    break;
                case 'momentum-lane': {
                    const tape = tape600();
                    const entries = lane.momentumEntryIndices(tape as never);
                    const baseline = lane.momentumBaselineFor(tape as never);
                    assert.ok(baseline, 'momentum baseline exists on the exporter tape');
                    actual = { entries, lane: baseline, outcomeRs: lane.resolveLongLane(baseline.rule, tape as never, entries).outcomeRs };
                    break;
                }
                case 'momentum-thin-tape':
                    actual = lane.momentumBaselineFor(tape600().slice(0, asNum(i.candles)) as never);
                    break;
                default:
                    throw new Error('unhandled fixture case');
            }
            compare(actual, c.expected, c.name, 'close');
        });
    }
});

// ─── smc_structure.json (crates/august-core/src/smc.rs) ───────────────────

test('rust parity: smc_structure.json', async () => {
    const smc = { ...await import('../src/services/market/structure/structureRead'), ...await import('../src/services/market/structure/candles') };
    const swing = await import('../src/services/market/swingStructureCore');
    const { smcExpected } = await import('./helpers/smcExpected');
    for (const c of cases('smc_structure.json')) {
        replayCase(c.name, () => {
            const { candles, currentPrice } = c.input as { candles: Parameters<typeof smcExpected>[2]; currentPrice: number };
            assert.deepEqual(smcExpected(smc, swing, candles, currentPrice), c.expected);
        });
    }
});

// ─── market_replay.json (crates/august-core/src/market.rs + replay.rs) ────

test('rust parity: market_replay.json', () => {
    for (const c of cases('market_replay.json')) {
        replayCase(c.name, () => {
            const i = asObj(c.input);
            let actual: unknown;
            switch (c.name) {
                case 'replay-sample-trend_pullback':
                case 'replay-sample-sweep_structure_shift':
                case 'replay-sample-absorption_reversal':
                    actual = replay.runSetupReplay(asArr(i.candles) as never, asObj(i.replay) as never);
                    break;
                case 'trade-math-blended':
                    actual = tm.computeTradeMath(tradeInput as never, flatTape() as never);
                    break;
                case 'trade-math-refuse-nan':
                    actual = tm.computeTradeMath({ ...tradeInput, entry: NaN } as never, flatTape() as never);
                    break;
                case 'trade-math-refuse-negative-stop':
                    actual = tm.computeTradeMath({ ...tradeInput, stopLoss: -1 } as never, flatTape() as never);
                    break;
                case 'trade-math-inverted':
                    actual = tm.computeTradeMath({ ...tradeInput, stopLoss: 101, takeProfits: [99] } as never, flatTape() as never);
                    break;
                case 'funding-drag-zero-short':
                    actual = tm.computeFundingDrag({ entry: 100, stopLoss: 105, fundingRate: 0, settlements: 3, side: 'Short' } as never);
                    break;
                case 'funding-drag-long':
                    actual = tm.computeFundingDrag({ entry: 100, stopLoss: 95, fundingRate: 0.0001, settlements: 3, side: 'Long' } as never);
                    break;
                case 'funding-ascending-sort':
                    actual = der.fundingState(
                        [{ t: 1000, rate: 0.0001 }, { t: 1001, rate: 0.0001 }, { t: 1002, rate: 0.0001 }, { t: 1003, rate: 0.0005 }, { t: 1004, rate: 0.0005 }, { t: 1005, rate: 0.0005 }],
                        null,
                        [{ t: 1, close: 100 }, { t: 2, close: 101 }, { t: 3, close: 102 }],
                        null,
                        2000,
                    );
                    break;
                case 'oi-price-divergence':
                    actual = der.oiPriceState(
                        [{ t: 1, close: 100 }, { t: 2, close: 101 }, { t: 3, close: 102 }, { t: 4, close: 103 }],
                        [{ t: 1, oi: 1000 }, { t: 2, oi: 990 }, { t: 3, oi: 980 }, { t: 4, oi: 970 }],
                    );
                    break;
                case 'liquidation-bands-stressed':
                    actual = der.liquidationRisk({ liquidationsUsd: 30, oiUsd: 1000, dominantSide: 'longs' });
                    break;
                case 'liquidation-bands-cascade':
                    actual = der.liquidationRisk({ liquidationsUsd: 60, oiUsd: 1000, dominantSide: 'shorts' });
                    break;
                case 'liquidation-unavailable':
                    actual = der.liquidationRisk({ liquidationsUsd: 10, oiUsd: 0, dominantSide: null });
                    break;
                case 'volume-profile-tie':
                    actual = vp.buildVolumeProfile(
                        [kline(0, 100, 101, 99, 100, 5), kline(1, 101, 102, 100, 101, 5), kline(2, 102, 103, 101, 102, 5), kline(3, 103, 104, 102, 103, 5), kline(4, 104, 105, 103, 104, 5)],
                        { bins: 8 },
                    );
                    break;
                case 'session-pocs-previous-day':
                    actual = vp.sessionPocs(
                        [{ label: 'previous_utc_day', startMs: 0, endMs: 1000 }],
                        [kline(500, 100, 102, 98, 101, 3), kline(600, 101, 103, 99, 102, 3), kline(700, 102, 104, 100, 103, 3), kline(800, 103, 105, 101, 104, 3), kline(900, 104, 106, 102, 105, 3), kline(1000, 105, 107, 103, 106, 3)],
                        48,
                    );
                    break;
                case 'naked-pocs':
                    actual = vp.nakedPocs(
                        [{ label: 'w', startMs: 0, endMs: 1000, poc: 100, pocShare: 0.5 }],
                        [kline(2000, 100, 101, 99, 100, 1)],
                        1500,
                    );
                    break;
                case 'replay-stop-first':
                    actual = replay.runSetupReplay(replayBars() as never, i as never);
                    break;
                case 'replay-lookahead': {
                    const replaced = replayBars().map((b, idx) => (idx >= 42 ? kline(idx * BAR, 500, 900, 10, 800) : b));
                    actual = replay.runSetupReplay(replaced as never, i as never);
                    break;
                }
                case 'replay-unknown-setup':
                    actual = replay.runSetupReplay(replayBars() as never, { ...replayInput, setup: 'magic_unicorn' } as never);
                    break;
                case 'replay-insufficient':
                    actual = replay.runSetupReplay(replayBars().slice(0, 39) as never, replayInput as never);
                    break;
                default:
                    throw new Error('unhandled fixture case');
            }
            compare(actual, c.expected, c.name);
        });
    }
});

// ─── csv_import.json (crates/august-core/src/csv_import.rs) ────────────────────

test('rust parity: csv_import.json', () => {
    for (const c of cases('csv_import.json')) {
        replayCase(c.name, () => compare(csv.parseExchangeFillsCsv(asStr(c.input)), c.expected, c.name));
    }
});

// ─── coverage: a fixture the Rust side pins must have a replay here ────────

const COVERED_FIXTURES = new Set([
    'risk_reward.json',
    'indicators.json',
    'signals.json',
    'market_replay.json',
    'csv_import.json',
    'smc_structure.json',
]);

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return entry.name === 'target' || entry.name === 'node_modules' ? [] : walk(join(dir, entry.name));
    return [join(dir, entry.name)];
});

test('every fixture a Rust source pins is replayed in this file', () => {
    const rust = walk(join('crates'))
        .filter(file => file.endsWith('.rs'))
        .map(file => readFileSync(file, 'utf8'))
        .join('\n');
    for (const file of readdirSync(FIXTURE_DIR).filter(name => name.endsWith('.json'))) {
        if (!rust.includes(file)) continue;
        assert.ok(COVERED_FIXTURES.has(file), `${file} is pinned by a Rust test but has no replay here`);
    }
});
