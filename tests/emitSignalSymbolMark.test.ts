/**
 * A signal's reference price is ITS OWN coin's mark, never the viewed chart's.
 *
 * `emit_signal` stamped `markAtEmit` from the chart's mark without asking
 * which coin the chart showed: a ZECUSDT call made while the chart showed BTC
 * went into the signals ledger with BTC's 46,943.96 as its reference price,
 * and outcome scoring graded it against that number. The desk tools'
 * live-price lookup (`get_all_timeframes`, `get_chart_view`) had the same
 * pattern.
 *
 * `deskTools/internal` › `liveMarkForSymbolOf` asks
 * `services/trade/symbolMark` › `liveMarkForSymbol` by the coin in question:
 * the chart's mark only when the chart shows it, else that coin's fresh
 * stream frame, else null. On null, emit_signal tries the coin's REST mark and
 * otherwise records the price as unknown.
 *
 * No network: global fetch and the futures transport seam are stubbed, so the
 * REST fallback answers deterministically.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

const USER = 'emit-signal-mark-probe';
const { storage } = installStorageShim({ initial: [['last_active_user', USER]], session: true });
installWindowShim({ localStorage: storage, animationFrame: true });

import { executeDeskTool } from '../src/services/analysis/deskTools/executor';
import { liveMarkForSymbolOf } from '../src/services/analysis/deskTools/internal';
import type { DeskToolContext } from '../src/services/analysis/deskTools/types';
import type { ChartSnapshot } from '../src/components/trade/chart/chartTypes';
import { readSignals } from '../src/services/signals/signalLedger';
import { publishPaperMark, resetPaperFrameCache } from '../src/services/trade/futuresStreams';
import { __futuresRateLimitTestHooks } from '../src/services/analysis/marketData/binanceFetch';

const BTC_MARK = 46943.96;
const ZEC_MARK = 707.65;

const btcSnapshot = (): ChartSnapshot => ({
    symbol: 'BTCUSDT',
    interval: '15m',
    candles: Array.from({ length: 40 }, (_, i) => ({
        time: 1_700_000_000 + i * 900, open: 46_900, high: 47_000, low: 46_800, close: 46_900 + i,
    })),
    markPrice: BTC_MARK,
    levels: [],
    drawings: [],
    modelDrawings: [],
    priceScaleMode: 'normal',
    capturedAt: Date.now(),
} as ChartSnapshot);

/** The trade dock's shape: chart on BTC, a call-time mark getter. */
const btcChartContext = (): DeskToolContext => ({
    defaultSymbol: 'BTCUSDT',
    allowedTools: 'all',
    getChartSnapshot: btcSnapshot,
    getLiveMarkPrice: () => BTC_MARK,
    getFormingCandle: () => ({ time: 1_700_036_000, open: 46_900, high: 47_000, low: 46_800, close: BTC_MARK }),
});

const zecShort = (id: string) => ({
    id,
    name: 'emit_signal',
    arguments: {
        coin: 'ZECUSDT',
        direction: 'Short',
        entry: 717,
        stop: 723.8,
        target: 710.13,
        expiresInMinutes: 240,
        thesis: 'Rejection at the 4h supply.',
        evidence: ['4h supply 715-720'],
    },
});

/** Every network door shut: global fetch (klines) and the futures transport
 *  seam (mark/index). `premiumIndex` answers only when a mark is given, and
 *  only for ZEC. */
const stubNetwork = (t: { after: (fn: () => void) => void }, zecRestMark: number | null = null): { calls: string[] } => {
    const original = globalThis.fetch;
    const calls: string[] = [];
    const answer = async (input: unknown): Promise<Response> => {
        const url = String(input);
        calls.push(url);
        if (zecRestMark !== null && url.includes('premiumIndex') && url.includes('ZECUSDT')) {
            return new Response(JSON.stringify({ symbol: 'ZECUSDT', markPrice: String(zecRestMark), indexPrice: String(zecRestMark) }), { status: 200 });
        }
        throw new Error('offline');
    };
    globalThis.fetch = answer as typeof fetch;
    __futuresRateLimitTestHooks.setFetchImpl(answer);
    t.after(() => {
        globalThis.fetch = original;
        __futuresRateLimitTestHooks.reset();
    });
    return { calls };
};

const zecRow = (id: string) => {
    const result = readSignals(USER).find(r => r.signal.coin.startsWith('ZEC') && r.signal.id === id);
    assert.ok(result, `the ZEC signal ${id} is on the ledger`);
    return result.signal;
};

test('a ZEC signal emitted while the chart shows BTC is stamped with ZEC\'s own mark', async (t) => {
    stubNetwork(t);
    resetPaperFrameCache();
    t.after(resetPaperFrameCache);
    publishPaperMark('ZECUSDT', ZEC_MARK, null);

    const res = await executeDeskTool(zecShort('zec-1'), btcChartContext());
    assert.equal(res.ok, true, res.content);
    const { id } = JSON.parse(res.content) as { id: string };
    const signal = zecRow(id);
    assert.equal(signal.markAtEmit, ZEC_MARK, 'the reference price is ZEC\'s fresh stream mark');
    assert.notEqual(signal.markAtEmit, BTC_MARK);
    assert.equal(signal.marketRegime, undefined, 'BTC\'s candles do not tag a ZEC signal\'s regime');
});

test('with no ZEC mark anywhere, the reference price is unknown, never BTC\'s', async (t) => {
    const { calls } = stubNetwork(t);
    resetPaperFrameCache();
    t.after(resetPaperFrameCache);

    const res = await executeDeskTool(zecShort('zec-2'), btcChartContext());
    assert.equal(res.ok, true, res.content);
    const { id } = JSON.parse(res.content) as { id: string };
    const signal = zecRow(id);
    assert.equal(signal.markAtEmit, undefined, 'an unread mark is recorded as unknown');
    assert.ok(calls.some(u => u.includes('premiumIndex') && u.includes('ZECUSDT')), 'ZEC\'s own mark was asked for before giving up');
    assert.ok(!calls.some(u => u.includes('premiumIndex') && u.includes('BTCUSDT')), 'never BTC\'s');
});

test('with no live ZEC mark, ZEC\'s own REST mark is the reference price', async (t) => {
    stubNetwork(t, 706.4);
    resetPaperFrameCache();
    t.after(resetPaperFrameCache);

    const res = await executeDeskTool(zecShort('zec-3'), btcChartContext());
    assert.equal(res.ok, true, res.content);
    const { id } = JSON.parse(res.content) as { id: string };
    assert.equal(zecRow(id).markAtEmit, 706.4);
});

test('the desk tools read the chart mark only for the chart\'s coin', () => {
    resetPaperFrameCache();
    const ctx = btcChartContext();
    assert.equal(liveMarkForSymbolOf(ctx, 'BTCUSDT'), BTC_MARK, 'the chart\'s own coin reads the chart');
    assert.equal(liveMarkForSymbolOf(ctx, 'ZECUSDT'), null, 'another coin does not borrow it');

    publishPaperMark('ZECUSDT', ZEC_MARK, null);
    assert.equal(liveMarkForSymbolOf(ctx, 'ZEC'), ZEC_MARK, 'another coin reads its own fresh frame');

    // A surface with only the frozen turn-start mark: it belongs to defaultSymbol.
    const frozen: DeskToolContext = { defaultSymbol: 'BTCUSDT', liveMarkPrice: BTC_MARK };
    assert.equal(liveMarkForSymbolOf(frozen, 'BTCUSDT'), BTC_MARK);
    resetPaperFrameCache();
    assert.equal(liveMarkForSymbolOf(frozen, 'ZECUSDT'), null);

    // The chart switched to ZEC mid-turn and its mark is not in yet: the
    // turn-start BTC value is not read as ZEC's.
    const switched: DeskToolContext = {
        defaultSymbol: 'BTCUSDT',
        liveMarkPrice: BTC_MARK,
        getChartSnapshot: () => ({ ...btcSnapshot(), symbol: 'ZECUSDT', markPrice: null }),
        getLiveMarkPrice: () => null,
    };
    assert.equal(liveMarkForSymbolOf(switched, 'ZECUSDT'), null);
});
