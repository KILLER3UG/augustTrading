import test from 'node:test';
import assert from 'node:assert/strict';
import { closedFillToLoggedTrade, mergeExchangeTrade, realOrderReceiptToLoggedTrade } from '../src/services/exchange/realTradeLog';
import { trainingRecordFromLoggedTrade } from '../src/services/learning/trainingData/archiveRecords';
import { mergeTrainingArchive } from '../src/services/learning/trainingData/mergeArchive';
import { TradeOutcome } from '../src/types/enums';
import type { ExchangeClosedFill, ExchangeVenue, RealOrderReceipt } from '../src/types/exchange';
import type { LoggedTrade } from '../src/types/trade';
import { withCorrectedOutcome } from '../src/utils/tradeCorrection';

const T0 = Date.UTC(2026, 11, 27);
const MIN = 60_000;

const order = (orderId: string, atMin: number, over: Partial<RealOrderReceipt> = {}): LoggedTrade => {
    const receipt: RealOrderReceipt = {
        ok: true, connectionId: 'c', venue: 'okx', mode: 'live', symbol: 'SOLUSDT', side: 'buy', orderType: 'market',
        orderId, status: 'filled', quantity: 1, price: 100, warnings: [], executedAt: T0 + atMin * MIN, ...over,
    };
    return realOrderReceiptToLoggedTrade(receipt, {
        connectionId: 'c', symbol: receipt.symbol, side: receipt.side, orderType: receipt.orderType, quantity: 1,
        leverage: 20, stopLoss: 95, takeProfit: 110,
    }, { strategy: 'breakout', thesis: 'my plan' });
};
const closed = (id: string, fromMin: number, toMin: number, over: Partial<ExchangeClosedFill> = {}, venue: ExchangeVenue = 'okx'): LoggedTrade =>
    closedFillToLoggedTrade({
        fillId: id, symbol: 'SOLUSDT', side: 'long', quantity: 1, entryPrice: 100.1, exitPrice: 110, realizedPnlUsd: 9,
        feesUsd: 1, fundingUsd: 0, leverage: null, openedAt: T0 + fromMin * MIN, closedAt: T0 + toMin * MIN, ...over,
    }, { venue, mode: 'live' });
const summary = (log: LoggedTrade[]) => log.map(t => [t.id, t.outcome, t.pnlAmount]);

test('the result of a position goes on the order that opened it, and the plan stays', () => {
    const placed = order('7', 0.2);
    const partial = mergeExchangeTrade([placed], closed('p', 0, 30, { stillOpen: true, realizedPnlUsd: 4 }));
    assert.deepEqual(summary(partial), [[placed.id, TradeOutcome.PENDING, 4]]);
    assert.equal(partial[0].exchangeStillOpen, true);

    const log = mergeExchangeTrade(partial, closed('p', 0, 60));
    assert.deepEqual(summary(log), [[placed.id, TradeOutcome.WIN, 9]]);
    const [row] = log;
    assert.deepEqual([row.source, row.leverage, row.decidedAt], ['manual', 20, placed.decidedAt]);
    assert.deepEqual([row.analysis.strategy, row.analysis.historicalCorrelation, row.analysis.stopLoss], ['breakout', 'my plan', '95']);
    assert.equal(row.analysis.entryPoints[0].price, '100.1');
    assert.equal(mergeExchangeTrade(log, closed('p', 0, 60)), log, 'syncing again changes nothing');
});

test('a log that already has both rows gets one, with the notes of both', () => {
    const synced = { ...closed('p', 0, 60), mistakeTags: ['early_exit'] } as unknown as LoggedTrade;
    const log = mergeExchangeTrade([synced, order('7', 0)], closed('p', 0, 60));
    assert.deepEqual(summary(log), [['live-okx-7', TradeOutcome.WIN, 9]]);
    assert.deepEqual(log[0].mistakeTags, ['early_exit']);
});

test('two quick trades on one coin each get their own result', () => {
    const start = [order('2', 1.5), order('1', 0.1)];
    const log = [closed('a', 0, 1), closed('b', 1.4, 5, { realizedPnlUsd: -3 })].reduce(mergeExchangeTrade, start);
    assert.deepEqual(summary(log), [['live-okx-2', TradeOutcome.LOSS, -3], ['live-okx-1', TradeOutcome.WIN, 9]]);
    // Stopped out before August had finished checking the stop.
    assert.equal(mergeExchangeTrade([order('3', 0.5)], closed('c', 0, 0.2)).length, 1);
});

test('an order that fits no position stays open', () => {
    const others = [
        order('short', 0, { side: 'sell' }), order('coin', 0, { symbol: 'BTCUSDT' }), order('demo', 0, { mode: 'demo' }),
        order('late', 90), order('early', -30), order('limit-elsewhere', -30, { orderType: 'limit', price: 90 }),
        withCorrectedOutcome(order('never', 0), TradeOutcome.ENTRY_NOT_HIT, new Date(T0).toISOString()),
    ];
    const log = mergeExchangeTrade(others, closed('p', 0, 60));
    assert.equal(log.length, others.length + 1);
    assert.deepEqual(log.slice(1), others);
});

test('a limit order that waited is found by its price, and on Binance by its id', () => {
    const waiting = order('1', -300, { orderType: 'limit' });
    assert.equal(mergeExchangeTrade([waiting], closed('p', 0, 60, { entryPrice: 100 })).length, 1);

    const rows = [order('8', 0, { venue: 'binance' }), order('9', -300, { venue: 'binance', orderType: 'limit', price: 90 })];
    const log = mergeExchangeTrade(rows, closed('p', 0, 60, { entryOrderIds: ['9'] }, 'binance'));
    assert.deepEqual(summary(log), [['live-binance-8', TradeOutcome.PENDING, undefined], ['live-binance-9', TradeOutcome.WIN, 9]]);
});

test('a result set by hand stays, and a corrected entry price does not keep the trade open', () => {
    const at = new Date(T0).toISOString();
    const byHand = withCorrectedOutcome(order('7', 0), TradeOutcome.BREAKEVEN, at);
    const log = mergeExchangeTrade([byHand], closed('p', 0, 60));
    assert.deepEqual(summary(log), [['live-okx-7', TradeOutcome.BREAKEVEN, undefined]]);
    assert.equal(mergeExchangeTrade(log, closed('p', 0, 60)), log);

    const entryOnly = { ...order('7', 0), resolutionSource: 'correction' } as LoggedTrade;
    assert.equal(mergeExchangeTrade([entryOnly], closed('p', 0, 60))[0].outcome, TradeOutcome.WIN);
});

test('the training archive keeps one record for the order and its position', () => {
    const placed = order('7', 0);
    const position = closed('p', 0, 60);
    const before = mergeTrainingArchive([], [placed, position].map(t => trainingRecordFromLoggedTrade(t)));
    assert.equal(before.length, 2);
    const [row] = mergeExchangeTrade([placed], position);
    const after = mergeTrainingArchive(before, [trainingRecordFromLoggedTrade(row)]);
    assert.deepEqual(after.map(r => [r.id, r.outcome.outcome]), [[placed.id, 'WIN']]);
});
