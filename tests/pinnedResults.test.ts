/**
 * Today's TypeScript must give the results saved in tests/fixtures/pinned. When a result should change, run
 * `npx tsx scripts/export-pinned-results.ts` and check the difference.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { asArr, asNum, asObj, asStr, compare, fixtureReader, kline, replayCase, show, type Bar, type Json } from './helpers/fixtureCases';
import { installStorageShim, installWindowShim, installDocumentShim } from './helpers/testEnvironment';

// The same shims in the same order as the exporter. These modules reach storage and timers when they load.
installStorageShim();
installWindowShim({ timers: true, forwardTimerArgs: true, intervals: true });
installDocumentShim();

const ta = await import('../src/services/analysis/taLibrary');
const paper = {
    ...await import('../src/services/paper/paperCore'),
    ...await import('../src/services/paper/paperSizing'),
    ...await import('../src/services/paper/paperFundingCharge'),
    ...await import('../src/services/paper/paperTick'),
};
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

const cases = fixtureReader(join('tests', 'fixtures', 'pinned'));

// ─── ta_library.json ───────────────────────────────────────────────────────────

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

test('pinned: ta_library.json', () => {
    for (const c of cases('ta_library.json')) {
        replayCase(c.name, () => {
            const i = asObj(c.input);
            switch (c.name) {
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

// ─── paper.json ────────────────────────────────────────────────────────────────

const T0 = 2_000_000_000_000;

test('pinned: paper.json', () => {
    for (const c of cases('paper.json')) {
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
                // The fixture stores only what differs from the exporter's base input.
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
                actual = { active: outcome.account?.killSwitchActive, events: outcome.events?.length ?? 0 };
            } else {
                throw new Error('unhandled fixture case');
            }
            compare(actual, c.expected, c.name);
        });
    }
});

// ─── paper_execution.json ──────────────────────────────────────────────────────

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

test('pinned: paper_execution.json', () => {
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

// ─── learning.json ─────────────────────────────────────────────────────────────

const tradeCase = (over: Record<string, unknown> = {}): never => ({
    id: 'c1', kind: 'signal', coin: 'SOL', dir: 'long', at: 1_700_000_000_000,
    situation: { regime: 'range', session: 'Asia' }, r: 1, movePct: 2, worked: true, note: '',
    ...over,
} as never);

test('pinned: learning.json', () => {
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
            compare(actual, c.expected, c.name, 'nearly', false);
        });
    }
});

// ─── outcome_engine.json ───────────────────────────────────────────────────────

/** A fixture number slot: sentinel strings are revived; null reads as NaN. */
const numOrNaN = (v: unknown): number => (v === null || v === undefined ? NaN : v as number);

/** Candles are read field by field. */
const parityKline = (v: unknown): Bar => {
    const k = asObj(v);
    return {
        time: numOrNaN(k.time), open: numOrNaN(k.open), high: numOrNaN(k.high),
        low: numOrNaN(k.low), close: numOrNaN(k.close),
        volume: k.volume === undefined ? 0 : numOrNaN(k.volume),
        ...(k.takerBuyVolume !== undefined && k.takerBuyVolume !== null ? { takerBuyVolume: numOrNaN(k.takerBuyVolume) } : {}),
    };
};

test('pinned: outcome_engine.json', () => {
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

// ─── memory_recall.json ────────────────────────────────────────────────────────

test('pinned: memory_recall.json', () => {
    for (const c of cases('memory_recall.json')) {
        replayCase(c.name, () => {
            const actual = c.name.startsWith('preturn-')
                ? selectPreTurnMemories(c.input as never)
                : c.name.startsWith('failure-')
                    ? selectFailureEpisodes(c.input as never)
                    : (() => { throw new Error('unhandled fixture case'); })();
            compare(actual, c.expected, c.name);
        });
    }
});

// ─── context_window.json ───────────────────────────────────────────────────────

test('pinned: context_window.json', () => {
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

// ─── tool_arg_coercion.json ────────────────────────────────────────────────────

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

/** The order of keys doesn't matter, that of an array does. 0 and -0 are already tagged. */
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

test('pinned: tool_arg_coercion.json', () => {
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
