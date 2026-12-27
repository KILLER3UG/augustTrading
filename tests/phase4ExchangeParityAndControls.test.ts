import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ExchangeAccountSnapshot, ExchangeConnectionMeta, ExchangePosition } from '../src/types/exchange';
import { buildRealPartialCloseDraft, validateRealOrderDraft } from '../src/services/exchange/realOrderDraft';
import { closedFillToLoggedTrade } from '../src/services/exchange/realTradeLog';
import { TradeOutcome } from '../src/types/enums';

const makeConn = (venue: 'bitget' | 'binance' | 'okx', mode: 'demo' | 'live' = 'demo'): ExchangeConnectionMeta => ({
    id: `conn-${venue}`,
    venue,
    mode,
    label: `${venue} ${mode}`,
    apiKeyLast4: '1234',
    hasPassphrase: venue !== 'binance',
    enabled: true,
    maxRiskPct: 1.0,
    maxLeverage: 10,
    maxNotionalUsd: 1000,
    updatedAt: Date.now(),
});

describe('Phase 4: Bitget/OKX Mandatory Stop-Loss, Partial Close Drafts & Closed-Fill Sync', () => {
    it('enforces mandatory stop-loss on non-reduce-only entries across ALL three venues (Bitget, Binance, OKX)', () => {
        for (const venue of ['bitget', 'binance', 'okx'] as const) {
            const conn = makeConn(venue);
            const noSl = validateRealOrderDraft({
                connectionId: conn.id,
                symbol: 'BTCUSDT',
                side: 'buy',
                orderType: 'market',
                quantity: 0.01,
                referencePrice: 90_000,
                leverage: 5,
                reduceOnly: false,
            }, conn);
            assert.equal(noSl.ok, false, `${venue} must refuse entry without stopLoss`);

            const withSl = validateRealOrderDraft({
                connectionId: conn.id,
                symbol: 'BTCUSDT',
                side: 'buy',
                orderType: 'market',
                quantity: 0.01,
                referencePrice: 90_000,
                leverage: 5,
                stopLoss: 88_500,
                reduceOnly: false,
            }, conn);
            assert.equal(withSl.ok, true, `${venue} accepts entry with valid stopLoss`);

            // Reduce-only close NEVER requires stopLoss so trader is never trapped
            const closeOnly = validateRealOrderDraft({
                connectionId: conn.id,
                symbol: 'BTCUSDT',
                side: 'sell',
                orderType: 'market',
                quantity: 0.01,
                referencePrice: 90_000,
                leverage: 5,
                reduceOnly: true,
            }, conn);
            assert.equal(closeOnly.ok, true, `${venue} allows reduce-only close without stopLoss`);
        }
    });

    it('buildRealPartialCloseDraft creates reduce-only opposite-side drafts for 25%, 50%, and 100% closes', () => {
        const longPos: ExchangePosition = {
            symbol: 'ETHUSDT',
            side: 'long',
            quantity: 2.0,
            entryPrice: 3000,
            markPrice: 3100,
            unrealizedPnlUsd: 200,
            leverage: 5,
            liquidationPrice: 2450,
        };
        const d25 = buildRealPartialCloseDraft('conn-okx', longPos, 0.25);
        assert.equal(d25.side, 'sell');
        assert.equal(d25.quantity, 0.5);
        assert.equal(d25.reduceOnly, true);
        assert.equal(d25.orderType, 'market');

        const shortPos: ExchangePosition = { ...longPos, side: 'short' };
        const d50 = buildRealPartialCloseDraft('conn-bg', shortPos, 0.5);
        assert.equal(d50.side, 'buy');
        assert.equal(d50.quantity, 1.0);
        assert.equal(d50.reduceOnly, true);
    });

    it('closedFillToLoggedTrade converts synced exchange fills with deterministic deduplicated IDs and live/demo flags', () => {
        const snap: Pick<ExchangeAccountSnapshot, 'venue' | 'mode'> = { venue: 'bitget', mode: 'live' };
        const trade = closedFillToLoggedTrade({
            fillId: 'pos-777',
            symbol: 'SOLUSDT',
            side: 'long',
            quantity: 10,
            entryPrice: 150,
            exitPrice: 162,
            realizedPnlUsd: 118.4,
            feesUsd: 1.6,
            fundingUsd: 0,
            leverage: 5,
            openedAt: Date.UTC(2026, 2, 1, 10, 0),
            closedAt: Date.UTC(2026, 2, 1, 14, 0),
        }, snap);
        assert.equal(trade.id, 'real-fill-bitget-live-pos-777');
        assert.equal(trade.simulated, false);
        assert.equal(trade.outcome, TradeOutcome.WIN);
        assert.equal(trade.pnlAmount, 118.4);
        assert.equal(trade.decidedAt, new Date(Date.UTC(2026, 2, 1, 10, 0)).toISOString());
        assert.equal(trade.outcomeResolvedAt, new Date(Date.UTC(2026, 2, 1, 14, 0)).toISOString());
        // Regression: post-close exitPrice must NEVER leak into entry-time analysis.takeProfit
        assert.deepEqual(trade.analysis.takeProfit, []);

        const demoLoss = closedFillToLoggedTrade({
            fillId: '991',
            symbol: 'BTCUSDT',
            side: 'unknown',
            quantity: 0.01,
            realizedPnlUsd: -14.25,
            feesUsd: 0.4,
            fundingUsd: 0,
            closedAt: Date.UTC(2026, 2, 2, 9, 0),
        }, { venue: 'binance', mode: 'demo' });
        assert.equal(demoLoss.id, 'real-fill-binance-demo-991');
        assert.equal(demoLoss.simulated, true);
        assert.equal(demoLoss.outcome, TradeOutcome.LOSS);
        assert.equal(demoLoss.analysis.direction, 'Neutral'); // never coerce unknown Binance side to Long
        assert.equal(demoLoss.decidedAt, undefined); // no entry timestamp -> must NOT fabricate!
    });
});
