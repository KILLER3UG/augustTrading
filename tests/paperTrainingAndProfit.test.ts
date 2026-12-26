import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { installStorageShim } from './helpers/testEnvironment';

installStorageShim({ initial: [['last_active_user', 'training-record-probe']], session: true });

import type { PaperSettledTrade } from '../src/services/paper/paperCore';
import {
    mergePaperSettlements,
    paperPositionToLoggedTrade,
    paperSettlementToLoggedTrade,
} from '../src/services/paper/paperJournal';
import { buildPaperEntryContext } from '../src/services/paper/paperEntryContext';
import { trainingRecordFor } from '../src/utils/trainingRecord';
import { computeJournalStats } from '../src/utils/journalAnalytics';
import { TradeLogRow } from '../src/components/journal/TradeLogRow';
import { PaperTradeBreakdown } from '../src/components/journal/PaperTradeBreakdown';
import {
    clearCachedRegimesForTests,
    recordCachedRegime,
    recordCachedReplayStats,
    recordCachedSpotVsPerp,
} from '../src/services/trade/marketReadCache';

const NOW = Date.UTC(2026, 11, 25, 13, 30, 0); // Friday 13:30 UTC (London/NY overlap)

const renderText = (el: React.ReactElement): string =>
    renderToStaticMarkup(el).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

const makeSettlement = (over: Partial<PaperSettledTrade> = {}): PaperSettledTrade => ({
    positionId: 'pos-river-1',
    symbol: 'RIVERUSDT',
    side: 'long',
    qty: 680,
    closedQty: 680,
    entryPrice: 1.235,
    exitPrice: 1.275,
    grossPnlUsd: 27.2,
    feesUsd: 0.52,
    fundingPaidUsd: 0,
    netPnlUsd: 26.68,
    rMultiple: 1.06,
    exitReason: 'tp',
    stopLoss: 1.198,
    takeProfits: [1.275, 1.305],
    leverage: 5,
    openedAt: NOW,
    closedAt: NOW + 3 * 3_600_000,
    highPrice: 1.285,
    lowPrice: 1.22,
    skillSlug: 'range-low-sweep',
    thesis: '1h range low swept and reclaimed',
    ...over,
});

describe('Trade Log profit ($) and percentage profit (%)', () => {
    it('stores leveraged pnlPercent alongside pnlAmount and displays both on TradeLogRow and PaperTradeBreakdown', () => {
        const river = paperSettlementToLoggedTrade(makeSettlement());
        // Closed notional = 680 * 1.235 = 839.80; margin at 5x = 167.96; ROE = 26.68 / 167.96 = 15.88%
        assert.equal(river.pnlAmount, 26.68);
        assert.equal(river.pnlPercent, 15.88);

        const rowText = renderText(React.createElement(TradeLogRow, {
            trade: river,
            onOpenDetail: () => {},
            isSelected: false,
            onSelect: () => {},
            isInsight: false,
        }));
        assert.ok(rowText.includes('+$26.68'), `expected dollar profit in: ${rowText}`);
        assert.ok(rowText.includes('+15.9%'), `expected percentage profit in: ${rowText}`);

        // Small loss keeps 2 decimals on both $ and % (never rounds -$0.32 / -0.03% to 0)
        const btcLoss = paperPositionToLoggedTrade([
            makeSettlement({
                positionId: 'pos-btc-1',
                symbol: 'BTCUSDT',
                qty: 0.05,
                closedQty: 0.05,
                entryPrice: 49645,
                exitPrice: 50280,
                stopLoss: 49150,
                takeProfits: [50280],
                grossPnlUsd: 31.75,
                feesUsd: 0.12,
                netPnlUsd: 31.63,
                rMultiple: 1.28,
                exitReason: 'tp',
            }),
            makeSettlement({
                positionId: 'pos-btc-1',
                symbol: 'BTCUSDT',
                qty: 0.05,
                closedQty: 0.05,
                entryPrice: 49645,
                exitPrice: 49150,
                stopLoss: 49150,
                takeProfits: [50810],
                grossPnlUsd: -24.75,
                feesUsd: 7.20,
                netPnlUsd: -31.95,
                rMultiple: -1.29,
                exitReason: 'sl',
                closedAt: NOW + 5 * 3_600_000,
            }),
        ], false);
        assert.equal(btcLoss.pnlAmount, -0.32);
        assert.equal(btcLoss.pnlPercent, -0.03);

        const btcRow = renderText(React.createElement(TradeLogRow, {
            trade: btcLoss,
            onOpenDetail: () => {},
            isSelected: false,
            onSelect: () => {},
            isInsight: false,
        }));
        assert.ok(btcRow.includes('-$0.32'), btcRow);
        assert.ok(btcRow.includes('-0.03%'), btcRow);

        const detailText = renderText(React.createElement(PaperTradeBreakdown, { trade: river }));
        assert.ok(detailText.includes('+$26.68'), detailText);
        assert.ok(detailText.includes('+15.88%'), detailText);
        assert.ok(detailText.includes('+3.24%'), `expected unleveraged price return % in: ${detailText}`);

        // Journal stats expectancyR must use true R (1.06R), NOT leveraged pnlPercent (15.88)
        const stats = computeJournalStats([river]);
        assert.equal(stats.expectancyR, 1.1);
        assert.equal(stats.avgWinR, 1.1);
    });
});

describe('comprehensive AI training data capture and zero-leakage JSONL export', () => {
    it('captures full entry-time context through PaperBrokerService and exports leak-free training records', async () => {
        clearCachedRegimesForTests();
        recordCachedRegime('BTCUSDT', 'trending_up', '4h', NOW);
        recordCachedRegime('BTCUSDT', 'pullback', '1h', NOW);
        recordCachedSpotVsPerp('BTCUSDT', 'spot_absorption', NOW);
        recordCachedReplayStats('BTCUSDT', { sampleCount: 18, winRate: 0.61, expectancyR: 0.42 }, NOW);

        const svc = await import('../src/services/paper/PaperBrokerService');
        const user = 'training-record-probe';
        await svc.__paperBrokerTestHooks.clear(user);

        const opened = await svc.submitPaperOrder({
            action: 'open_market',
            symbol: 'BTCUSDT',
            side: 'long',
            notional_usd: 1000,
            leverage: 5,
            entry_price: 100,
            stop_loss: 98,
            take_profits: [104, 108],
            skill_slug: 'trend-pullback',
            thesis: '4h uptrend + 1h pullback reclaim with spot leading',
        }, {
            username: user,
            nowMs: NOW,
            quoteProvider: async () => ({
                quote: { last: 100, bestBid: 99.95, bestAsk: 100.05 },
                mark: 100.02,
                fundingRate: 0.0001,
            }),
            knownSymbol: async () => true,
        });
        assert.equal(opened.ok, true, JSON.stringify(opened));

        // Reload to prove entryContext persisted on open position
        const acct = await svc.getPaperAccount(user, NOW + 1_000);
        const pos = acct.positions[0];
        assert.ok(pos.entryContext, 'entryContext must be stored and persisted on open position');
        assert.equal(pos.entryContext.orderType, 'market');
        assert.equal(pos.entryContext.regime, 'pullback');
        assert.equal(pos.entryContext.regimesByTf?.['4h'], 'trending_up');
        assert.equal(pos.entryContext.spotVsPerp, 'spot_absorption');
        assert.equal(pos.entryContext.fundingRateAtEntry, 0.0001);
        assert.equal(pos.entryContext.sessionUtc, 'overlap');
        assert.equal(pos.entryContext.entryHourUtc, 13);
        assert.equal(pos.entryContext.openPositionsAtEntry, 0);
        assert.ok((pos.entryContext.spreadBps ?? 0) > 0);
        assert.equal(pos.entryContext.initialStopLoss, 98);
        assert.deepEqual(pos.entryContext.initialTakeProfits, [104, 108]);

        // Tick through profit and close at TP1 then TP2
        await svc.evaluatePaperTick('BTCUSDT', {
            timestamp: NOW + 60_000, price: 102, high: 103, low: 99.2,
        }, user);
        const closed = await svc.submitPaperOrder({
            action: 'close',
            symbol: 'BTCUSDT',
            position_id: pos.id,
        }, {
            username: user,
            nowMs: NOW + 3_600_000,
            quoteProvider: async () => ({
                quote: { last: 104, bestBid: 103.98, bestAsk: 104.02 },
                mark: 104,
                fundingRate: 0.0001,
            }),
            knownSymbol: async () => true,
        });
        assert.equal(closed.ok, true, JSON.stringify(closed));

        const finalAcct = await svc.getPaperAccount(user, NOW + 3_601_000);
        const rows = mergePaperSettlements([], finalAcct.closedTrades, new Set());
        assert.equal(rows.length, 1);

        const rec = trainingRecordFor(rows[0]) as {
            schemaVersion: number;
            decision: Record<string, unknown>;
            outcome: Record<string, unknown>;
            lesson: Record<string, unknown>;
            provenance: Record<string, unknown>;
        };
        assert.equal(rec.schemaVersion, 2);

        // Decision nest holds ONLY entry-time features (zero outcome leakage)
        assert.equal(rec.decision.symbol, 'BTCUSDT');
        assert.equal(rec.decision.strategy, 'trend-pullback');
        assert.equal(rec.decision.thesis, '4h uptrend + 1h pullback reclaim with spot leading');
        assert.equal(rec.decision.orderType, 'market');
        assert.equal(rec.decision.marketRegime, 'pullback');
        assert.equal(rec.decision.spotVsPerpAtEntry, 'spot_absorption');
        assert.equal(rec.decision.fundingRateAtEntry, 0.0001);
        assert.equal(rec.decision.sessionUtc, 'overlap');
        assert.equal(rec.decision.entryHourUtc, 13);
        assert.ok(typeof rec.decision.plannedRr === 'number' && rec.decision.plannedRr > 1.5);
        assert.ok(typeof rec.decision.stopDistancePct === 'number' && rec.decision.stopDistancePct > 1.5);
        assert.equal('pnlAmount' in rec.decision, false, 'outcome must never leak into decision');
        assert.equal('exitPrice' in rec.decision, false, 'exit must never leak into decision');
        assert.equal('followedPlan' in rec.decision, false, 'post-trade followedPlan must live in lesson, not decision');
        assert.equal('followedPlan' in rec.lesson, true);

        // Outcome nest holds full post-entry label & path metrics
        assert.equal(rec.outcome.outcome, 'WIN');
        assert.equal(rec.outcome.resolved, true);
        assert.equal(rec.outcome.stillOpen, false);
        assert.ok(typeof rec.outcome.pnlAmount === 'number' && rec.outcome.pnlAmount > 0);
        assert.ok(typeof rec.outcome.pnlPercent === 'number' && rec.outcome.pnlPercent > 10);
        assert.ok(typeof rec.outcome.priceReturnPct === 'number' && rec.outcome.priceReturnPct > 3);
        assert.ok(typeof rec.outcome.feesUsd === 'number' && rec.outcome.feesUsd > 0);
        assert.ok(typeof rec.outcome.holdingDurationMs === 'number' && rec.outcome.holdingDurationMs === 3_600_000);
        assert.ok(Array.isArray(rec.outcome.exits) && rec.outcome.exits.length === 1);
        assert.ok(typeof rec.outcome.highPrice === 'number' && rec.outcome.highPrice >= 104);
        assert.ok(typeof rec.outcome.lowPrice === 'number' && rec.outcome.lowPrice <= 99.2);
        assert.ok(typeof rec.outcome.captureEfficiencyPct === 'number');
        assert.equal(rec.provenance.positionId, pos.id);

        // Helper sanity check for UTC session buckets
        const asia = buildPaperEntryContext({
            orderType: 'limit', side: 'short', entryPrice: 100, stopLoss: 102, takeProfits: [96],
            qty: 1, leverage: 5, marginUsd: 20, riskUsd: 2, equityAtEntryUsd: 10_000,
            openPositionsAtEntry: 1, openedAt: Date.UTC(2026, 11, 25, 3, 0, 0),
        });
        assert.equal(asia.sessionUtc, 'asia');
        assert.equal(asia.riskPctOfEquity, 0.02);

        // Resting limit order must not fabricate mark=limitPrice at placement,
        // and must refresh fill-time session/hour/mark/equity when filled later.
        const limUser = 'training-limit-probe';
        await svc.__paperBrokerTestHooks.clear(limUser);
        const placed = await svc.submitPaperOrder({
            action: 'open_limit',
            symbol: 'BTCUSDT',
            side: 'long',
            notional_usd: 500,
            leverage: 5,
            entry_price: 95,
            stop_loss: 90,
            take_profits: [105],
        }, {
            username: limUser,
            nowMs: Date.UTC(2026, 11, 25, 2, 0, 0), // 02:00 UTC (Asia)
            quoteProvider: async () => ({ quote: { last: 100 }, mark: 100 }),
            knownSymbol: async () => true,
        });
        assert.equal(placed.ok, true, JSON.stringify(placed));
        const pendingAcct = await svc.getPaperAccount(limUser, Date.UTC(2026, 11, 25, 2, 0, 1));
        assert.equal(pendingAcct.pendingOrders[0].entryContext?.markPriceAtEntry, undefined);

        // Fill happens 12 hours later during London/NY overlap (14:00 UTC)
        await svc.evaluatePaperTick('BTCUSDT', {
            timestamp: Date.UTC(2026, 11, 25, 14, 0, 0),
            price: 94.8,
            low: 94.5,
            high: 96,
            markPrice: 94.9,
            fundingRate: 0.0002,
        }, limUser);
        const filledAcct = await svc.getPaperAccount(limUser, Date.UTC(2026, 11, 25, 14, 0, 1));
        assert.equal(filledAcct.positions.length, 1);
        assert.equal(filledAcct.positions[0].entryContext?.sessionUtc, 'overlap');
        assert.equal(filledAcct.positions[0].entryContext?.entryHourUtc, 14);
        assert.equal(filledAcct.positions[0].entryContext?.markPriceAtEntry, 94.9);
        assert.equal(filledAcct.positions[0].entryContext?.fundingRateAtEntry, 0.0002);
        assert.equal(filledAcct.positions[0].entryContext?.orderCreatedAt, Date.UTC(2026, 11, 25, 2, 0, 0));

        clearCachedRegimesForTests();
    });
});
