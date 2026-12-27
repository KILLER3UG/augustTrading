import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { installStorageShim } from './helpers/testEnvironment';

installStorageShim({ initial: [['last_active_user', 'phase1-danger-probe']], session: true });

import type { Kline } from '../src/services/analysis/MarketDataService';
import type { TradeIndicatorSnapshot } from '../src/types/paper';
import type { TradeProposal } from '../src/services/trade/proposedTrade';
import { computeIndicatorSnapshotFromKlines } from '../src/services/paper/paperIndicatorSnapshot';
import {
    analyzeTradeOutcomePatterns,
    sanitizeIndicatorSnapshot,
} from '../src/services/paper/paperIndicatorAttribution';
import { evaluatePreEntryDanger } from '../src/services/trade/preEntryDangerCheck';
import { PreEntryDangerStrip } from '../src/components/trade/panels/PreEntryDangerStrip';
import {
    analyzeCrossExchangeSpread,
    parseBitgetPublicTicker,
} from '../src/services/market/crossExchangeDerivatives';
import { mergePaperSettlements } from '../src/services/paper/paperJournal';
import { trainingRecordFor } from '../src/utils/trainingRecord';

const BAR_15M = 15 * 60_000;
const BAR_1H = 60 * 60_000;
const BAR_4H = 4 * 60 * 60_000;
const AS_OF = Date.UTC(2026, 11, 26, 12, 0, 0);

const makeSeries = (opts: {
    count: number;
    barMs: number;
    startPrice: number;
    step: number;
    endAsOfMs: number;
}): Kline[] => {
    const firstTime = opts.endAsOfMs - opts.count * opts.barMs;
    const out: Kline[] = [];
    for (let i = 0; i < opts.count; i++) {
        const wave = Math.sin(i * 0.4) * Math.abs(opts.step) * 1.2;
        const open = Math.max(1, opts.startPrice + i * opts.step + wave);
        const close = Math.max(1, open + opts.step * 0.9);
        const high = Math.max(open, close) + Math.abs(opts.step) * 0.6 + 0.1;
        const low = Math.max(0.5, Math.min(open, close) - Math.abs(opts.step) * 0.6 - 0.1);
        out.push({ time: firstTime + i * opts.barMs, open, high, low, close, volume: 1000 + i * 5 });
    }
    return out;
};

describe('Phase 1 — BTC tide, OI quadrant, and exchange nextFundingTime', () => {
    it('computes zero-lookahead BTC tide, return beta, OI quadrant, and exact funding countdown', () => {
        const alt15 = makeSeries({ count: 60, barMs: BAR_15M, startPrice: 100, step: 0.3, endAsOfMs: AS_OF });
        const alt1h = makeSeries({ count: 60, barMs: BAR_1H, startPrice: 90, step: 0.4, endAsOfMs: AS_OF });
        const btc1hBear = makeSeries({ count: 60, barMs: BAR_1H, startPrice: 60_000, step: -120, endAsOfMs: AS_OF });
        const btc4hBear = makeSeries({ count: 60, barMs: BAR_4H, startPrice: 66_000, step: -200, endAsOfMs: AS_OF });

        // Future BTC bar (must be strictly excluded)
        const poisonedBtc1h: Kline[] = [
            ...btc1hBear,
            { time: AS_OF - 10 * 60_000, open: 53_000, high: 99_000, low: 52_000, close: 98_000, volume: 99_000 },
        ];

        // Falling OI while alt1h rises -> short_covering
        const oiFalling = alt1h.slice(-20).map((k, idx) => ({ t: k.time, oi: 100_000 - idx * 800 }));
        // Future OI spike (must be excluded)
        const poisonedOi = [...oiFalling, { t: AS_OF + 60_000, oi: 900_000 }];

        // 4h coin with 18 minutes left to exchange nextFundingTime
        const nextFundingTime = AS_OF + 18 * 60_000;

        const clean = computeIndicatorSnapshotFromKlines({
            symbol: 'SOLUSDT',
            klines: alt15,
            interval: '15m',
            asOfMs: AS_OF,
            side: 'long',
            refPrice: alt15[alt15.length - 1].close,
            stopLoss: alt15[alt15.length - 1].close - 0.5,
            htfKlines: { '1h': alt1h },
            oiHistory: oiFalling,
            btcContext: { klines1h: btc1hBear, klines4h: btc4hBear, fundingRate: 0.0001 },
            derivatives: { fundingRate: 0.0004, nextFundingTime },
        });
        const poisoned = computeIndicatorSnapshotFromKlines({
            symbol: 'SOLUSDT',
            klines: alt15,
            interval: '15m',
            asOfMs: AS_OF,
            side: 'long',
            refPrice: alt15[alt15.length - 1].close,
            stopLoss: alt15[alt15.length - 1].close - 0.5,
            htfKlines: { '1h': alt1h },
            oiHistory: poisonedOi,
            btcContext: { klines1h: poisonedBtc1h, klines4h: btc4hBear, fundingRate: 0.0001 },
            derivatives: { fundingRate: 0.0004, nextFundingTime },
        });

        assert.ok(clean);
        assert.deepEqual(poisoned, clean, 'future BTC and OI bars must have ZERO effect');
        assert.equal(clean.btcTrend1h, 'bearish');
        assert.equal(clean.btcTrend4h, 'bearish');
        assert.ok(typeof clean.btcRsi14 === 'number' && clean.btcRsi14 < 50);
        assert.ok(typeof clean.btcChange1hPct === 'number' && clean.btcChange1hPct < 0);
        assert.equal(clean.btcFundingRate, 0.0001);
        assert.equal(clean.oiPriceQuadrant, 'short_covering');
        assert.equal(clean.minutesToNextFunding, 18);

        // BTC context omitted on BTCUSDT itself
        const btcSelf = computeIndicatorSnapshotFromKlines({
            symbol: 'BTCUSDT',
            klines: alt15,
            interval: '15m',
            asOfMs: AS_OF,
            side: 'long',
            btcContext: { klines1h: btc1hBear, klines4h: btc4hBear, fundingRate: 0.0001 },
        });
        assert.equal(btcSelf?.btcTrend1h, undefined);
        assert.equal(btcSelf?.symbolBetaToBtc, undefined);

        // Sanitizer preserves valid new fields and drops malformed ones
        const sanitized = sanitizeIndicatorSnapshot({
            ...clean,
            oiPriceQuadrant: 'short_covering',
            minutesToNextFunding: 18,
            btcTrend1h: 'bearish',
            btcTrend4h: 'invalid_dir',
        });
        assert.equal(sanitized?.oiPriceQuadrant, 'short_covering');
        assert.equal(sanitized?.minutesToNextFunding, 18);
        assert.equal(sanitized?.btcTrend1h, 'bearish');
        assert.equal(sanitized?.btcTrend4h, undefined);

        // New attribution tags fire deterministically
        const attr = analyzeTradeOutcomePatterns({
            side: 'long',
            outcome: 'loss',
            entryIndicators: clean,
        });
        assert.ok(attr?.patternTags.includes('btc_tide_against'));
        assert.ok(attr?.patternTags.includes('funding_imminent_against'));
        assert.ok(attr?.patternTags.includes('squeeze_exhaustion_entry'));
    });
});

describe('Phase 1 — Pre-Entry Danger Check & Correlated Beta Heat', () => {
    it('flags risky setups, refuses to claim clean when indicators are missing, and renders monochrome strip', () => {
        // Missing indicators must NEVER claim clean: true
        const missing = evaluatePreEntryDanger({
            symbol: 'SOLUSDT', side: 'long', entry: 100, stopLoss: 98, takeProfits: [106],
            indicators: null,
        });
        assert.equal(missing.clean, false);
        assert.ok(missing.unavailableNotes.length > 0);

        const riskySnap: TradeIndicatorSnapshot = {
            interval: '15m', capturedAt: AS_OF, source: 'live_candles',
            stopInAtr: 0.62,
            htfAlignedWithSide: false,
            btcTrend1h: 'bearish',
            btcTrend4h: 'bearish',
            symbolBetaToBtc: 1.45,
            adx: 13.5,
            fundingRate: 0.00065,
            minutesToNextFunding: 14,
            oiPriceQuadrant: 'short_covering',
        };
        const risky = evaluatePreEntryDanger({
            symbol: 'SOLUSDT', side: 'long', entry: 100, stopLoss: 98, takeProfits: [101.8],
            riskPct: 1.0,
            indicators: riskySnap,
            openPositions: [{ symbol: 'ETHUSDT', side: 'long', riskPct: 1.0 }],
            equityUsd: 10_000,
        });
        assert.equal(risky.clean, false);
        const codes = risky.flags.map(f => f.code);
        for (const expected of [
            'thin_rr', 'correlated_beta_heat', 'tight_stop_noise', 'counter_htf',
            'btc_tide_against', 'low_adx_chop', 'crowded_funding', 'funding_imminent', 'squeeze_exhaustion',
        ]) {
            assert.ok(codes.includes(expected as typeof codes[number]), `missing flag ${expected} in ${codes.join(', ')}`);
        }

        // First-position high-beta risk still triggers correlated_beta_heat even with openPositions: []
        const firstHighHeat = evaluatePreEntryDanger({
            symbol: 'MEMEUSDT', side: 'long', entry: 100, stopLoss: 98, takeProfits: [106],
            riskPct: 2.0, indicators: null, openPositions: [],
        });
        assert.ok(firstHighHeat.flags.some(f => f.code === 'correlated_beta_heat'));

        // Clean setup with aligned BTC tide, strong ADX, good ATR stop, and OI build
        const cleanSnap: TradeIndicatorSnapshot = {
            interval: '15m', capturedAt: AS_OF, source: 'live_candles',
            stopInAtr: 1.6,
            htfAlignedWithSide: true,
            btcTrend1h: 'bullish',
            btcTrend4h: 'bullish',
            adx: 30.2,
            fundingRate: 0.0001,
            minutesToNextFunding: 180,
            oiPriceQuadrant: 'new_longs',
        };
        const clean = evaluatePreEntryDanger({
            symbol: 'SOLUSDT', side: 'long', entry: 100, stopLoss: 98, takeProfits: [106],
            indicators: cleanSnap,
        });
        assert.equal(clean.clean, true);
        assert.equal(clean.flags.length, 0);

        // SSR rendering of PreEntryDangerStrip
        const proposal: TradeProposal = {
            symbol: 'SOLUSDT',
            direction: 'Long',
            entry: 100,
            stopLoss: 98,
            takeProfits: [101.8],
            rationale: 'test',
        };
        const html = renderToStaticMarkup(React.createElement(PreEntryDangerStrip, {
            proposal,
            riskPercent: 1.0,
            initialIndicators: riskySnap,
            initialPositions: [{ symbol: 'ETHUSDT', side: 'long', riskPct: 1.0 }],
            initialEquityUsd: 10_000,
        }));
        assert.ok(html.includes('Pre-entry checks'), html);
        assert.ok(html.includes('Tight stop (0.62 ATR)'), html);
        assert.ok(html.includes('BTC tide bearish'), html);
    });

    it('persists correlatedBetaHeatPct through PaperBrokerService into trainingRecordFor().decision', async () => {
        const svc = await import('../src/services/paper/PaperBrokerService');
        const user = 'phase1-danger-probe';
        await svc.__paperBrokerTestHooks.clear(user);

        const opened = await svc.submitPaperOrder({
            action: 'open_market',
            symbol: 'SOLUSDT',
            side: 'long',
            notional_usd: 1000,
            leverage: 5,
            entry_price: 100,
            stop_loss: 98,
            take_profits: [104],
            thesis: 'Testing correlated beta heat persistence',
        }, {
            username: user,
            nowMs: AS_OF,
            quoteProvider: async () => ({ quote: { last: 100, bestBid: 99.95, bestAsk: 100.05 }, mark: 100, fundingRate: 0.0001 }),
            knownSymbol: async () => true,
        });
        assert.equal(opened.ok, true, JSON.stringify(opened));
        const closed = await svc.submitPaperOrder({
            action: 'close', symbol: 'SOLUSDT', position_id: opened.positionId!,
        }, {
            username: user,
            nowMs: AS_OF + 3_600_000,
            quoteProvider: async () => ({ quote: { last: 103, bestBid: 102.95, bestAsk: 103.05 }, mark: 103, fundingRate: 0.0001 }),
            knownSymbol: async () => true,
        });
        assert.equal(closed.ok, true, JSON.stringify(closed));

        const acct = await svc.getPaperAccount(user, AS_OF + 3_601_000);
        const rows = mergePaperSettlements([], acct.closedTrades, new Set());
        const rec = trainingRecordFor(rows[0]) as { decision: Record<string, unknown> };
        assert.ok(typeof rec.decision.correlatedBetaHeatPct === 'number' && (rec.decision.correlatedBetaHeatPct as number) > 0);
    });
});

describe('Phase 1 — Cross-Exchange Derivatives Radar', () => {
    it('computes funding spread, mark dispersion, parses Bitget ticker, and discloses missing venues', () => {
        const bitget = parseBitgetPublicTicker({
            code: '00000',
            data: [{ symbol: 'BTCUSDT', markPrice: '50040', indexPrice: '50000', fundingRate: '0.00045' }],
        });
        assert.equal(bitget.available, true);
        assert.equal(bitget.markPrice, 50040);
        assert.equal(bitget.fundingRate, 0.00045);
        assert.equal(bitget.basisBps, 8);

        // Empty strings must NOT be coerced to 0
        const blankBitget = parseBitgetPublicTicker({
            code: '00000',
            data: [{ symbol: 'BTCUSDT', markPrice: '', indexPrice: '', fundingRate: '' }],
        });
        assert.equal(blankBitget.available, false);
        assert.equal(blankBitget.fundingRate, null);

        const report = analyzeCrossExchangeSpread('BTCUSDT', [
            { venue: 'binance', markPrice: 50010, indexPrice: 50000, fundingRate: 0.0001, basisBps: 2, available: true },
            { venue: 'okx', markPrice: 50000, indexPrice: 50000, fundingRate: 0.00015, basisBps: 0, available: true },
            { venue: 'bybit', markPrice: null, indexPrice: null, fundingRate: null, basisBps: null, available: false, error: 'timeout' },
            bitget,
        ]);

        assert.deepEqual(report.availableVenues, ['binance', 'okx', 'bitget']);
        assert.deepEqual(report.unavailableVenues, ['bybit']);
        assert.equal(report.fundingSpreadBps, 3.5);
        assert.equal(report.highestFundingVenue?.venue, 'bitget');
        assert.equal(report.lowestFundingVenue?.venue, 'binance');
        assert.ok(typeof report.markDispersionBps === 'number' && report.markDispersionBps > 7 && report.markDispersionBps < 9);
        assert.ok(report.summary.includes('Unavailable: bybit'));
    });
});
