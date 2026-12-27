import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { installStorageShim } from './helpers/testEnvironment';

installStorageShim({ initial: [['last_active_user', 'paper-excursion-persist-probe']], session: true });
import { createPaperAccount, type PaperAccount, type PaperSettledTrade } from '../src/services/paper/paperCore';
import { placePaperOrder } from '../src/services/paper/paperOrders';
import { evaluatePaperTick } from '../src/services/paper/paperTick';
import {
    mergePaperSettlements,
    paperSettlementToLoggedTrade,
} from '../src/services/paper/paperJournal';
import {
    computePaperExcursion,
    measureCandleExcursion,
    summarizePaperOutcome,
} from '../src/services/paper/paperExcursion';
import { computeJournalStats } from '../src/utils/journalAnalytics';
import { tradeTaughtLesson } from '../src/utils/journalProvenance';
import { TradeLogRow } from '../src/components/journal/TradeLogRow';
import { PaperTradeBreakdown } from '../src/components/journal/PaperTradeBreakdown';
import type { LoggedTrade } from '../src/types/trade';
import { TradeOutcome } from '../src/types/enums';

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);

const makeSettlement = (over: Partial<PaperSettledTrade> = {}): PaperSettledTrade => ({
    positionId: 'pos-btc-1',
    symbol: 'BTCUSDT',
    side: 'long',
    qty: 0.05,
    closedQty: 0.05,
    entryPrice: 49645,
    exitPrice: 50280,
    grossPnlUsd: 31.75,
    feesUsd: 0.12,
    fundingPaidUsd: 0,
    netPnlUsd: 31.63,
    rMultiple: 1.28,
    exitReason: 'tp',
    stopLoss: 49150,
    takeProfits: [50280],
    leverage: 5,
    openedAt: NOW,
    closedAt: NOW + 2 * 3_600_000,
    ...over,
});

const renderText = (el: React.ReactElement): string =>
    renderToStaticMarkup(el).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

describe('partial-close grouping and Trade Log counts', () => {
    it('collapses BTC two-slice close into 1 finished loss and counts half-open RIVER as 1 win so far', () => {
        const btcTp1 = makeSettlement({
            positionId: 'pos-btc',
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
            openedAt: NOW,
            closedAt: NOW + 3_600_000,
            thesis: '4h shelf reclaim with tight stop under swing low',
        });
        const btcSl = makeSettlement({
            positionId: 'pos-btc',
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
            openedAt: NOW,
            closedAt: NOW + 5 * 3_600_000,
            thesis: '4h shelf reclaim with tight stop under swing low',
        });
        const riverTp1 = makeSettlement({
            positionId: 'pos-river',
            symbol: 'RIVERUSDT',
            qty: 680,
            closedQty: 680,
            entryPrice: 1.235,
            exitPrice: 1.275,
            stopLoss: 1.198,
            takeProfits: [1.275],
            grossPnlUsd: 27.2,
            feesUsd: 0.52,
            netPnlUsd: 26.68,
            rMultiple: 1.06,
            exitReason: 'tp',
            openedAt: NOW + 1_800_000,
            closedAt: NOW + 4 * 3_600_000,
            thesis: '1h range-low sweep reclaimed; cancel on 1h close below 1.2271',
        });

        const openIds = new Set(['pos-river']);
        const merged = mergePaperSettlements([], [btcSl, riverTp1, btcTp1], openIds);
        assert.equal(merged.length, 2, '3 slices across 2 positions become 2 trade rows');

        const btc = merged.find(t => t.analysis.coinName === 'BTCUSDT')!;
        const river = merged.find(t => t.analysis.coinName === 'RIVERUSDT')!;
        assert.ok(btc && river);

        // BTC: 1 finished trade, net -$0.32, LOSS, 2 exits, nearest target 50280 -> 1.28 R:R
        assert.equal(btc.id, 'paper-pos-btc');
        assert.equal(btc.outcome, TradeOutcome.LOSS);
        assert.equal(btc.paperStillOpen, false);
        assert.equal(btc.pnlAmount, -0.32);
        assert.equal(btc.paperExits?.length, 2);
        assert.equal(btc.analysis.rrRatio, 1.28);

        // RIVER: 1 open partial trade, pending until it closes, counted as a win so far
        assert.equal(river.id, 'paper-pos-river');
        assert.equal(river.outcome, TradeOutcome.PENDING);
        assert.equal(river.paperStillOpen, true);
        assert.equal(river.pnlAmount, 26.68);
        assert.equal(river.paperExits?.length, 1);

        // Journal stats count one win and one loss, not one per exit
        const stats = computeJournalStats(merged);
        assert.equal(stats.total, 2);
        assert.equal(stats.wins, 1);
        assert.equal(stats.losses, 1);
        assert.equal(stats.winRate, 50);

        // No-op replay preserves exact array reference
        const replayed = mergePaperSettlements(merged, [btcSl, riverTp1, btcTp1], openIds);
        assert.equal(replayed, merged);

        // Resetting the paper account while RIVER is half-open must NOT turn RIVER into a finished WIN
        const afterReset = mergePaperSettlements(merged, [], new Set());
        const riverAfterReset = afterReset.find(t => t.analysis.coinName === 'RIVERUSDT')!;
        assert.equal(riverAfterReset.outcome, TradeOutcome.PENDING);
        assert.equal(riverAfterReset.paperStillOpen, true);

        // When RIVER actually closes its second half, it settles into a finished WIN
        const riverTp2 = makeSettlement({
            positionId: 'pos-river',
            symbol: 'RIVERUSDT',
            qty: 680,
            closedQty: 680,
            entryPrice: 1.235,
            exitPrice: 1.305,
            stopLoss: 1.198,
            takeProfits: [1.305],
            grossPnlUsd: 47.6,
            feesUsd: 0.52,
            netPnlUsd: 47.08,
            rMultiple: 1.87,
            exitReason: 'tp',
            openedAt: NOW + 1_800_000,
            closedAt: NOW + 8 * 3_600_000,
            thesis: '1h range-low sweep reclaimed; cancel on 1h close below 1.2271',
        });
        const settledAll = mergePaperSettlements(merged, [btcSl, riverTp2, riverTp1, btcTp1], new Set());
        const riverDone = settledAll.find(t => t.analysis.coinName === 'RIVERUSDT')!;
        assert.equal(riverDone.outcome, TradeOutcome.WIN);
        assert.equal(riverDone.paperStillOpen, false);
        assert.equal(riverDone.pnlAmount, 73.76);
        assert.equal(riverDone.paperExits?.length, 2);
    });

    it('collapses already-saved legacy ungrouped paper rows and books true break-even as BREAKEVEN', () => {
        const s1 = makeSettlement({ positionId: 'pos-legacy', exitReason: 'tp', netPnlUsd: 10, closedAt: NOW + 1000 });
        const s2 = makeSettlement({ positionId: 'pos-legacy', exitReason: 'sl', netPnlUsd: -10, closedAt: NOW + 2000 });
        const legacyRows: LoggedTrade[] = [
            {
                ...paperSettlementToLoggedTrade(s1),
                id: `paper-pos-legacy-tp-${s1.closedAt}`,
                analysis: { ...paperSettlementToLoggedTrade(s1).analysis, strategy: 'paper_broker_simulation' },
                postMortem: s1.thesis,
            },
            {
                ...paperSettlementToLoggedTrade(s2),
                id: `paper-pos-legacy-sl-${s2.closedAt}`,
                analysis: { ...paperSettlementToLoggedTrade(s2).analysis, strategy: 'paper_broker_simulation' },
            },
        ];

        const collapsed = mergePaperSettlements(legacyRows, []);
        assert.equal(collapsed.length, 1);
        assert.equal(collapsed[0].outcome, TradeOutcome.BREAKEVEN);
        assert.equal(collapsed[0].pnlAmount, 0);
        assert.equal(collapsed[0].analysis.strategy, '');

        const rowText = renderText(React.createElement(TradeLogRow, {
            trade: collapsed[0],
            onOpenDetail: () => {},
            isSelected: false,
            onSelect: () => {},
            isInsight: false,
        }));
        assert.ok(rowText.includes('Break-even'), `expected Break-even badge in: ${rowText}`);
        assert.ok(!rowText.includes('paper_broker_simulation'), `must not print internal strategy: ${rowText}`);
    });
});

describe('richer Trade Log rows, thesis display, and price excursion tracking', () => {
    it('uses skillSlug as strategy when present, omits it when absent, and displays thesis without hijacking postMortem', () => {
        const withSkill = paperSettlementToLoggedTrade(makeSettlement({
            skillSlug: 'london-sweep-bos',
            thesis: 'Sweep below Asia low reclaimed on 15m',
            netPnlUsd: -0.32,
        }));
        assert.equal(withSkill.analysis.strategy, 'london-sweep-bos');
        assert.deepEqual(withSkill.analysis.activeStrategies, ['london-sweep-bos']);
        assert.equal(withSkill.postMortem, undefined, 'entry thesis must not hijack postMortem');
        assert.equal(tradeTaughtLesson(withSkill), false);

        const withoutSkill = paperSettlementToLoggedTrade(makeSettlement({
            skillSlug: undefined,
            thesis: 'Range-low bounce with tight stop',
            netPnlUsd: -0.32,
        }));
        assert.equal(withoutSkill.analysis.strategy, '');
        assert.deepEqual(withoutSkill.analysis.activeStrategies, []);

        const rowText = renderText(React.createElement(TradeLogRow, {
            trade: withoutSkill,
            onOpenDetail: () => {},
            isSelected: false,
            onSelect: () => {},
            isInsight: false,
        }));
        assert.ok(!rowText.includes('paper_broker_simulation'), rowText);
        assert.ok(rowText.includes('Range-low bounce with tight stop'), `row should preview saved thesis: ${rowText}`);
        assert.ok(rowText.includes('-$0.32'), `sub-$100 PnL should keep cents: ${rowText}`);
        assert.ok(!rowText.includes('Lesson →'), `entry thesis alone must not trigger Lesson link: ${rowText}`);

        const detailText = renderText(React.createElement(PaperTradeBreakdown, { trade: withoutSkill }));
        assert.ok(detailText.includes('Thesis'), `detail should label thesis clearly: ${detailText}`);
        assert.ok(detailText.includes('Range-low bounce with tight stop'), detailText);
        assert.ok(detailText.includes('What happened'), detailText);
    });

    it('tracks highPrice and lowPrice across ticks in paperCore and explains why the trade won or lost', () => {
        const opened = placePaperOrder({
            account: createPaperAccount(null, NOW),
            input: {
                action: 'open_market',
                symbol: 'BTCUSDT',
                side: 'long',
                notional_usd: 500,
                leverage: 5,
                entry_price: 100,
                stop_loss: 95,
                take_profits: [105, 110],
                thesis: 'Trend continuation after pullback',
            },
            quote: { last: 100, bestBid: 100, bestAsk: 100 },
            nowMs: NOW,
            isKnownSymbol: () => true,
        });
        assert.equal(opened.ok, true, JSON.stringify(opened));
        let acct = opened.account as PaperAccount;
        assert.equal(acct.positions[0].highPrice, acct.positions[0].entryPrice);
        assert.equal(acct.positions[0].lowPrice, acct.positions[0].entryPrice);

        // Tick 1: moves favorably to 104 and dips to 98
        const t1 = evaluatePaperTick(acct, {
            symbol: 'BTCUSDT', timestamp: NOW + 60_000, price: 102, high: 104, low: 98,
        });
        acct = t1.account;
        assert.equal(acct.positions[0].highPrice, 104);
        assert.equal(acct.positions[0].lowPrice, 98);

        // Tick 2: hits TP1 (105) with high 106 (partial exit)
        const t2 = evaluatePaperTick(acct, {
            symbol: 'BTCUSDT', timestamp: NOW + 120_000, price: 105.5, high: 106, low: 101,
        });
        acct = t2.account;
        assert.equal(t2.settlements.length, 1);
        assert.equal(t2.settlements[0].highPrice, 106);
        assert.equal(t2.settlements[0].lowPrice, 98);

        // Tick 3: reverses and stops out remaining half at 95 (low 94.5)
        const t3 = evaluatePaperTick(acct, {
            symbol: 'BTCUSDT', timestamp: NOW + 180_000, price: 94.8, high: 102, low: 94.5,
        });
        assert.equal(t3.settlements.length, 1);
        assert.equal(t3.settlements[0].highPrice, 106);
        // Slipped stop exit price is below 94.5, so lowPrice anchors to the actual exit fill
        assert.equal(t3.settlements[0].lowPrice, t3.settlements[0].exitPrice);
        assert.ok((t3.settlements[0].lowPrice ?? 999) <= 94.5);

        const merged = mergePaperSettlements([], [...t3.settlements, ...t2.settlements], new Set());
        assert.equal(merged.length, 1);
        const exc = computePaperExcursion(merged[0]);
        assert.ok(exc !== null);
        assert.equal(exc.highPrice, 106);
        assert.equal(exc.lowPrice, t3.settlements[0].exitPrice);
        assert.ok(exc.mfePct > 5);
        assert.ok(exc.maePct > 5);

        const summary = summarizePaperOutcome(merged[0]);
        assert.ok(summary.headline.includes('Target hit'), summary.headline);
        assert.ok(summary.headline.includes('Stop hit'), summary.headline);

        // Leveraged excursions on LoggedTrade match leverage * unleveraged price move
        assert.equal(merged[0].maxFavorableExcursion, Math.round(exc.mfePct * 5 * 100) / 100);
        assert.equal(merged[0].maxAdverseExcursion, Math.round(exc.maePct * 5 * 100) / 100);
    });

    it('persists live tick price extremes through PaperBrokerService even without an exit event', async () => {
        const svc = await import('../src/services/paper/PaperBrokerService');
        const user = 'paper-excursion-persist-probe';
        await svc.__paperBrokerTestHooks.clear(user);
        const opened = await svc.submitPaperOrder({
            action: 'open_market',
            symbol: 'BTCUSDT',
            side: 'long',
            notional_usd: 500,
            leverage: 5,
            entry_price: 100,
            stop_loss: 95,
            take_profits: [110],
        }, {
            username: user,
            nowMs: NOW,
            quoteProvider: async () => ({ quote: { last: 100, bestBid: 100, bestAsk: 100 }, mark: 100 }),
            knownSymbol: async () => true,
        });
        assert.equal(opened.ok, true, JSON.stringify(opened));

        // Non-exiting tick prints new high/low extremes — must persist across reload
        await svc.evaluatePaperTick('BTCUSDT', {
            timestamp: NOW + 60_000,
            price: 102,
            high: 104.5,
            low: 97.5,
        }, user);
        const reloaded = await svc.getPaperAccount(user, NOW + 61_000);
        assert.equal(reloaded.positions[0].highPrice, 104.5);
        assert.equal(reloaded.positions[0].lowPrice, 97.5);
    });

    it('preserves broker rMultiple when stop is trailed and preserves user corrections on re-sync', () => {
        const trailed = makeSettlement({
            positionId: 'pos-trailed',
            entryPrice: 100,
            stopLoss: 101, // trailed into profit
            exitPrice: 105,
            rMultiple: 1.5,
            netPnlUsd: 30,
            highPrice: 106,
            lowPrice: 99,
        });
        const staleSaved = {
            ...paperSettlementToLoggedTrade({ ...trailed, highPrice: undefined, lowPrice: undefined }),
            resolutionSource: 'correction' as const,
            correctedFrom: TradeOutcome.LOSS,
            correctedAt: new Date(NOW + 9_000).toISOString(),
            outcome: TradeOutcome.WIN,
            mistakeTags: ['early_entry' as const],
        };
        // Authoritative incoming broker slice must upgrade missing highPrice/lowPrice
        // while keeping user correction metadata and broker rMultiple intact.
        const merged = mergePaperSettlements([staleSaved], [trailed], new Set());
        assert.equal(merged.length, 1);
        assert.equal(merged[0].rMultiple, 1.5);
        assert.equal(merged[0].paper?.highPrice, 106);
        assert.equal(merged[0].resolutionSource, 'correction');
        assert.deepEqual(merged[0].mistakeTags, ['early_entry']);
    });

    it('measureCandleExcursion anchors entry/exit prices and discloses boundary bars honestly', () => {
        const res = measureCandleExcursion({
            side: 'long',
            entryPrice: 100,
            exitPrices: [104],
            stopLoss: 98,
            openedAt: 1_000_000,
            closedAt: 1_600_000,
            barMs: 300_000,
            candles: [
                { time: 900_000, open: 99, high: 101, low: 98.5, close: 100.5, volume: 10 }, // overlaps open
                { time: 1_200_000, open: 100.5, high: 103, low: 99.5, close: 102.5, volume: 10 }, // fully inside
                { time: 1_500_000, open: 102.5, high: 105, low: 102, close: 104, volume: 10 }, // overlaps close
            ],
        });
        assert.ok(res !== null);
        assert.equal(res.highPrice, 105);
        assert.equal(res.lowPrice, 98.5);
        assert.equal(res.boundaryBarsIncluded, true);
        assert.equal(res.candlesUsed, 3);
    });
});
