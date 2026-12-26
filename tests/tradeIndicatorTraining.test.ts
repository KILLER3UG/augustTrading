import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { installStorageShim } from './helpers/testEnvironment';

installStorageShim({ initial: [['last_active_user', 'indicator-training-probe']], session: true });

import type { Kline } from '../src/services/analysis/MarketDataService';
import type { TradeIndicatorSnapshot } from '../src/types/paper';
import {
    computeIndicatorSnapshotFromKlines,
    filterClosedKlines,
} from '../src/services/paper/paperIndicatorSnapshot';
import {
    analyzeTradeOutcomePatterns,
    sanitizeIndicatorSnapshot,
} from '../src/services/paper/paperIndicatorAttribution';
import { mergePaperSettlements } from '../src/services/paper/paperJournal';
import { trainingRecordFor } from '../src/utils/trainingRecord';
import { buildTradeRecords } from '../src/services/journal/tradeRecords';
import { tradeRecordsCsv, tradeRecordsMarkdown } from '../src/utils/tradeRecordExport';
import { PaperTradeBreakdown } from '../src/components/journal/PaperTradeBreakdown';
import { TradeIndicatorComparison } from '../src/components/journal/TradeIndicatorComparison';

const BAR_15M = 15 * 60_000;
const BAR_1H = 60 * 60_000;
const BAR_4H = 4 * 60 * 60_000;
const BASE_MS = Date.UTC(2026, 11, 20, 0, 0, 0);

const renderText = (el: React.ReactElement): string =>
    renderToStaticMarkup(el).replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const makeSeries = (opts: {
    count: number;
    barMs: number;
    startPrice: number;
    step: number;
    endAsOfMs: number;
    buyerDominance?: number;
    volumeScale?: number;
}): Kline[] => {
    const firstTime = opts.endAsOfMs - opts.count * opts.barMs;
    const out: Kline[] = [];
    for (let i = 0; i < opts.count; i++) {
        const wave = Math.sin(i * 0.45) * Math.abs(opts.step) * 1.4;
        const open = Math.max(1, opts.startPrice + i * opts.step + wave);
        const close = Math.max(1, open + opts.step * 0.9 + Math.cos(i * 0.3) * Math.abs(opts.step) * 0.6);
        const high = Math.max(open, close) + Math.abs(opts.step) * 0.8 + 0.2;
        const low = Math.max(0.5, Math.min(open, close) - Math.abs(opts.step) * 0.8 - 0.2);
        const volume = (1000 + (i % 7) * 120) * (opts.volumeScale ?? 1) * (i === opts.count - 1 ? 1.8 : 1);
        const takerBuyVolume = volume * (opts.buyerDominance ?? 0.65);
        out.push({ time: firstTime + i * opts.barMs, open, high, low, close, volume, takerBuyVolume });
    }
    return out;
};

describe('zero-lookahead indicator snapshots', () => {
    it('strictly excludes forming and future bars so entry features never leak future price action', () => {
        const asOfMs = BASE_MS + 220 * BAR_15M;
        const clean15m = makeSeries({ count: 220, barMs: BAR_15M, startPrice: 100, step: 0.25, endAsOfMs: asOfMs, buyerDominance: 0.72 });
        const clean1h = makeSeries({ count: 80, barMs: BAR_1H, startPrice: 95, step: 0.6, endAsOfMs: asOfMs, buyerDominance: 0.7 });
        const clean4h = makeSeries({ count: 60, barMs: BAR_4H, startPrice: 80, step: 1.5, endAsOfMs: asOfMs, buyerDominance: 0.7 });

        // Add one still-forming bar (started 5m before asOfMs, closes 10m AFTER asOfMs)
        // plus 5 violent post-entry crash bars that would destroy RSI/MACD/EMA if leaked.
        const poisoned15m: Kline[] = [
            ...clean15m,
            { time: asOfMs - 5 * 60_000, open: 155, high: 156, low: 80, close: 82, volume: 90_000, takerBuyVolume: 5_000 },
            { time: asOfMs, open: 82, high: 83, low: 60, close: 62, volume: 95_000, takerBuyVolume: 4_000 },
            { time: asOfMs + BAR_15M, open: 62, high: 63, low: 50, close: 51, volume: 99_000, takerBuyVolume: 3_000 },
        ];

        assert.equal(filterClosedKlines(poisoned15m, '15m', asOfMs).length, 220);

        const refPrice = clean15m[clean15m.length - 1].close;
        const stopLoss = refPrice - 2.5;
        const deriv = {
            fundingRate: 0.00012,
            oiUsd: 520_000_000,
            oiChange24hPct: 4.8,
            longShortRatio: 1.18,
            topTraderRatio: 1.32,
            takerBuySellRatio: 1.24,
            bookImbalancePct: 18.5,
        };

        const fromClean = computeIndicatorSnapshotFromKlines({
            klines: clean15m, interval: '15m', asOfMs, side: 'long', refPrice, stopLoss,
            htfKlines: { '1h': clean1h, '4h': clean4h }, derivatives: deriv,
        });
        const fromPoisoned = computeIndicatorSnapshotFromKlines({
            klines: poisoned15m, interval: '15m', asOfMs, side: 'long', refPrice, stopLoss,
            htfKlines: { '1h': clean1h, '4h': clean4h }, derivatives: deriv,
        });

        assert.ok(fromClean, 'expected valid snapshot from 220 closed candles');
        assert.deepEqual(fromPoisoned, fromClean, 'forming/future candles must have ZERO effect on entry indicators');

        assert.ok(typeof fromClean.rsi14 === 'number' && fromClean.rsi14 > 50);
        assert.ok(typeof fromClean.ema20 === 'number' && typeof fromClean.ema50 === 'number' && typeof fromClean.ema200 === 'number');
        assert.equal(fromClean.emaStack, 'bullish');
        assert.ok(typeof fromClean.atr === 'number' && fromClean.atr > 0);
        assert.ok(typeof fromClean.stopInAtr === 'number' && fromClean.stopInAtr > 0);
        assert.ok(typeof fromClean.bbPercentB === 'number' && fromClean.bbPercentB > -1 && fromClean.bbPercentB < 2, `expected 0-1 normalized bbPercentB, got ${fromClean.bbPercentB}`);
        assert.ok(typeof fromClean.bbBandwidth === 'number' && fromClean.bbBandwidth > 0 && fromClean.bbBandwidth < 1, `expected decimal bbBandwidth, got ${fromClean.bbBandwidth}`);
        assert.ok(typeof fromClean.adx === 'number' && fromClean.adx > 0);
        assert.ok(typeof fromClean.rvol === 'number' && fromClean.rvol > 1);
        assert.equal(fromClean.cvdTrend, 'buyers_control');
        assert.equal(fromClean.htfAlignedWithSide, true);
        assert.equal(fromClean.longShortRatio, 1.18);
        assert.equal(fromClean.oiUsd, 520_000_000);

        // 25-bar short series omits MACD (needs >= 34) and EMA50/EMA200 instead of zero-filling
        const short25 = computeIndicatorSnapshotFromKlines({
            klines: clean15m.slice(-25), interval: '15m', asOfMs, side: 'long',
        });
        assert.ok(short25);
        assert.equal(short25.macdDif, undefined);
        assert.equal(short25.macdTrend, undefined);
        assert.equal(short25.ema50, undefined);
        assert.equal(short25.ema200, undefined);
        assert.ok(typeof short25.ema20 === 'number');

        // Short into the same bullish 1h + 4h trend must report counter-HTF
        const shortSnap = computeIndicatorSnapshotFromKlines({
            klines: clean15m, interval: '15m', asOfMs, side: 'short', refPrice, stopLoss: refPrice + 2.5,
            htfKlines: { '1h': clean1h, '4h': clean4h },
        });
        assert.equal(shortSnap?.htfAlignedWithSide, false);

        // Fewer than 20 closed bars must return undefined (never fabricate zeros)
        const tooShort = computeIndicatorSnapshotFromKlines({
            klines: clean15m.slice(0, 10), interval: '15m', asOfMs, side: 'long',
        });
        assert.equal(tooShort, undefined);
    });
});

describe('win/loss pattern attribution and sanitizer', () => {
    it('classifies clean winners, gave-back losers, fee-eroded losers, and strips corrupt fields safely', () => {
        const cleanEntry: TradeIndicatorSnapshot = {
            interval: '15m', capturedAt: BASE_MS, source: 'live_candles',
            rsi14: 56, adx: 31, rvol: 1.85, stopInAtr: 1.6, htfAlignedWithSide: true,
            cvdTrend: 'buyers_control', macdTrend: 'bullish', priceVsEma20Pct: 0.6,
        };
        const cleanWin = analyzeTradeOutcomePatterns({
            side: 'long', outcome: 'win', exitReason: 'tp', grossPnlUsd: 60, netPnlUsd: 58, mfeR: 2.1, maeR: 0.15,
            entryIndicators: cleanEntry,
        });
        assert.ok(cleanWin);
        assert.ok(cleanWin.patternTags.includes('aligned_with_htf'));
        assert.ok(cleanWin.patternTags.includes('strong_trend_entry'));
        assert.ok(cleanWin.patternTags.includes('high_rvol_entry'));
        assert.ok(cleanWin.patternTags.includes('clean_impulse_to_tp'));

        const manualWin = analyzeTradeOutcomePatterns({
            side: 'long', outcome: 'win', exitReason: 'manual_close', grossPnlUsd: 40, netPnlUsd: 38, mfeR: 1.5, maeR: 0.1,
            entryIndicators: cleanEntry,
        });
        assert.ok(manualWin?.patternTags.includes('low_drawdown_win'));
        assert.equal(manualWin?.patternTags.includes('clean_impulse_to_tp'), false);

        const badEntry: TradeIndicatorSnapshot = {
            interval: '15m', capturedAt: BASE_MS, source: 'live_candles',
            rsi14: 74, adx: 14, rvol: 0.55, stopInAtr: 0.65, htfAlignedWithSide: false,
            fundingRate: 0.0008, cvdTrend: 'buyers_control', macdTrend: 'bullish', priceVsEma20Pct: 0.9,
        };
        const badExit: TradeIndicatorSnapshot = {
            interval: '15m', capturedAt: BASE_MS + BAR_1H, source: 'live_candles',
            rsi14: 48, adx: 24, rvol: 1.2, htfAlignedWithSide: false,
            fundingRate: 0.0009, cvdTrend: 'sellers_control', macdTrend: 'bearish', priceVsEma20Pct: -0.7,
        };
        const loser = analyzeTradeOutcomePatterns({
            side: 'long', outcome: 'loss', grossPnlUsd: -40, netPnlUsd: -42, mfeR: 1.15, maeR: 1.0,
            entryIndicators: badEntry, exitIndicators: badExit,
        });
        assert.ok(loser);
        for (const tag of [
            'counter_trend_entry', 'overbought_long', 'low_adx_chop', 'low_rvol_entry',
            'tight_stop_under_1atr', 'crowded_funding_against', 'gave_back_peak_profit',
            'cvd_flipped_against', 'ema20_broken_against', 'macd_flipped_against', 'momentum_faded_at_exit',
        ]) {
            assert.ok(loser.patternTags.includes(tag), `expected tag ${tag} in ${loser.patternTags.join(', ')}`);
        }
        assert.equal(loser.deltas?.rsi14Delta, -26);
        assert.equal(loser.deltas?.ema20Crossed, true);
        assert.equal(loser.deltas?.cvdFlipped, true);

        const feeLoss = analyzeTradeOutcomePatterns({
            side: 'long', outcome: 'loss', grossPnlUsd: 3.5, netPnlUsd: -0.8, mfeR: 0.2, maeR: 0.4,
        });
        assert.ok(feeLoss?.patternTags.includes('fee_eroded_profit'));
        assert.ok(feeLoss?.patternTags.includes('never_moved_in_favor'));

        // Malformed fields are stripped without rejecting valid snapshot envelope
        const sanitized = sanitizeIndicatorSnapshot({
            interval: '15m', capturedAt: BASE_MS, source: 'live_candles',
            rsi14: 61.2, adx: -5, emaStack: 'invalid_enum', rvol: Number.NaN, cvdTrend: 'buyers_control',
        });
        assert.ok(sanitized);
        assert.equal(sanitized.rsi14, 61.2);
        assert.equal(sanitized.adx, undefined);
        assert.equal(sanitized.emaStack, undefined);
        assert.equal(sanitized.rvol, undefined);
        assert.equal(sanitized.cvdTrend, 'buyers_control');
        assert.equal(sanitizeIndicatorSnapshot({ interval: '5m', capturedAt: BASE_MS, source: 'live_candles' }), undefined);
    });
});

describe('end-to-end broker capture, leak-free JSONL export, CSV/MD, and UI', () => {
    it('persists entry & exit indicators across broker reload, populates trainingRecordFor, exports CSV/MD, and renders comparison UI', async () => {
        const svc = await import('../src/services/paper/PaperBrokerService');
        const user = 'indicator-training-probe';
        await svc.__paperBrokerTestHooks.clear(user);

        const openAt = BASE_MS + 220 * BAR_15M;
        const closeAt = openAt + 4 * BAR_15M;

        const entrySnap: TradeIndicatorSnapshot = {
            interval: '15m', capturedAt: openAt, source: 'live_candles',
            rsi6: 64.5, rsi14: 58.2, rsiTrend: 'neutral',
            macdDif: 0.42, macdDea: 0.25, macdHist: 0.17, macdTrend: 'bullish',
            ema20: 99.4, ema50: 98.1, ema200: 94.0,
            priceVsEma20Pct: 0.6, priceVsEma50Pct: 1.94, priceVsEma200Pct: 6.38, emaStack: 'bullish',
            adx: 28.4, plusDi: 29.1, minusDi: 13.2, adxRegime: 'strong_trend_up', trendStrength: 'bullish',
            atr: 1.25, atrPct: 1.25, stopInAtr: 1.6, bbPercentB: 0.68, bbBandwidth: 0.042,
            rvol: 1.72, volumeTrend: 'high', obvTrend: 'rising', obvDivergence: 'none',
            cvdTrend: 'buyers_control', priceVsPoc: 'above', valueAreaPos: 'above',
            vwapDistPct: 0.45, vwapBias: 'bullish', bookImbalancePct: 14,
            tfTrends: { '15m': 'bullish', '1h': 'bullish', '4h': 'bullish' }, htfAlignedWithSide: true,
            fundingRate: 0.0001, oiUsd: 410_000_000, oiChange24hPct: 3.4,
            longShortRatio: 1.12, topTraderRatio: 1.28, takerBuySellRatio: 1.31,
        };
        const exitSnap: TradeIndicatorSnapshot = {
            ...entrySnap,
            capturedAt: closeAt,
            rsi14: 43.0, macdTrend: 'bearish', macdHist: -0.11,
            priceVsEma20Pct: -0.85, adx: 31.2, rvol: 2.1,
            cvdTrend: 'sellers_control', vwapDistPct: -0.6,
            oiUsd: 390_000_000,
        };

        const opened = await svc.submitPaperOrder({
            action: 'open_market',
            symbol: 'SOLUSDT',
            side: 'long',
            notional_usd: 1000,
            leverage: 5,
            entry_price: 100,
            stop_loss: 98,
            take_profits: [104],
            skill_slug: 'ema-reclaim',
            thesis: 'Bullish EMA stack + strong ADX + HTF aligned',
        }, {
            username: user,
            nowMs: openAt,
            quoteProvider: async () => ({ quote: { last: 100, bestBid: 99.95, bestAsk: 100.05 }, mark: 100, fundingRate: 0.0001 }),
            knownSymbol: async () => true,
            indicatorProvider: async () => entrySnap,
        });
        assert.equal(opened.ok, true, JSON.stringify(opened));

        // Prove entry indicators persisted to disk
        const midAcct = await svc.getPaperAccount(user, openAt + 1000);
        assert.equal(midAcct.positions[0].entryContext?.indicatorsAtEntry?.rsi14, 58.2);
        assert.equal(midAcct.positions[0].entryContext?.indicatorsAtEntry?.stopInAtr, 1.6);

        // Price pushes +1.1R then reverses into SL
        await svc.evaluatePaperTick('SOLUSDT', { timestamp: openAt + BAR_15M, price: 102.2, high: 102.3, low: 99.8 }, user);
        await svc.evaluatePaperTick(
            'SOLUSDT',
            { timestamp: closeAt, price: 97.9, high: 99.5, low: 97.8 },
            user,
            { indicatorProvider: async () => exitSnap },
        );

        // Prove exit indicators persisted across reload
        const finalAcct = await svc.getPaperAccount(user, closeAt + 1000);
        assert.equal(finalAcct.closedTrades.length, 1);
        assert.equal(finalAcct.closedTrades[0].indicatorsAtExit?.rsi14, 43.0);
        assert.equal(finalAcct.closedTrades[0].indicatorsAtExit?.cvdTrend, 'sellers_control');

        // Merge into Trade Log row
        const logged = mergePaperSettlements([], finalAcct.closedTrades, new Set());
        assert.equal(logged.length, 1);
        assert.ok(logged[0].analysis.marketConditions.rsi.includes('58.2'), logged[0].analysis.marketConditions.rsi);
        assert.ok(logged[0].analysis.marketConditions.macd.includes('bullish'), logged[0].analysis.marketConditions.macd);
        assert.equal(logged[0].analysis.marketConditions.atr, 1.25);

        // Training JSONL: strict entry vs exit leakage separation
        const rec = trainingRecordFor(logged[0]) as {
            decision: Record<string, unknown>;
            outcome: Record<string, unknown>;
        };
        const decInd = rec.decision.indicatorsAtEntry as TradeIndicatorSnapshot;
        const outInd = rec.outcome.indicatorsAtExit as TradeIndicatorSnapshot;
        assert.equal(decInd.rsi14, 58.2);
        assert.equal(decInd.htfAlignedWithSide, true);
        assert.equal('indicatorsAtExit' in rec.decision, false, 'exit indicators must NEVER leak into decision');
        assert.equal('indicatorDeltas' in rec.decision, false, 'indicator deltas must NEVER leak into decision');
        assert.equal('patternTags' in rec.decision, false, 'outcome patternTags must NEVER leak into decision');
        assert.equal(outInd.rsi14, 43.0);
        assert.equal((rec.outcome.indicatorDeltas as Record<string, unknown>).rsi14Delta, -15.2);
        assert.equal((rec.outcome.indicatorDeltas as Record<string, unknown>).cvdFlipped, true);
        const tags = rec.outcome.patternTags as string[];
        assert.ok(tags.includes('aligned_with_htf'));
        assert.ok(tags.includes('gave_back_peak_profit'));
        assert.ok(tags.includes('cvd_flipped_against'));
        assert.ok(tags.includes('ema20_broken_against'));
        assert.ok(typeof rec.outcome.whyWonOrLost === 'string' && rec.outcome.whyWonOrLost.includes('RSI14'));

        // Trade Records + CSV/MD exports include indicators & patterns
        const records = buildTradeRecords(finalAcct, logged);
        assert.equal(records.length, 1);
        assert.equal(records[0].indicatorsAtEntry?.rsi14, 58.2);
        assert.equal(records[0].indicatorsAtExit?.rsi14, 43.0);
        const csv = tradeRecordsCsv(records);
        assert.ok(csv.includes('Entry RSI14'), 'CSV header must include Entry RSI14');
        assert.ok(csv.includes('58.2') && csv.includes('43'), 'CSV row must contain entry and exit RSI14');
        assert.ok(csv.includes('cvd_flipped_against'), 'CSV row must contain pattern tags');
        const md = tradeRecordsMarkdown(records);
        assert.ok(md.includes('Indicator patterns (why it won/lost)'));
        assert.ok(md.includes('cvd_flipped_against'));

        // UI renders entry -> exit indicators and pattern tags cleanly
        const breakdownText = renderText(React.createElement(PaperTradeBreakdown, { trade: logged[0] }));
        assert.ok(breakdownText.includes('Indicators & pattern attribution'), breakdownText);
        assert.ok(breakdownText.includes('58.2') && breakdownText.includes('43.0'), breakdownText);
        assert.ok(breakdownText.includes('-15.2'), breakdownText);
        assert.ok(breakdownText.includes('CVD flipped against'), breakdownText);

        const compText = renderText(React.createElement(TradeIndicatorComparison, {
            entry: entrySnap, exit: exitSnap, attribution: records[0].attribution, compact: true,
        }));
        assert.ok(compText.includes('Gave back peak profit'), compText);

        // Resting limit order refreshes entry indicators at actual fill time
        const limUser = 'indicator-limit-fill-probe';
        await svc.__paperBrokerTestHooks.clear(limUser);
        const placedSnap: TradeIndicatorSnapshot = { ...entrySnap, rsi14: 66.0, capturedAt: openAt };
        const filledSnap: TradeIndicatorSnapshot = { ...entrySnap, rsi14: 39.5, capturedAt: openAt + BAR_1H };
        await svc.submitPaperOrder({
            action: 'open_limit', symbol: 'ETHUSDT', side: 'long',
            notional_usd: 500, leverage: 5, entry_price: 95, stop_loss: 90, take_profits: [105],
        }, {
            username: limUser, nowMs: openAt,
            quoteProvider: async () => ({ quote: { last: 100 }, mark: 100 }),
            knownSymbol: async () => true,
            indicatorProvider: async () => placedSnap,
        });
        const beforeFill = await svc.getPaperAccount(limUser, openAt + 1000);
        assert.equal(beforeFill.pendingOrders[0].entryContext?.indicatorsAtEntry?.rsi14, 66.0);

        await svc.evaluatePaperTick(
            'ETHUSDT',
            { timestamp: openAt + BAR_1H, price: 94.8, low: 94.5, high: 96, markPrice: 94.9 },
            limUser,
            { indicatorProvider: async () => filledSnap },
        );
        const afterFill = await svc.getPaperAccount(limUser, openAt + BAR_1H + 1000);
        assert.equal(afterFill.positions[0].entryContext?.indicatorsAtEntry?.rsi14, 39.5);

        // Resting limit that fills WITHOUT a fill-time provider clears stale placement indicators
        const staleLimUser = 'indicator-stale-limit-probe';
        await svc.__paperBrokerTestHooks.clear(staleLimUser);
        await svc.submitPaperOrder({
            action: 'open_limit', symbol: 'ETHUSDT', side: 'long',
            notional_usd: 500, leverage: 5, entry_price: 95, stop_loss: 90, take_profits: [105],
        }, {
            username: staleLimUser, nowMs: openAt,
            quoteProvider: async () => ({ quote: { last: 100 }, mark: 100 }),
            knownSymbol: async () => true,
            indicatorProvider: async () => placedSnap,
        });
        await svc.evaluatePaperTick('ETHUSDT', { timestamp: openAt + BAR_1H, price: 94.8, low: 94.5, high: 96, markPrice: 94.9 }, staleLimUser);
        const clearedFill = await svc.getPaperAccount(staleLimUser, openAt + BAR_1H + 1000);
        assert.equal(clearedFill.positions[0].entryContext?.indicatorsAtEntry, undefined, 'stale placement snapshot must be cleared on fill');

        // Open partial trade (TP1 hit, remainder still open) must NOT emit trade-level exit indicators or exit deltas
        const partialRows = mergePaperSettlements([], [{
            ...finalAcct.closedTrades[0],
            exitReason: 'tp',
            closedQty: 5,
            netPnlUsd: 20,
            grossPnlUsd: 21,
            rMultiple: 1.0,
        }], new Set([finalAcct.closedTrades[0].positionId]));
        assert.equal(partialRows[0].paperStillOpen, true);
        assert.equal(partialRows[0].indicatorsAtExit, undefined);
        const partialRec = trainingRecordFor(partialRows[0]) as { outcome: Record<string, unknown> };
        assert.equal(partialRec.outcome.indicatorsAtExit, null);
        assert.equal(partialRec.outcome.indicatorDeltas, null);
        const partialExits = partialRec.outcome.exits as Array<Record<string, unknown>>;
        assert.equal((partialExits[0].indicatorsAtExit as TradeIndicatorSnapshot | null)?.rsi14, 43.0);
    });
});
