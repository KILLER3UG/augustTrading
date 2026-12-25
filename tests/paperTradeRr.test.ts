import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PaperSettledTrade } from '../src/services/paper/paperCore';
import {
    mergePaperSettlements,
    paperSettlementToLoggedTrade,
} from '../src/services/paper/paperJournal';
import { TradeLogRow } from '../src/components/journal/TradeLogRow';
import { plannedRiskRewardFromAnalysis } from '../src/utils/riskReward';
import type { LoggedTrade } from '../src/types/trade';
import { TradeOutcome } from '../src/types/enums';

const makeSettlement = (over: Partial<PaperSettledTrade> = {}): PaperSettledTrade => ({
    positionId: 'pos-btc-1',
    symbol: 'BTCUSDT',
    side: 'long',
    qty: 0.05,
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
    openedAt: Date.UTC(2026, 11, 25, 10, 0, 0),
    closedAt: Date.UTC(2026, 11, 25, 14, 0, 0),
    ...over,
});

const renderRowRrText = (trade: LoggedTrade): string => {
    const html = renderToStaticMarkup(
        React.createElement(TradeLogRow, {
            trade,
            onOpenDetail: () => {},
            isSelected: false,
            onSelect: () => {},
            isInsight: false,
        }),
    );
    const tokens = html.split(/<[^>]*>/).map(t => t.trim()).filter(Boolean);
    const rrIdx = tokens.indexOf('R:R');
    assert.ok(rrIdx >= 0, `expected R:R column in row: ${tokens.join(' | ')}`);
    return tokens[rrIdx + 1] ?? '';
};

describe('paper trade planned R:R', () => {
    it('stamps planned R:R on new paper journal rows (nearest target over stop)', () => {
        const btcWin = paperSettlementToLoggedTrade(makeSettlement({
            symbol: 'BTCUSDT',
            entryPrice: 49645,
            stopLoss: 49150,
            takeProfits: [50810, 50280], // out-of-order targets must still pick nearest (50280)
        }));
        assert.equal(btcWin.analysis.rrRatio, 1.28);
        assert.equal(renderRowRrText(btcWin), '1.3:1');

        const riverWin = paperSettlementToLoggedTrade(makeSettlement({
            positionId: 'pos-river-1',
            symbol: 'RIVERUSDT',
            entryPrice: 1.235,
            stopLoss: 1.198,
            takeProfits: [1.275],
            exitPrice: 1.275,
            netPnlUsd: 26.68,
        }));
        assert.equal(riverWin.analysis.rrRatio, 1.08);
        assert.equal(renderRowRrText(riverWin), '1.1:1');

        const btcLoss = paperSettlementToLoggedTrade(makeSettlement({
            positionId: 'pos-btc-1',
            symbol: 'BTCUSDT',
            entryPrice: 49645,
            stopLoss: 49150,
            takeProfits: [50810],
            exitReason: 'sl',
            exitPrice: 49150,
            netPnlUsd: -31.95,
            closedAt: Date.UTC(2026, 11, 25, 15, 14, 0),
        }));
        assert.equal(btcLoss.analysis.rrRatio, 2.35);
        assert.equal(renderRowRrText(btcLoss), '2.4:1');

        const shortWin = paperSettlementToLoggedTrade(makeSettlement({
            positionId: 'pos-short-1',
            side: 'short',
            entryPrice: 100,
            stopLoss: 102,
            takeProfits: [96, 92],
            exitPrice: 96,
        }));
        assert.equal(shortWin.analysis.rrRatio, 2);
        assert.equal(renderRowRrText(shortWin), '2.0:1');
    });

    it('leaves rrRatio absent when levels are missing or stop is trailed into profit', () => {
        const noTarget = paperSettlementToLoggedTrade(makeSettlement({
            takeProfits: [],
            exitReason: 'manual_close',
        }));
        assert.equal(noTarget.analysis.rrRatio, undefined);
        assert.equal(renderRowRrText(noTarget), '—');

        const noStop = paperSettlementToLoggedTrade(makeSettlement({
            stopLoss: undefined,
        }));
        assert.equal(noStop.analysis.rrRatio, undefined);
        assert.equal(renderRowRrText(noStop), '—');

        const trailedStop = paperSettlementToLoggedTrade(makeSettlement({
            side: 'long',
            entryPrice: 100,
            stopLoss: 101,
            takeProfits: [105],
        }));
        assert.equal(trailedStop.analysis.rrRatio, undefined);
        assert.equal(renderRowRrText(trailedStop), '—');
    });

    it('backfills rrRatio on already-saved paper rows during mergePaperSettlements without duplicating', () => {
        const settlement = makeSettlement({
            symbol: 'RIVERUSDT',
            entryPrice: 1.235,
            stopLoss: 1.198,
            takeProfits: [1.275],
        });
        const savedLegacyRow: LoggedTrade = {
            ...paperSettlementToLoggedTrade(settlement),
            analysis: {
                ...paperSettlementToLoggedTrade(settlement).analysis,
                rrRatio: undefined,
            },
        };

        const merged = mergePaperSettlements([savedLegacyRow], [settlement]);
        assert.equal(merged.length, 1);
        assert.equal(merged[0].analysis.rrRatio, 1.08);

        // Even after a paper account reset (empty settlements), the saved row's
        // own `paper` snapshot still backfills rrRatio cleanly.
        const mergedWithEmptyBroker = mergePaperSettlements([savedLegacyRow], []);
        assert.equal(mergedWithEmptyBroker.length, 1);
        assert.equal(mergedWithEmptyBroker[0].analysis.rrRatio, 1.08);

        // Idempotent on second replay, returning the exact same reference so
        // React skips re-renders and profile autosaves on no-op boots.
        const replayed = mergePaperSettlements(merged, [settlement]);
        assert.equal(replayed, merged);
        assert.equal(mergePaperSettlements(merged, []), merged);

        // JSON-deserialized `rrRatio: null` is also backfilled.
        const savedNullRr: LoggedTrade = {
            ...savedLegacyRow,
            analysis: { ...savedLegacyRow.analysis, rrRatio: null as unknown as number },
        };
        const backfilledNull = mergePaperSettlements([savedNullRr], []);
        assert.equal(backfilledNull[0].analysis.rrRatio, 1.08);

        // An explicit 0 rrRatio (e.g. inverted SL) is preserved, never overwritten.
        const explicitZero: LoggedTrade = {
            ...savedLegacyRow,
            analysis: { ...savedLegacyRow.analysis, rrRatio: 0 },
        };
        const explicitList = [explicitZero];
        const keptZero = mergePaperSettlements(explicitList, [settlement]);
        assert.equal(keptZero, explicitList);
        assert.equal(keptZero[0].analysis.rrRatio, 0);
    });

    it('plannedRiskRewardFromAnalysis handles ranges and refuses non-positive, neutral, or malformed inputs', () => {
        // Zone entry resolves to midpoint (84250): (86250 - 84250) / (84250 - 83250) = 2.0
        assert.equal(plannedRiskRewardFromAnalysis({
            direction: 'Long',
            entryPoints: [{ price: '84,200 - 84,300' }],
            stopLoss: '83,250',
            takeProfit: [null, { price: '86,250' }],
        }), 2);

        // Neutral or missing direction never fabricates an unsigned R:R.
        assert.equal(plannedRiskRewardFromAnalysis({
            direction: 'Neutral',
            entryPoints: [{ price: '100' }],
            stopLoss: '105',
            takeProfit: [{ price: '110' }],
        }), undefined);
        assert.equal(plannedRiskRewardFromAnalysis({
            entryPoints: [{ price: '100' }],
            stopLoss: '95',
            takeProfit: [{ price: '110' }],
        }), undefined);

        // Non-positive entry or stop loss never fabricates a ratio.
        assert.equal(plannedRiskRewardFromAnalysis({
            direction: 'Long',
            entryPoints: [{ price: '0' }],
            stopLoss: '100',
            takeProfit: [{ price: '200' }],
        }), undefined);
        assert.equal(plannedRiskRewardFromAnalysis({
            direction: 'Long',
            entryPoints: [{ price: '-100' }],
            stopLoss: '95',
            takeProfit: [{ price: '110' }],
        }), undefined);
        assert.equal(plannedRiskRewardFromAnalysis({
            direction: 'Long',
            entryPoints: [{ price: '100' }],
            stopLoss: '0',
            takeProfit: [{ price: '150' }],
        }), undefined);
        assert.equal(plannedRiskRewardFromAnalysis({
            direction: 'Long',
            entryPoints: [{ price: '100' }],
            stopLoss: '-50',
            takeProfit: [{ price: '150' }],
        }), undefined);

        // Garbage/NaN strings and non-array takeProfit degrade cleanly without throwing.
        assert.equal(plannedRiskRewardFromAnalysis({
            direction: 'Long',
            entryPoints: [{ price: 'TBD' }],
            stopLoss: '—',
            takeProfit: null as unknown as Array<{ price?: string }>,
        }), undefined);
    });

    it('renders planned R:R in TradeLogRow for already-saved paper rows missing analysis.rrRatio', () => {
        const base = paperSettlementToLoggedTrade(makeSettlement({
            symbol: 'BTCUSDT',
            entryPrice: 49645,
            stopLoss: 49150,
            takeProfits: [50280],
        }));
        const savedWithoutRr: LoggedTrade = {
            ...base,
            outcome: TradeOutcome.WIN,
            analysis: { ...base.analysis, rrRatio: undefined },
        };
        assert.equal(renderRowRrText(savedWithoutRr), '1.3:1');

        const savedExplicitZero: LoggedTrade = {
            ...base,
            analysis: { ...base.analysis, rrRatio: 0 },
        };
        assert.equal(renderRowRrText(savedExplicitZero), '—');

        const savedTrailedStop: LoggedTrade = {
            ...base,
            analysis: {
                ...base.analysis,
                direction: 'Long',
                entryPoints: [{ description: 'Paper fill', price: '100' }],
                stopLoss: '101',
                takeProfit: [{ price: '105' }],
                rrRatio: undefined,
            },
        };
        assert.equal(renderRowRrText(savedTrailedStop), '—');
    });
});
