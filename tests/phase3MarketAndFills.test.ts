/**
 * Phase 3A — equity basis, exchange CSV fill import, and the multi-venue
 * public adapter. 100% offline: every payload below is a literal copied from
 * the venues' documented response shapes, and no request is made.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    formatEquityBasisCaption,
    formatEquityBasisTag,
    plannedRiskUsdOf,
    resolveEquityBasis,
} from '../src/services/trade/equityBaseCore';
import {
    dedupeImportedTrades,
    parseExchangeFillsCsv,
    parseCsvTable,
} from '../src/services/tracking/csvFillImportCore';
import {
    normalizeBybitKlines,
    normalizeBybitTicker,
    normalizeHyperliquidCandles,
    normalizeHyperliquidMetaCtx,
    normalizeOkxFundingAndOi,
    normalizeOkxKlines,
    toVenueInterval,
    toVenueSymbol,
} from '../src/services/market/exchangeAdapterCore';
import { RAW_LOCAL_STORAGE_PREFIXES } from '../src/services/infrastructure/ExportService';
import { TradeOutcome } from '../src/types/enums';
import {
    getSelectedMarketVenue,
    setSelectedMarketVenue,
} from '../src/utils/marketVenue';

// The desk reads the venue preference from localStorage; give the offline run
// a real (in-memory) Storage rather than depending on a Node flag.
const backing = new Map<string, string>();
const storageShim: Storage = {
    get length() { return backing.size; },
    clear: () => backing.clear(),
    getItem: (k: string) => (backing.has(k) ? (backing.get(k) as string) : null),
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => { backing.delete(k); },
    setItem: (k: string, v: string) => { backing.set(k, String(v)); },
};
const g = globalThis as unknown as Record<string, unknown>;
if (!g.localStorage) g.localStorage = storageShim;

// ---------------------------------------------------------------------------
// Equity basis — the live context never borrows the paper number.
// ---------------------------------------------------------------------------
describe('equity basis', () => {
    it('live mode with 0 manual equity stays unconfigured even when paper has equity', () => {
        const basis = resolveEquityBasis({
            mode: 'live',
            manualEquityUsd: 0,
            paperEquityUsd: 10_000,
            paperOpenPositions: [{ riskUsd: 250 }],
        });
        assert.equal(basis.kind, 'unconfigured');
        assert.equal(basis.equityUsd, 0);
        assert.equal(basis.openRiskUsd, 0);
        assert.equal(formatEquityBasisTag(basis), 'Set equity in Settings');
    });

    it('live mode uses manual equity and the risk of non-simulated PENDING rows', () => {
        const basis = resolveEquityBasis({
            mode: 'live',
            manualEquityUsd: 25_000,
            paperEquityUsd: 999_999,
            livePendingTrades: [
                { outcome: 'PENDING', simulated: false, suggestedRiskUsd: 300 },
                { outcome: 'PENDING', simulated: false, investmentAmount: 2_000, entry: 100, stopLoss: 95 },
                { outcome: 'PENDING', simulated: true, suggestedRiskUsd: 900 },
                { outcome: 'WIN', simulated: false, suggestedRiskUsd: 500 },
            ],
        });
        assert.equal(basis.kind, 'live_manual');
        assert.equal(basis.equityUsd, 25_000);
        assert.equal(basis.openPositionsCount, 2);
        assert.equal(basis.openRiskUsd, 400);
        assert.equal(formatEquityBasisCaption(basis), 'Live equity · $25,000');
    });

    it('paper mode uses the paper account and paper open positions', () => {
        const basis = resolveEquityBasis({
            mode: 'paper',
            manualEquityUsd: 25_000,
            paperEquityUsd: 10_000,
            paperOpenPositions: [{ riskUsd: 125 }, { riskUsd: 75 }],
        });
        assert.equal(basis.kind, 'paper_account');
        assert.equal(basis.equityUsd, 10_000);
        assert.equal(basis.openRiskUsd, 200);
        assert.equal(basis.openPositionsCount, 2);
        assert.equal(formatEquityBasisCaption(basis), 'Paper equity · $10,000');
    });

    it('planned risk falls back to notional × entry→stop distance', () => {
        assert.equal(plannedRiskUsdOf({ investmentAmount: 1_000, entry: 50, stopLoss: 47.5 }), 50);
        assert.equal(plannedRiskUsdOf({ suggestedRiskUsd: 120, investmentAmount: 1_000, entry: 50, stopLoss: 47.5 }), 120);
        assert.equal(plannedRiskUsdOf({}), 0);
    });
});

// ---------------------------------------------------------------------------
// CSV fill import — 5 formats, BOM, quoted commas, fees, skips, idempotency.
// ---------------------------------------------------------------------------
const binanceCsv = [
    'Symbol,Side,Realized Profit,Price,Qty,Fee,Date(UTC)',
    'BTCUSDT,BUY,125.50,64000,0.01,1.25,2026-11-03 14:21:07',
    'ETHUSDT,SELL,-40.00,3100,0.20,0.60,2026-11-04 09:00:00',
].join('\n');

const bybitCsv = [
    'Symbol,Side,"Closed P&L",Entry Price,Exit Price,Qty,Trade Time',
    'BTCUSDT,Buy,88.20,65000,65800,0.02,2026-11-05 11:30:00',
].join('\n');

const okxCsv = [
    'Instrument,PosSide,Realized PnL,Fill Price,Fill Size,Fee,Time',
    'BTC-USDT-SWAP,long,55.5,67000,0.01,0.20,2026-11-06T02:15:00Z',
].join('\n');

const hyperliquidCsv = [
    'coin,dir,closedPnl,px,sz,fee,time',
    'BTC,Long,31.75,68000,0.005,0.05,2026-11-06T08:00:00Z',
].join('\n');

const genericCsv = [
    'symbol,side,entry,exit,pnl,size,fee,timestamp,notes',
    'SOLUSDT,short,150,145,22.5,10,0.3,2026-11-07T12:00:00Z,"scaled out, two fills"',
].join('\n');

describe('CSV fill import', () => {
    it('parses Binance futures with fees subracted from realized profit', () => {
        const result = parseExchangeFillsCsv(binanceCsv);
        assert.equal(result.detectedFormat, 'binance');
        assert.equal(result.rows.length, 2);
        assert.equal(result.errors.length, 0);
        const [win, loss] = result.rows;
        assert.equal(win.outcome, TradeOutcome.WIN);
        assert.equal(win.pnlAmount, 124.25);
        assert.equal(win.simulated, false);
        assert.equal(win.source, 'imported_csv');
        assert.equal(win.venue, 'binance');
        assert.equal(win.analysis.coinName, 'BTCUSDT');
        assert.equal(loss.outcome, TradeOutcome.LOSS);
        assert.equal(loss.pnlAmount, -40.6);
    });

    it('parses Bybit, OKX and Hyperliquid exports into real (simulated:false) fills', () => {
        const bybit = parseExchangeFillsCsv(bybitCsv);
        assert.equal(bybit.detectedFormat, 'bybit');
        assert.equal(bybit.rows.length, 1);
        assert.equal(bybit.rows[0].pnlAmount, 88.2);
        assert.equal(bybit.rows[0].simulated, false);

        const okx = parseExchangeFillsCsv(okxCsv);
        assert.equal(okx.detectedFormat, 'okx');
        assert.equal(okx.rows.length, 1);
        assert.equal(okx.rows[0].pnlAmount, 55.3);
        assert.equal(okx.rows[0].analysis.coinName, 'BTCUSDT');

        const hl = parseExchangeFillsCsv(hyperliquidCsv);
        assert.equal(hl.detectedFormat, 'hyperliquid');
        assert.equal(hl.rows.length, 1);
        assert.equal(hl.rows[0].pnlAmount, 31.7);
        assert.equal(hl.rows[0].analysis.coinName, 'BTCUSDT');
    });

    it('parses generic CSV with a quoted comma inside notes', () => {
        const result = parseExchangeFillsCsv(genericCsv);
        assert.equal(result.detectedFormat, 'generic');
        assert.equal(result.rows.length, 1);
        assert.equal(result.rows[0].pnlAmount, 22.2);
        assert.equal(result.rows[0].postMortem, 'scaled out, two fills');
        assert.equal(result.rows[0].analysis.coinName, 'SOLUSDT');
    });

    it('handles a BOM and CRLF line endings', () => {
        const text = `\uFEFF${binanceCsv.replace(/\n/g, '\r\n')}`;
        const table = parseCsvTable(text);
        assert.equal(table.headers[0], 'symbol');
        const result = parseExchangeFillsCsv(text);
        assert.equal(result.detectedFormat, 'binance');
        assert.equal(result.rows.length, 2);
    });

    it('skips opening-only rows and reports malformed rows by line', () => {
        const text = [
            'Symbol,Side,Realized Profit,Price,Qty,Fee,Date(UTC)',
            'BTCUSDT,BUY,0,64000,0.01,0,2026-11-03 14:21:07',
            'ETHUSDT,BUY,not-a-number,3100,0.20,0,2026-11-04 09:00:00',
            ',SELL,10,3100,0.20,0,2026-11-04 10:00:00',
        ].join('\n');
        const result = parseExchangeFillsCsv(text);
        assert.equal(result.skippedZeroPnlOpenings, 1);
        assert.equal(result.rows.length, 0);
        assert.equal(result.errors.length, 2);
        assert.deepEqual(result.errors.map(e => e.line), [3, 4]);
    });

    it('marks a closed fill at exactly zero net as BREAKEVEN', () => {
        const text = [
            'Symbol,Side,Realized Profit,Price,Exit Price,Qty,Fee,Date(UTC)',
            'BTCUSDT,BUY,0,64000,64000,0.01,0,2026-11-03 14:21:07',
        ].join('\n');
        const result = parseExchangeFillsCsv(text);
        assert.equal(result.rows.length, 1);
        assert.equal(result.rows[0].outcome, TradeOutcome.BREAKEVEN);
    });

    it('is idempotent: re-importing the same file yields zero new rows', () => {
        const first = parseExchangeFillsCsv(binanceCsv);
        const second = parseExchangeFillsCsv(binanceCsv, first.rows);
        assert.equal(second.rows.length, 0);
        assert.equal(second.duplicateCount, first.rows.length);
        const direct = dedupeImportedTrades(first.rows, first.rows);
        assert.equal(direct.newRows.length, 0);
    });

    it('returns an explicit unknown-format error for an unsupported header row', () => {
        const result = parseExchangeFillsCsv('alpha,beta\n1,2');
        assert.equal(result.detectedFormat, 'unknown');
        assert.equal(result.rows.length, 0);
        assert.equal(result.errors.length, 1);
    });
});

// ---------------------------------------------------------------------------
// Adapter — symbols, intervals, normalizers, and honest nulls.
// ---------------------------------------------------------------------------
describe('exchange adapter core', () => {
    it('translates symbols per venue', () => {
        assert.equal(toVenueSymbol('BTCUSDT', 'binance'), 'BTCUSDT');
        assert.equal(toVenueSymbol('BTCUSDT', 'bybit'), 'BTCUSDT');
        assert.equal(toVenueSymbol('BTCUSDT', 'okx'), 'BTC-USDT-SWAP');
        assert.equal(toVenueSymbol('BTC-USDT-SWAP', 'hyperliquid'), 'BTC');
        assert.equal(toVenueSymbol('eth/usdt', 'okx'), 'ETH-USDT-SWAP');
    });

    it('translates intervals per venue', () => {
        assert.equal(toVenueInterval('1h', 'binance'), '1h');
        assert.equal(toVenueInterval('1h', 'okx'), '1H');
        assert.equal(toVenueInterval('1h', 'bybit'), '60');
        assert.equal(toVenueInterval('4h', 'bybit'), '240');
        assert.equal(toVenueInterval('1d', 'bybit'), 'D');
        assert.equal(toVenueInterval('15m', 'hyperliquid'), '15m');
    });

    it('normalizes Bybit klines oldest-first and drops incomplete rows', () => {
        const payload = {
            result: {
                list: [
                    ['1700003600000', '65000', '65500', '64800', '65200', '12.5'],
                    ['1700000000000', '64000', '64600', '63900', '65000', '9.1'],
                    ['1700007200000', '65200', '65300', '65100', '', '1.0'],
                ],
            },
        };
        const klines = normalizeBybitKlines(payload);
        assert.equal(klines.length, 2);
        assert.deepEqual(klines.map(k => k.time), [1700000000000, 1700003600000]);
        assert.equal(klines[0].close, 65000);
        assert.equal(typeof klines[0].volume, 'number');
    });

    it('normalizes a Bybit ticker and keeps every missing field null', () => {
        const full = normalizeBybitTicker({
            result: { list: [{ markPrice: '65100.5', indexPrice: '65090.1', fundingRate: '0.0001', openInterestValue: '1234567' }] },
        });
        assert.equal(full.markPrice, 65100.5);
        assert.equal(full.indexPrice, 65090.1);
        assert.equal(full.fundingRate, 0.0001);
        assert.equal(full.openInterestValue, 1234567);
        assert.equal(full.available, true);

        const partial = normalizeBybitTicker({ result: { list: [{ markPrice: '', fundingRate: '' }] } });
        assert.equal(partial.markPrice, null);
        assert.equal(partial.indexPrice, null);
        assert.equal(partial.fundingRate, null);
        assert.equal(partial.openInterestValue, null);
        assert.equal(partial.available, false);
    });

    it('normalizes Hyperliquid candles and meta context without inventing OI', () => {
        const candles = normalizeHyperliquidCandles([
            { t: 1700003600000, o: '65000', h: '65500', l: '64800', c: '65200', v: '12.5' },
            { t: 1700000000000, o: '64000', h: '64600', l: '63900', c: '65000', v: '9.1' },
        ]);
        assert.deepEqual(candles.map(c => c.time), [1700000000000, 1700003600000]);

        const ctx = normalizeHyperliquidMetaCtx([
            { universe: [{ name: 'ETH' }, { name: 'BTC' }] },
            [
                { markPx: '3100', oraclePx: '3099', funding: '0.00001', openInterest: '5000' },
                { markPx: '65100', oraclePx: '65090', funding: '0.00012', openInterest: '9000' },
            ],
        ], 'BTC');
        assert.equal(ctx.venue, 'hyperliquid');
        assert.equal(ctx.markPrice, 65100);
        assert.equal(ctx.indexPrice, 65090);
        assert.equal(ctx.fundingRate, 0.00012);
        // `openInterest` is base units, not a USD value: never relabelled.
        assert.equal(ctx.openInterestValue, null);
        assert.equal(ctx.available, true);
    });

    it('normalizes OKX candles and funding/OI payloads', () => {
        const klines = normalizeOkxKlines({
            code: '0',
            data: [
                ['1700003600000', '65000', '65500', '64800', '65200', '12.5', '0', '0', '1'],
                ['1700000000000', '64000', '64600', '63900', '65000', '9.1', '0', '0', '1'],
            ],
        });
        assert.deepEqual(klines.map(k => k.time), [1700000000000, 1700003600000]);

        const funding = normalizeOkxFundingAndOi(
            { data: [{ fundingRate: '0.00015' }] },
            { data: [{ oiUsd: '98765432' }] },
        );
        assert.equal(funding.fundingRate, 0.00015);
        assert.equal(funding.openInterestValue, 98765432);
        assert.equal(funding.available, true);

        const missing = normalizeOkxFundingAndOi({ data: [{ fundingRate: '' }] }, { data: [] });
        assert.equal(missing.fundingRate, null);
        assert.equal(missing.openInterestValue, null);
        assert.equal(missing.available, false);
    });

    it('never fabricates an unavailable snapshot', () => {
        const empty = normalizeBybitTicker({});
        assert.equal(empty.available, false);
        assert.equal(normalizeBybitKlines(null).length, 0);
        assert.equal(normalizeOkxKlines({ code: '500', data: [] }).length, 0);
        assert.equal(normalizeHyperliquidCandles({ data: 'nope' }).length, 0);
        const noCtx = normalizeHyperliquidMetaCtx([]);
        assert.equal(noCtx.available, false);
        assert.equal(noCtx.markPrice, null);
    });
});

describe('backup parity', () => {
    it('registers the venue preference for backup and restore', () => {
        assert.ok(RAW_LOCAL_STORAGE_PREFIXES.includes('august_market_venue_v1'));
    });
});

// ---------------------------------------------------------------------------
// Audit fixes (2026-12-07) — opening fees, position-transition directions,
// intra-file dedup, OKX OI units, and the live venue dispatch.
// ---------------------------------------------------------------------------
describe('CSV opening fills and directions', () => {
    it('never turns an opening fill fee into a LOSS row (Binance + OKX)', () => {
        const binance = parseExchangeFillsCsv([
            'Symbol,Side,Realized Profit,Price,Qty,Fee,Date(UTC)',
            'BTCUSDT,BUY,0,64000,0.01,1.25,2026-11-03 14:21:07',
        ].join('\n'));
        assert.equal(binance.skippedZeroPnlOpenings, 1);
        assert.equal(binance.rows.length, 0);

        const okx = parseExchangeFillsCsv([
            'Instrument,PosSide,Realized PnL,Fill Price,Fill Size,Fee,Time',
            'BTC-USDT-SWAP,long,0,67000,0.01,1.25,2026-11-06T02:15:00Z',
        ].join('\n'));
        assert.equal(okx.skippedZeroPnlOpenings, 1);
        assert.equal(okx.rows.length, 0);
        assert.equal(okx.rows.filter(row => row.outcome === TradeOutcome.LOSS).length, 0);
    });

    it('reads Hyperliquid position-transition directions and skips the opening fill', () => {
        const text = [
            'coin,dir,closedPnl,px,sz,fee,time',
            'BTC,Close Long,150.25,68000,0.005,0.45,2026-11-06T08:00:00Z',
            'ETH,Close Short,80,3100,0.1,0.45,2026-11-06T09:00:00Z',
            'BTC,Open Long,0,69000,0.005,0.45,2026-11-06T10:00:00Z',
        ].join('\n');
        const result = parseExchangeFillsCsv(text);
        assert.equal(result.detectedFormat, 'hyperliquid');
        assert.equal(result.skippedZeroPnlOpenings, 1);
        assert.equal(result.rows.length, 2);
        const [longClose, shortClose] = result.rows;
        assert.equal(longClose.analysis.direction, 'Long');
        assert.equal(longClose.pnlAmount, 149.8);
        assert.equal(shortClose.analysis.direction, 'Short');
        assert.equal(shortClose.pnlAmount, 79.55);
    });

    it('collapses two identical rows inside one file to a single trade', () => {
        const row = 'BTCUSDT,BUY,125.50,64000,0.01,1.25,2026-11-03 14:21:07';
        const text = [
            'Symbol,Side,Realized Profit,Price,Qty,Fee,Date(UTC)',
            row,
            row,
        ].join('\n');
        const result = parseExchangeFillsCsv(text);
        assert.equal(result.rows.length, 1);
        assert.equal(result.duplicateCount, 1);
    });

    it('never relabels OKX base-coin open interest as a USD value', () => {
        const ccYOnly = normalizeOkxFundingAndOi(
            { data: [{ fundingRate: '0.0001' }] },
            { data: [{ oiCcy: '123456' }] },
        );
        assert.equal(ccYOnly.openInterestValue, null);
        assert.equal(ccYOnly.fundingRate, 0.0001);
        assert.equal(ccYOnly.available, true);
    });
});

describe('live venue dispatch', () => {
    const BINANCE_ROWS = [[1700000000000, '64000', '64100', '63900', '64050', '9.1']];
    const BYBIT_ROWS = [['1700000000000', '65000', '65100', '64900', '65050', '8.8']];

    const jsonResponse = (body: unknown): Response => new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });

    const installFetch = (): { urls: string[]; fetch: (url: string) => Promise<Response>; restore: () => void } => {
        const urls: string[] = [];
        const original = globalThis.fetch;
        const mock = async (input: RequestInfo | URL): Promise<Response> => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            urls.push(url);
            if (url.includes('api.bybit.com')) return jsonResponse({ result: { list: BYBIT_ROWS } });
            if (url.includes('ticker/24hr')) {
                return jsonResponse([{ symbol: 'BTCUSDT', lastPrice: '64000', priceChangePercent: '1.5', quoteVolume: '1000000' }]);
            }
            if (url.includes('exchangeInfo')) {
                return jsonResponse({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', baseAsset: 'BTC' }] });
            }
            if (url.includes('/klines')) return jsonResponse(BINANCE_ROWS);
            return jsonResponse({});
        };
        globalThis.fetch = mock as typeof fetch;
        return { urls, fetch: mock, restore: () => { globalThis.fetch = original; } };
    };

    it('reads Bybit candles when that venue is selected, and Binance otherwise', async () => {
        const { fetchFuturesOHLCV, __futuresRateLimitTestHooks } = await import('../src/services/analysis/MarketDataService');
        const probe = installFetch();
        // The Binance path uses the service's INJECTABLE transport (never
        // globalThis.fetch), so both legs are mocked with zero real network.
        __futuresRateLimitTestHooks.reset();
        __futuresRateLimitTestHooks.setFetchImpl(probe.fetch);
        try {
            setSelectedMarketVenue('bybit');
            assert.equal(getSelectedMarketVenue(), 'bybit');
            const venueCandles = await fetchFuturesOHLCV('BTCUSDT', '15m', 2);
            assert.equal(venueCandles.length, 1);
            assert.equal(venueCandles[0].close, 65050);
            assert.ok(probe.urls.some(url => url.includes('api.bybit.com')));

            probe.urls.length = 0;
            setSelectedMarketVenue('binance');
            const binanceCandles = await fetchFuturesOHLCV('BTCUSDT', '15m', 3);
            assert.equal(binanceCandles.length, 1);
            assert.equal(binanceCandles[0].close, 64050);
            assert.ok(probe.urls.some(url => url.includes('/fapi/') && url.includes('/klines')));
            assert.ok(!probe.urls.some(url => url.includes('api.bybit.com')));
        } finally {
            __futuresRateLimitTestHooks.reset();
            probe.restore();
            setSelectedMarketVenue('binance');
        }
    });

    it('never caches a failed venue kline read for the candle interval', async () => {
        const { fetchKlinesTagged } = await import('../src/services/analysis/KlineService');
        const original = globalThis.fetch;
        let calls = 0;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (!url.includes('api.bybit.com')) return jsonResponse({});
            calls += 1;
            if (calls === 1) return new Response('upstream unavailable', { status: 502 });
            return jsonResponse({ result: { list: BYBIT_ROWS } });
        }) as typeof fetch;
        setSelectedMarketVenue('bybit');
        try {
            const failed = await fetchKlinesTagged('BTCUSDT', '15m', 2);
            assert.equal(failed.candles.length, 0);
            assert.equal(failed.source, 'unavailable');
            // The failure was NOT pinned: the very next read retries the venue
            // instead of serving an empty series until the bar closes.
            const recovered = await fetchKlinesTagged('BTCUSDT', '15m', 2);
            assert.equal(recovered.candles.length, 1);
            assert.equal(recovered.source, 'venue');
            assert.equal(calls, 2);
        } finally {
            globalThis.fetch = original;
            setSelectedMarketVenue('binance');
        }
    });

    it('reports a non-Binance mark as unavailable when the venue has no mark price', async () => {
        const { fetchMarkIndex } = await import('../src/services/analysis/MarketDataService');
        const original = globalThis.fetch;
        let body: unknown = { result: { list: [{ fundingRate: '0.0001' }] } };
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            return url.includes('api.bybit.com') ? jsonResponse(body) : jsonResponse({});
        }) as typeof fetch;
        setSelectedMarketVenue('bybit');
        try {
            const fundingOnly = await fetchMarkIndex('BTCUSDT');
            assert.equal(fundingOnly.available, false);
            assert.equal(fundingOnly.markPrice, 0);
            assert.equal(fundingOnly.lastFundingRate, 0.0001);

            body = { result: { list: [{ markPrice: '65100.5', indexPrice: '65090.1', fundingRate: '0.0001' }] } };
            const full = await fetchMarkIndex('ETHUSDT');
            assert.equal(full.available, true);
            assert.equal(full.markPrice, 65100.5);
        } finally {
            globalThis.fetch = original;
            setSelectedMarketVenue('binance');
        }
    });
});
