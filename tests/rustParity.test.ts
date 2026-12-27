/**
 * The two-language parity gate: TypeScript is the oracle on BOTH sides.
 *
 * `scripts/export-rust-parity-fixtures.ts` writes
 * `crates/august-core/tests/fixtures/*.json` from the REAL TypeScript modules, and
 * the Rust ports assert against those files. That pins Rust to TS, but nothing
 * pinned TS to the same files: a TS module could drift (or a fixture could be
 * regenerated from a changed module and the Rust side updated) while the TS
 * suite stayed green. This suite replays every fixture case through the CURRENT
 * TS implementation and compares it with the fixture's own expected value,
 * using the comparison policy of the Rust test that owns the fixture:
 *
 *   fixture                Rust policy                         here
 *   risk_reward.json       assert_eq (exact)                   exact
 *   indicators.json        series 1e-9 * max(|want|, 1)        close (exact scalars)
 *   signals.json           assert_close 1e-9 * max(|want|, 1)  close, exact keys
 *   learning.json          1e-12 * max(|a|, |b|, 1)             learning
 *   market_replay.json     per-field assert_eq                  exact
 *   paper_csv.json         json_eq (exact numbers)             exact
 *   paper_execution.json   assert_num (exact, NaN-aware)       exact, NaN-aware
 *   outcome_engine.json    assert_num (exact, NaN-aware)       exact, NaN-aware
 *   memory_recall.json     assert_eq of the typed result        exact
 *   context_window.json    assert_eq (exact)                    exact
 *   tool_arg_coercion.json js_eq (bit numbers, key order free)   tagged exact
 *
 * The fixture stores some inputs only as a summary (`{ bars: 30 }`) or as a
 * partial override; those are rebuilt here exactly as the exporter built them
 * (and as the Rust test rebuilds them), so each case replays the same call on
 * the same deterministic tape.
 *
 * A case this file does not know how to replay FAILS on purpose: adding a case
 * to a fixture means adding its replay here.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installStorageShim, installWindowShim, installDocumentShim } from './helpers/testEnvironment';

// Same shims, same order, as the exporter: these modules reach storage/timers
// at import time.
installStorageShim();
installWindowShim({ timers: true, forwardTimerArgs: true, intervals: true });
installDocumentShim();

const rr = await import('../src/utils/riskReward');
const ci = await import('../src/services/trade/chartIndicators');
const ta = await import('../src/services/analysis/taLibrary');
const sig = await import('../src/services/signals/signalResolver');
const acc = await import('../src/services/signals/signalAccuracy');
const lane = await import('../src/services/signals/baselineLane');
const tm = await import('../src/services/market/tradeMathCore');
const der = await import('../src/services/market/derivativesCore');
const vp = await import('../src/services/market/volumeProfileCore');
const replay = await import('../src/services/market/setupReplayCore');
const paper = {
    ...await import('../src/services/paper/paperCore'),
    ...await import('../src/services/paper/paperSizing'),
    ...await import('../src/services/paper/paperFundingCharge'),
    ...await import('../src/services/paper/paperTick'),
};
const csv = await import('../src/services/tracking/csvFillImportCore');
const pe = await import('../src/services/tracking/paperExecution');
const cb = {
    ...await import('../src/services/learning/caseBook/tradeCase'),
    ...await import('../src/services/learning/caseBook/similarCases'),
    ...await import('../src/services/learning/caseBook/situationTable'),
};
const dr = await import('../src/services/learning/deskReview/gradeDeskRules');
const oe = await import('../src/services/backtesting/outcomeEngine');
const { selectPreTurnMemories } = await import('../src/services/learning/turnRecall/recallMemories');
const { selectFailureEpisodes } = await import('../src/services/learning/turnRecall/recallFailures');
const cw = await import('../src/utils/contextWindow');
const tac = await import('../src/services/analysis/toolArgCoercionCore');

// ─── fixtures ───────────────────────────────────────────────────────────────

interface FixtureCase {
    name: string;
    input?: unknown;
    expected: unknown;
}

const FIXTURE_DIR = join('crates', 'august-core', 'tests', 'fixtures');
const fixtureCache = new Map<string, FixtureCase[]>();

const cases = (file: string): FixtureCase[] => {
    const hit = fixtureCache.get(file);
    if (hit) return hit;
    const doc = JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf8')) as { cases: FixtureCase[] };
    fixtureCache.set(file, doc.cases);
    return doc.cases;
};

/** Run one case; a failure is prefixed with the fixture case it came from. */
const replayCase = (label: string, fn: () => void): void => {
    try {
        fn();
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`${label}: ${message}`, { cause: err });
    }
};

// ─── the comparison policies ────────────────────────────────────────────────

type NumberMode = 'exact' | 'close' | 'learning';

const numbersMatch = (got: number, want: number, mode: NumberMode): boolean => {
    if (Number.isNaN(got) || Number.isNaN(want)) return Number.isNaN(got) && Number.isNaN(want);
    if (mode === 'close') return Math.abs(got - want) <= 1e-9 * Math.max(Math.abs(want), 1);
    // learning.json: close() in crates/august-core/src/learning.rs.
    if (mode === 'learning') return got === want || Math.abs(got - want) <= 1e-12 * Math.max(Math.abs(got), Math.abs(want), 1);
    return got === want;
};

const show = (v: unknown): string => {
    if (typeof v === 'number' && Number.isNaN(v)) return 'NaN';
    if (v === undefined) return 'undefined';
    try {
        return JSON.stringify(v) ?? String(v);
    } catch {
        return String(v);
    }
};

/**
 * Deep compare with the Rust policies. Expected keys are always checked; with
 * `exactKeys` the actual object may not carry anything else (the Rust tests that
 * require equal key sets). An expected null accepts null, undefined or NaN -
 * the three TS spellings of "no value" that Rust reads as Option::None / NaN.
 */
const compare = (got: unknown, want: unknown, path: string, mode: NumberMode = 'exact', exactKeys = true): void => {
    if (want === null) {
        assert.ok(got === null || got === undefined, `${path}: expected null, got ${show(got)}`);
        return;
    }
    if (want === undefined) {
        // An absent field in the fixture is Option::None / an optional TS field.
        assert.ok(got === undefined || got === null, `${path}: expected no value, got ${show(got)}`);
        return;
    }
    if (typeof want === 'number') {
        assert.equal(typeof got, 'number', `${path}: expected a number, got ${show(got)}`);
        assert.ok(numbersMatch(got as number, want, mode), `${path}: ${show(got)} != ${show(want)}`);
        return;
    }
    if (typeof want === 'string' || typeof want === 'boolean') {
        assert.equal(got, want, path);
        return;
    }
    if (Array.isArray(want)) {
        assert.ok(Array.isArray(got), `${path}: expected an array, got ${show(got)}`);
        assert.equal(got.length, want.length, `${path}: array length`);
        want.forEach((w, i) => compare(got[i], w, `${path}[${i}]`, mode, exactKeys));
        return;
    }
    assert.ok(want !== null && typeof want === 'object', `${path}: unsupported expected ${show(want)}`);
    assert.ok(got !== null && typeof got === 'object' && !Array.isArray(got), `${path}: expected an object, got ${show(got)}`);
    const g = got as Record<string, unknown>;
    const w = want as Record<string, unknown>;
    if (exactKeys) {
        const gotKeys = Object.keys(g).filter(k => g[k] !== undefined).sort();
        const wantKeys = Object.keys(w).sort();
        assert.deepEqual(gotKeys, wantKeys, `${path}: object keys`);
    }
    for (const key of Object.keys(w)) compare(g[key], w[key], `${path}.${key}`, mode, exactKeys);
};

// ─── input access (fixtures are untyped JSON) ───────────────────────────────

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json => v as Json;
const asArr = (v: unknown): unknown[] => v as unknown[];
const asNum = (v: unknown): number => v as number;
const asStr = (v: unknown): string => v as string;

// ─── deterministic tapes, as the exporter and the Rust tests rebuild them ──

interface Bar {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
}

const T0 = 2_000_000_000_000;
const BAR = 300_000;

const kline = (time: number, open: number, high: number, low: number, close: number, volume = 10): Bar =>
    ({ time, open, high, low, close, volume });

/** The exporter's shared wave tape (also crates/august-core/src/ta.rs › wave_bars). */
const waveBars = (n: number): Bar[] => Array.from({ length: n }, (_, i) => {
    const close = 100 + i + Math.sin(i / 3) * 2;
    return kline(i * 3_600_000, close - 0.5, close + 1, close - 1, close);
});
const flatBars = (n: number): Bar[] => Array.from({ length: n }, (_, i) => kline(i * 3_600_000, 100, 100, 100, 100, 1));
const rampBars = (n: number): Bar[] => Array.from({ length: n }, (_, i) => kline(i * 3_600_000, i + 1, i + 1, i + 1, i + 1, 1));
const fallingBars = (n: number): Bar[] => Array.from({ length: n }, (_, i) => {
    const p = 200 - i;
    return kline(i * 3_600_000, p, p + 1, p - 1, p, 5);
});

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

const tradeCase = (over: Record<string, unknown> = {}): never => ({
    id: 'c1', kind: 'signal', coin: 'SOL', dir: 'long', at: 1_700_000_000_000,
    situation: { regime: 'range', session: 'Asia' }, r: 1, movePct: 2, worked: true, note: '',
    ...over,
} as never);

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

// ─── indicators.json (crates/august-core/src/indicators.rs + ta.rs) ────────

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
                case 'stc-is-a-real-oscillator':
                    compare(ta.schaffTrendCycle(waveBars(asNum(i.bars)) as never), c.expected, c.name);
                    break;
                case 'dema-warmup-zero':
                    compare(ta.dema(waveBars(asNum(i.bars)) as never, 20), c.expected, c.name);
                    break;
                case 'tema-warmup-zero':
                    compare(ta.tema(waveBars(asNum(i.bars)) as never, 20), c.expected, c.name);
                    break;
                case 'zigzag-flat':
                    compare(ta.zigzag(flatBars(asNum(i.bars)) as never, 5), c.expected, c.name);
                    break;
                case 'zigzag-turns':
                    compare(ta.zigzag(asArr(i.closes).map((c, idx) => kline(idx, asNum(c), asNum(c), asNum(c), asNum(c))) as never, 5), c.expected, c.name);
                    break;
                case 'supertrend-falling':
                    compare(ta.superTrend(fallingBars(asNum(i.bars)) as never, 10, 3), c.expected, c.name);
                    break;
                case 'pivots':
                case 'pivots-daily': {
                    const bars = asArr(i.bars).map((b, idx) => {
                        const row = asObj(b);
                        const time = row.time === undefined ? idx : asNum(row.time);
                        return kline(time, asNum(row.open), asNum(row.high), asNum(row.low), asNum(row.close));
                    });
                    compare(ta.pivotPoints(bars as never), c.expected, c.name);
                    break;
                }
                case 'dpo':
                    compare(ta.dpo(rampBars(asNum(i.bars)) as never, asNum(i.period)), c.expected, c.name);
                    break;
                case 'historical-volatility-hourly': {
                    const bars = Array.from({ length: asNum(i.bars) }, (_, idx) => kline(idx * 3_600_000, 100, 101, 99, 100, 1));
                    compare(ta.historicalVolatility(bars as never, 20, true, 365), c.expected, c.name);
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
                    // The fixture records null from a wall clock earlier than the tape;
                    // the emission instant is the deterministic equivalent (same as Rust).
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
    const smc = await import('../src/utils/smcStructure');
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

// ─── paper_csv.json (crates/august-core/src/paper.rs + csv_import.rs) ─────

test('rust parity: paper_csv.json', () => {
    for (const c of cases('paper_csv.json')) {
        replayCase(c.name, () => {
            const i = asObj(c.input);
            let actual: unknown;
            if (c.name === 'normalize-config-clamps') {
                actual = paper.normalizePaperConfig({ startingBalanceUsd: 50, maxLeverage: 12.9, maxConcurrentPositions: NaN, makerFeeBps: 999, enabled: false } as never);
            } else if (c.name === 'funding-slots-boundaries' || c.name === 'funding-slots-empty') {
                const pair = asArr(i);
                actual = paper.utcFundingSlotsBetween(asNum(pair[0]), asNum(pair[1]));
            } else if (c.name.startsWith('isolated-liquidation-')) {
                const args = asArr(i);
                actual = paper.isolatedLiquidationPrice(asNum(args[0]), asStr(args[1]) as never, asNum(args[2]));
            } else if (c.name.startsWith('sizing-')) {
                // paper.rs › sizing: the fixture stores only the overrides over
                // the exporter's base input.
                const base: Json = {
                    entryPrice: 100, stopLoss: 99, side: 'long', equityUsd: 10_000, freeMarginUsd: 10_000,
                    leverage: 5, limits: paper.DEFAULT_PAPER_RISK_LIMITS,
                };
                for (const key of ['entryPrice', 'stopLoss', 'side', 'equityUsd', 'freeMarginUsd', 'riskPct', 'notionalUsd', 'leverage']) {
                    if (i[key] !== undefined) base[key] = i[key];
                }
                if (i.limits !== undefined) base.limits = i.limits;
                actual = paper.resolvePaperSizing(base as never);
            } else if (c.name === 'fill-l2-walk') {
                actual = paper.resolveMarketFill('long', asNum(i.notionalUsd), asObj(i.quote) as never);
            } else if (c.name === 'kill-switch-arms-on-equity-drawdown') {
                const outcome = paper.evaluatePaperTick(
                    asObj(i.account) as never,
                    { symbol: 'BTCUSDT', timestamp: T0, price: 100, markPrices: { BTCUSDT: 100 } } as never,
                );
                // paper.rs pins exactly these two fields.
                actual = { active: outcome.account?.killSwitchActive, events: outcome.events?.length ?? 0 };
            } else if (c.name.startsWith('csv-')) {
                actual = csv.parseExchangeFillsCsv(asStr(c.input));
            } else {
                throw new Error('unhandled fixture case');
            }
            compare(actual, c.expected, c.name);
        });
    }
});

// ─── paper_execution.json (crates/august-core/src/paper_execution.rs) ─────

/** Non-finite numbers are stored as sentinel strings; read them back. */
const revive = (v: unknown): unknown => {
    if (v === 'NaN') return NaN;
    if (v === 'Infinity') return Infinity;
    if (v === '-Infinity') return -Infinity;
    if (Array.isArray(v)) return v.map(revive);
    if (v !== null && typeof v === 'object') {
        return Object.fromEntries(Object.entries(v as Json).map(([k, x]) => [k, revive(x)]));
    }
    return v;
};

test('rust parity: paper_execution.json', () => {
    for (const c of cases('paper_execution.json')) {
        replayCase(c.name, () => {
            const input = revive(c.input);
            let actual: unknown;
            if (c.name === 'constants') {
                actual = { defaultAssumptions: pe.DEFAULT_PAPER_FILL_ASSUMPTIONS, receipt: pe.PAPER_EXECUTION_RECEIPT };
            } else if (c.name.startsWith('normalize-')) {
                actual = pe.normalizePaperFillAssumptions(input as never);
            } else if (c.name.startsWith('format-')) {
                actual = pe.formatPaperFillAssumptions(input as never);
            } else if (c.name.startsWith('is-simulated-')) {
                actual = pe.isSimulatedTrade(input as never);
            } else if (c.name.startsWith('filter-')) {
                const row = asObj(input);
                actual = pe.filterTradesBySimulationMode(row.trades as never, row.mode as never);
            } else if (c.name.startsWith('count-')) {
                actual = pe.countSimulatedTrades(input as never);
            } else if (c.name.startsWith('stats-')) {
                actual = pe.paperStatsExclusionNotice(input as number);
            } else if (c.name.startsWith('entry-')) {
                actual = pe.computePaperEntryFill(input as never);
            } else if (c.name.startsWith('exit-')) {
                actual = pe.computePaperExitFill(input as never);
            } else if (c.name.startsWith('netr-')) {
                actual = pe.computePaperNetR(input as never);
            } else {
                throw new Error('unhandled fixture case');
            }
            compare(actual, revive(c.expected), c.name);
        });
    }
});

// ─── learning.json (crates/august-core/src/learning.rs) ───────────────────

test('rust parity: learning.json', () => {
    for (const c of cases('learning.json')) {
        replayCase(c.name, () => {
            const i = asObj(c.input);
            let actual: unknown;
            switch (c.name) {
                case 'coin-fold':
                    actual = asArr(i).map(x => cb.coinOf(x as string));
                    break;
                case 'regime-fold':
                    actual = asArr(i).map(x => cb.normaliseRegime(x));
                    break;
                case 'similarity-direction-filter':
                case 'similarity-weighted':
                    actual = cb.caseSimilarity(i.c as never, i.q as never);
                    break;
                case 'recall-summary':
                    actual = cb.similarCases(asArr(i.cases) as never, i.q as never);
                    break;
                case 'wilson-bars':
                    actual = asArr(i).map(pair => {
                        const p = asArr(pair);
                        return dr.wilson(asNum(p[0]), asNum(p[1]));
                    });
                    break;
                case 't-crit': {
                    const dfs = asArr(i);
                    actual = [dr.tCrit95(asNum(dfs[0])), dr.tCrit95(asNum(dfs[1]))];
                    break;
                }
                case 'mean-r-bounds':
                    actual = dr.meanRBounds(asArr(i) as number[]);
                    break;
                case 'situation-table-drops-anecdotes':
                    actual = cb.situationTable([
                        ...Array.from({ length: 5 }, (_, idx) => tradeCase({ id: `l${idx}` })),
                        tradeCase({ id: 's', dir: 'short' }),
                    ]);
                    break;
                default:
                    throw new Error('unhandled fixture case');
            }
            compare(actual, c.expected, c.name, 'learning', false);
        });
    }
});

// ─── outcome_engine.json (crates/august-core/src/outcome_engine.rs) ────────

/** A fixture number slot: sentinel strings are revived; null reads as NaN. */
const numOrNaN = (v: unknown): number => (v === null || v === undefined ? NaN : v as number);

/** Candles are read field by field, exactly like outcome_engine.rs › read_kline. */
const parityKline = (v: unknown): Bar => {
    const k = asObj(v);
    return {
        time: numOrNaN(k.time), open: numOrNaN(k.open), high: numOrNaN(k.high),
        low: numOrNaN(k.low), close: numOrNaN(k.close),
        volume: k.volume === undefined ? 0 : numOrNaN(k.volume),
        ...(k.takerBuyVolume !== undefined && k.takerBuyVolume !== null ? { takerBuyVolume: numOrNaN(k.takerBuyVolume) } : {}),
    };
};

test('rust parity: outcome_engine.json', () => {
    for (const c of cases('outcome_engine.json')) {
        replayCase(c.name, () => {
            const input = revive(c.input);
            const expected = revive(c.expected);
            const i = asObj(input);
            if (c.name.startsWith('scan-')) {
                // One case pins both halves: the scan, and the resolution derived from it.
                const scan = oe.scanTradeOutcome(
                    asArr(i.klines).map(parityKline),
                    numOrNaN(i.entryPrice),
                    numOrNaN(i.stopLoss),
                    asArr(i.takeProfits).map(numOrNaN),
                    i.isLong as boolean,
                    i.options as never,
                );
                const e = asObj(expected);
                compare(scan, e.scan, `${c.name}.scan`);
                compare(oe.resolveOutcomeFromScan(scan), e.outcome, `${c.name}.outcome`);
            } else if (c.name.startsWith('excursions-')) {
                const got = oe.computeTradeExcursions(
                    asArr(i.klines).map(parityKline),
                    numOrNaN(i.entryIndex),
                    numOrNaN(i.exitIndex),
                    numOrNaN(i.entryPrice),
                    i.isLong as boolean,
                );
                compare(got, expected, c.name);
            } else if (c.name.startsWith('leveraged-')) {
                const values = asArr(i);
                const got = oe.toLeveragedExcursionPct(
                    values[0] === null ? undefined : asNum(values[0]),
                    values[1] === null || values[1] === undefined ? undefined : asNum(values[1]),
                );
                compare(got, expected, c.name);
            } else if (c.name.startsWith('realized-')) {
                const got = oe.realizedRFromPrices(numOrNaN(i.entryPrice), numOrNaN(i.stopPrice), numOrNaN(i.exitPrice), i.isLong as boolean);
                compare(got, expected, c.name);
            } else if (c.name.startsWith('duration-')) {
                compare(oe.formatDurationMs(numOrNaN(input)), expected, c.name);
            } else {
                throw new Error('unhandled fixture case');
            }
        });
    }
});

// ─── memory_recall.json (crates/august-core/src/memory_recall.rs) ─────────

test('rust parity: memory_recall.json', () => {
    for (const c of cases('memory_recall.json')) {
        replayCase(c.name, () => {
            // The Rust test asserts the WHOLE typed result, so this compares every field.
            const actual = c.name.startsWith('preturn-')
                ? selectPreTurnMemories(c.input as never)
                : c.name.startsWith('failure-')
                    ? selectFailureEpisodes(c.input as never)
                    : (() => { throw new Error('unhandled fixture case'); })();
            compare(actual, c.expected, c.name);
        });
    }
});

// ─── context_window.json (crates/august-core/src/context_window.rs) ──────

test('rust parity: context_window.json', () => {
    for (const c of cases('context_window.json')) {
        replayCase(c.name, () => {
            const input = revive(c.input);
            const expected = revive(c.expected);
            if (c.name === 'constants') {
                compare({
                    defaultContextWindowTokens: cw.DEFAULT_CONTEXT_WINDOW_TOKENS,
                    wireFramingSafetyTokens: cw.WIRE_FRAMING_SAFETY_TOKENS,
                    defaultOutputReserveTokens: cw.DEFAULT_OUTPUT_RESERVE_TOKENS,
                    minKeepMessages: cw.MIN_KEEP_MESSAGES,
                    compactionTriggerRatio: cw.COMPACTION_TRIGGER_RATIO,
                }, expected, c.name);
            } else if (c.name.startsWith('resolve-')) {
                const i = asObj(input);
                // The measured-limit store is process-global: reset around every case.
                cw.resetMeasuredContextWindows();
                try {
                    for (const row of asArr(i.measured)) {
                        const triple = asArr(row);
                        cw.recordMeasuredContextWindow(asStr(triple[0]), asStr(triple[1]), asNum(triple[2]));
                    }
                    compare(cw.resolveContextWindow(i.config as never), expected, c.name);
                } finally {
                    cw.resetMeasuredContextWindows();
                }
            } else if (c.name.startsWith('ceiling-')) {
                const pair = asArr(input);
                compare(cw.promptTokenCeiling(pair[0] as never, pair[1] as never), expected, c.name);
            } else if (c.name.startsWith('output-budget-')) {
                const triple = asArr(input);
                compare(cw.outputTokenBudget(triple[0] as never, triple[1] as never, triple[2] as never), expected, c.name);
            } else if (c.name.startsWith('is-context-error-')) {
                compare(cw.isContextLengthError(input as never), expected, c.name);
            } else if (c.name.startsWith('limit-from-error-')) {
                compare(cw.contextLengthLimitFromError(input as never), expected, c.name);
            } else if (c.name.startsWith('measured-')) {
                const ops = asArr(asObj(input).ops);
                cw.resetMeasuredContextWindows();
                try {
                    const actual = ops.map(op => {
                        const o = asObj(op);
                        const kind = asStr(o.op);
                        if (kind === 'record') {
                            cw.recordMeasuredContextWindow(asStr(o.providerId), asStr(o.modelId), asNum(o.tokens));
                            return null;
                        }
                        if (kind === 'reset') {
                            cw.resetMeasuredContextWindows();
                            return null;
                        }
                        return cw.measuredContextWindow(asStr(o.providerId), asStr(o.modelId));
                    });
                    compare(actual, expected, c.name);
                } finally {
                    cw.resetMeasuredContextWindows();
                }
            } else {
                throw new Error('unhandled fixture case');
            }
        });
    }
});

// ─── tool_arg_coercion.json (crates/august-core/src/tool_arg_coercion.rs) ─

/** Decode the fixture's JS-only value tags ({ $number }, { $undefined }). */
const decodeJs = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(decodeJs);
    if (v !== null && typeof v === 'object') {
        const o = v as Json;
        const keys = Object.keys(o);
        if (keys.length === 1 && typeof o.$number === 'string') {
            switch (o.$number) {
                case 'NaN': return NaN;
                case 'Infinity': return Infinity;
                case '-Infinity': return -Infinity;
                case '-0': return -0;
                default: throw new Error(`unknown $number tag ${o.$number}`);
            }
        }
        if (keys.length === 1 && o.$undefined === true) return undefined;
        const out: Json = {};
        for (const [key, val] of Object.entries(o)) out[key] = decodeJs(val);
        return out;
    }
    return v;
};

/** Re-tag a JS value the way the exporter did, so it can be compared to the fixture. */
const tacEncode = (v: unknown): unknown => {
    if (typeof v === 'number') {
        if (!Number.isFinite(v)) return { $number: Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity' };
        return Object.is(v, -0) ? { $number: '-0' } : v;
    }
    if (v === undefined) return { $undefined: true };
    if (Array.isArray(v)) return v.map(tacEncode);
    if (v !== null && typeof v === 'object') {
        const out: Json = {};
        for (const [key, val] of Object.entries(v as Json)) out[key] = tacEncode(val);
        return out;
    }
    return v;
};

/**
 * js_eq in tool_arg_coercion.rs: object key order is ignored, array order is not,
 * and (on the tagged tree) numbers compare by value with 0 and -0 already tagged.
 */
const tacEqual = (got: unknown, want: unknown, path: string): void => {
    if (Array.isArray(want)) {
        assert.ok(Array.isArray(got), `${path}: expected an array, got ${show(got)}`);
        assert.equal(got.length, want.length, `${path}: array length`);
        want.forEach((w, i) => tacEqual(got[i], w, `${path}[${i}]`));
        return;
    }
    if (want !== null && typeof want === 'object') {
        assert.ok(got !== null && typeof got === 'object' && !Array.isArray(got), `${path}: expected an object, got ${show(got)}`);
        const g = got as Json;
        const w = want as Json;
        assert.deepEqual(Object.keys(g).sort(), Object.keys(w).sort(), `${path}: object keys`);
        for (const key of Object.keys(w)) tacEqual(g[key], w[key], `${path}.${key}`);
        return;
    }
    assert.ok(Object.is(got, want), `${path}: ${show(got)} != ${show(want)}`);
};

test('rust parity: tool_arg_coercion.json', () => {
    for (const c of cases('tool_arg_coercion.json')) {
        replayCase(c.name, () => {
            const input = decodeJs(c.input);
            let actual: unknown;
            if (c.name.startsWith('strip-')) {
                actual = tac.stripJsonMarkdownFences(input as string);
            } else if (c.name.startsWith('parse-')) {
                actual = tac.parseTolerantJsonObject(input as string);
            } else if (c.name.startsWith('canonical-')) {
                actual = tac.canonicalizeArgsForHash(input);
            } else if (c.name.startsWith('coerce-')) {
                const i = asObj(input);
                actual = tac.coerceToolArguments(asStr(i.tool), i.args as never);
            } else if (c.name.startsWith('format-')) {
                actual = tac.formatTypedRepairRejection(input as never);
            } else if (c.name.startsWith('stamp-')) {
                const i = asObj(input);
                actual = tac.stampAutoRepairBudgetOnRejection(asStr(i.content), asNum(i.autoRepairRemaining));
            } else if (c.name.startsWith('audit-')) {
                const i = asObj(input);
                const records = asArr(i.records);
                const resetAfter = i.resetAfter === undefined ? undefined : asNum(i.resetAfter);
                tac.resetCoercionAuditForTests();
                records.forEach((record, index) => {
                    if (index === resetAfter) tac.resetCoercionAuditForTests();
                    const tuple = asArr(record);
                    tac.recordCoercionAudit(asStr(tuple[0]), asArr(tuple[1]) as string[], asNum(tuple[2]));
                });
                if (resetAfter === records.length) tac.resetCoercionAuditForTests();
                actual = [...tac.getCoercionAuditLog()];
                tac.resetCoercionAuditForTests();
            } else {
                throw new Error('unhandled fixture case');
            }
            tacEqual(tacEncode(actual), c.expected, c.name);
        });
    }
});

// ─── coverage: a fixture the Rust side pins must have a replay here ────────

const COVERED_FIXTURES = new Set([
    'risk_reward.json',
    'indicators.json',
    'signals.json',
    'market_replay.json',
    'paper_csv.json',
    'paper_execution.json',
    'learning.json',
    'outcome_engine.json',
    'memory_recall.json',
    'context_window.json',
    'tool_arg_coercion.json',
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
