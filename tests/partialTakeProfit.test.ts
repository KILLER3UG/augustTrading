import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTradeRecords, strategyScores } from '../src/services/journal/tradeRecords';
import { createPaperAccount, type PaperAccount } from '../src/services/paper/paperCore';
import { placePaperOrder } from '../src/services/paper/paperOrders';
import { finishedPaperTrades } from '../src/services/paper/paperReadout';
import { mergePaperSettlements } from '../src/services/paper/paperJournal';
import { evaluatePaperTick } from '../src/services/paper/paperTick';
import { TradeOutcome } from '../src/types/enums';
import type { LoggedTrade } from '../src/types/trade';
import { countedOutcome, countedR } from '../src/utils/countedResult';
import { computeJournalStats } from '../src/utils/journalAnalytics';
import { buildRecentTradesBrief, selectRecentTrades } from '../src/utils/recentTradesBrief';

const T0 = Date.parse('2026-12-27T00:00:00Z');
const MIN = 60_000;

const move = (account: PaperAccount, minutes: number, low: number, high: number): PaperAccount =>
    evaluatePaperTick(account, { symbol: 'BTCUSDT', timestamp: T0 + minutes * MIN, price: high, markPrice: high, low, high }).account;

/** A long from 50,000 with the stop at 49,500, so 1R is 500. */
const opened = (targets: number[]): PaperAccount => {
    const receipt = placePaperOrder({
        account: createPaperAccount(null, T0), nowMs: T0, quote: { last: 50_000, bestBid: 50_000, bestAsk: 50_000 },
        input: { action: 'open_market', symbol: 'BTCUSDT', side: 'long', entry_price: 50_000, stop_loss: 49_500, take_profits: targets, leverage: 5, risk_pct: 0.5 },
    });
    assert.ok(receipt.ok && receipt.account, receipt.reason);
    const account = receipt.account!;
    // The broker service saves the full size with the position.
    account.positions = account.positions.map(p => ({
        ...p, entryContext: { orderType: 'market', initialQty: p.qty, sessionUtc: 'asia', entryHourUtc: 0, entryDayOfWeekUtc: 0 },
    }));
    return account;
};

const logOf = (account: PaperAccount, before: LoggedTrade[] = []): LoggedTrade[] =>
    mergePaperSettlements(before, account.closedTrades, new Set(account.positions.map(p => p.id)));

test('a target hit counts as a win at once, with the money it banked', () => {
    const account = move(opened([51_000, 52_000]), 10, 50_100, 51_010);
    const [row] = logOf(account);
    assert.equal(row.outcome, TradeOutcome.PENDING, 'lessons still wait for the final result');
    assert.equal(countedOutcome(row), TradeOutcome.WIN);
    assert.ok(row.pnlAmount! > 0);
    assert.ok(countedR(row)! > 0.7 && countedR(row)! < 1, `half sold at 2R is about 1R, got ${countedR(row)}`);

    const stats = computeJournalStats([row]);
    assert.deepEqual([stats.wins, stats.losses, stats.winRate], [1, 0, 100]);
    const brief = buildRecentTradesBrief(selectRecentTrades([row], { outcome: 'WIN' }));
    assert.equal(brief.rows[0].outcome, 'WIN (partly open)');
    assert.equal(brief.wins, 1);
    assert.deepEqual(finishedPaperTrades(account), [], 'learning does not see it yet');
});

test('when the rest is stopped out, the net after costs decides', () => {
    const big = move(opened([51_000, 52_000]), 10, 50_100, 51_010);
    const won = move(big, 20, 49_400, 50_000);
    const [wonRow] = logOf(won, logOf(big));
    assert.equal(wonRow.outcome, TradeOutcome.WIN, '+2R on half and -1R on half');

    const small = move(opened([50_250, 52_000]), 10, 50_100, 50_260);
    assert.equal(countedOutcome(logOf(small)[0]), TradeOutcome.WIN);
    const lost = move(small, 20, 49_400, 50_000);
    const [lostRow] = logOf(lost, logOf(small));
    assert.equal(lostRow.outcome, TradeOutcome.LOSS, '+0.5R on half and -1R on half');
    assert.deepEqual([computeJournalStats([lostRow]).wins, computeJournalStats([lostRow]).losses], [0, 1]);
});

test('part closed at a loss counts as a loss so far, so the win rate is not flattered', () => {
    const account = opened([52_000]);
    const receipt = placePaperOrder({
        account, nowMs: T0 + 5 * MIN, quote: { last: 49_800, bestBid: 49_800, bestAsk: 49_800 },
        input: { action: 'close', symbol: 'BTCUSDT', position_id: account.positions[0].id, close_pct: 50 },
    });
    assert.ok(receipt.ok && receipt.account, receipt.reason);
    assert.equal(countedOutcome(logOf(receipt.account!)[0]), TradeOutcome.LOSS);
    const [record] = buildTradeRecords(receipt.account!, []);
    assert.deepEqual([record.result, record.stillOpen, strategyScores([record])[0].losses], ['loss', true, 1]);
});

test('learning reads a trade with two exits as one trade with its net result', () => {
    const account = move(move(opened([51_000, 52_000]), 10, 50_100, 51_010), 20, 49_400, 50_000);
    assert.equal(account.closedTrades.length, 2);
    const [trade, ...rest] = finishedPaperTrades(account);
    assert.equal(rest.length, 0);
    const net = account.closedTrades.reduce((sum, t) => sum + t.netPnlUsd, 0);
    assert.equal(trade.netPnlUsd, net);
    const record = buildTradeRecords(account, [])[0];
    assert.ok(trade.rMultiple > 0, String(trade.rMultiple));
    assert.ok(Math.abs(trade.rMultiple - record.netR!) < 0.01, 'the same R as the Trade Log shows');
});
