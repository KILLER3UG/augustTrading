import test from 'node:test';
import assert from 'node:assert/strict';
import { closedFillToLoggedTrade, mergeExchangeTrade } from '../src/services/exchange/realTradeLog';
import { buildTradeRecords } from '../src/services/journal/tradeRecords';
import { TradeOutcome } from '../src/types/enums';
import type { ExchangeClosedFill } from '../src/types/exchange';
import type { LoggedTrade } from '../src/types/trade';
import { countedOutcome } from '../src/utils/countedResult';
import { computeJournalStats } from '../src/utils/journalAnalytics';

const T0 = Date.UTC(2026, 11, 27);
const HOUR = 3_600_000;
const okx = { venue: 'okx', mode: 'live' } as const;
const binance = { venue: 'binance', mode: 'live' } as const;

const fill = (over: Partial<ExchangeClosedFill> = {}): ExchangeClosedFill => ({
    fillId: `p1-${T0}`, symbol: 'SOLUSDT', side: 'long', quantity: 1, entryPrice: 100, exitPrice: 110,
    realizedPnlUsd: 9, feesUsd: 1, fundingUsd: 0, leverage: 5, openedAt: T0, closedAt: T0 + HOUR, stillOpen: true, ...over,
});
const closed = fill({ quantity: 2, exitPrice: 98, realizedPnlUsd: -6, closedAt: T0 + 2 * HOUR, stillOpen: false });

test('a partial close on an exchange counts at once and becomes the final result later', () => {
    const [part] = mergeExchangeTrade([], closedFillToLoggedTrade(fill(), okx));
    assert.equal(part.outcome, TradeOutcome.PENDING);
    assert.equal(countedOutcome(part), TradeOutcome.WIN);
    assert.equal(part.outcomeResolvedAt, undefined);
    const [record] = buildTradeRecords(null, [part]);
    assert.deepEqual([record.result, record.stillOpen, record.closedAt, record.netUsd], ['win', true, null, 9]);

    const log = mergeExchangeTrade([{ ...part, mistakeTags: ['early_exit'] } as unknown as LoggedTrade], closedFillToLoggedTrade(closed, okx));
    assert.equal(log.length, 1);
    assert.deepEqual([log[0].outcome, log[0].pnlAmount, log[0].exchangeStillOpen], [TradeOutcome.LOSS, -6, false]);
    assert.deepEqual(log[0].mistakeTags, ['early_exit'], 'the trader\'s notes stay');
    assert.deepEqual([computeJournalStats(log).wins, computeJournalStats(log).losses], [0, 1]);
    assert.equal(mergeExchangeTrade(log, closedFillToLoggedTrade(closed, okx)), log, 'syncing again changes nothing');
});

test('rows that older versions added twice become one trade', () => {
    const saved = (over: Partial<ExchangeClosedFill>, from: typeof okx | typeof binance): LoggedTrade =>
        closedFillToLoggedTrade(fill({ stillOpen: false, ...over }), from);
    const okxRows = [
        saved({ fillId: 'p1-b', realizedPnlUsd: -6, closedAt: T0 + 2 * HOUR }, okx),
        saved({ fillId: 'p1-a' }, okx),
    ];
    const other = saved({ fillId: 'p1-c', openedAt: T0 + 5 * HOUR, closedAt: T0 + 6 * HOUR }, okx);
    const log = mergeExchangeTrade([other, ...okxRows], closedFillToLoggedTrade(closed, okx));
    assert.deepEqual(log.map(t => t.pnlAmount), [9, -6], 'the next trade on the coin is left alone');

    const exit = (id: string, hours: number, pnl: number): LoggedTrade =>
        saved({ fillId: id, side: 'unknown', entryPrice: null, openedAt: null, realizedPnlUsd: pnl, closedAt: T0 + hours * HOUR }, binance);
    const joined = mergeExchangeTrade([exit('3', 9, 4), exit('2', 2, -4), exit('1', 1, 10)],
        closedFillToLoggedTrade({ ...closed, realizedPnlUsd: 4.5 }, binance));
    assert.deepEqual(joined.map(t => t.pnlAmount), [4, 4.5]);
    assert.equal(joined[1].analysis.direction, 'Long');
});

test('a corrected result is not overwritten, and an unknown leverage gives no percentage', () => {
    const trade = closedFillToLoggedTrade(closed, okx);
    const corrected = { ...trade, outcome: TradeOutcome.WIN, pnlAmount: 1, resolutionSource: 'correction' } as LoggedTrade;
    const log = [corrected];
    assert.equal(mergeExchangeTrade(log, trade), log);
    assert.equal(closedFillToLoggedTrade({ ...closed, leverage: null }, okx).pnlPercent, undefined);
});
