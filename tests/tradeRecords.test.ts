import test from 'node:test';
import assert from 'node:assert/strict';
import { TradeOutcome } from '../src/types/enums';
import type { LoggedTrade } from '../src/types/trade';
import { buildTradeRecords, recentTradesForAgent, strategyScores } from '../src/services/journal/tradeRecords';
import {
    createPaperAccount, evaluatePaperTick, placePaperOrder, type PaperAccount, type PaperOrderInput, type PaperPosition, type PaperSettledTrade,
} from '../src/services/paper/paperCore';
import { paperSettlementToLoggedTrade } from '../src/services/paper/paperJournal';
import { annotatePaperTrade, notesFromTool, readPaperNotes, undocumentedOrder } from '../src/services/paper/paperNotes';
import { readPriceMove, tradesWithoutMove } from '../src/services/paper/paperPriceMove';
import { tradeRecordsCsv, tradeRecordsMarkdown } from '../src/utils/tradeRecordExport';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const T0 = 1_798_186_729_283;
const MIN = 60_000;
const limit: PaperOrderInput = {
    action: 'open_limit', symbol: 'BTCUSDT', side: 'long', entry_price: 50_000, stop_loss: 49_500, take_profits: [50_500, 51_000],
    leverage: 5, risk_pct: 0.5, thesis: 'Retest of a broken trendline',
    notes: { strategy: 'Trendline retest', timeframe: '15m', evidence: 'N=5, +0.28R', cancelIf: '4h close under 49,800', openedBy: 'claude-code' },
};
const place = (account: PaperAccount, input: PaperOrderInput, nowMs: number, last = 50_100): PaperAccount => {
    const receipt = placePaperOrder({ account, input, quote: { last, bestBid: last, bestAsk: last }, nowMs, nextId: p => `${p}-1` });
    assert.equal(receipt.ok, true, receipt.reason);
    return receipt.account!;
};
const tick = (account: PaperAccount, timestamp: number, low: number, high: number): PaperAccount =>
    evaluatePaperTick(account, { symbol: 'BTCUSDT', timestamp, price: high, markPrice: high, low, high }).account;
/** Placed, filled, half sold at the first target; `end` decides the rest. */
const halfSold = (): PaperAccount => {
    let account = place(createPaperAccount(null, T0), limit, T0);
    account = tick(account, T0 + 5 * MIN, 49_990, 50_050);
    return tick(account, T0 + 30 * MIN, 50_100, 50_510);
};

test('a trade that sold at two targets is one record with one result', () => {
    const account = tick(halfSold(), T0 + 90 * MIN, 50_600, 51_010);
    assert.equal(account.closedTrades.length, 2, 'the ledger settles two rows');
    assert.equal(buildTradeRecords(account, [])[0].editable, true);
    const [record, ...rest] = buildTradeRecords(account, account.closedTrades.map(paperSettlementToLoggedTrade));
    assert.equal(rest.length, 0, 'the journal copies are the same trade');
    assert.equal(record.result, 'win');
    assert.deepEqual(record.exits.map(e => [e.reason, e.price]), [['Target hit', 50_500], ['Target hit', 51_000]], 'oldest first');
    assert.equal(record.exit, 50_750);
    assert.ok(Math.abs(record.riskUsd! - 50) < 0.01, 'the whole planned risk, not a half');
    assert.ok(record.netR! > 1.4 && record.netR! < 1.5, String(record.netR));
    assert.deepEqual([record.strategy, record.timeframe, record.why, record.evidence, record.cancelIf, record.openedBy, record.orderType],
        ['Trendline retest', '15m', 'Retest of a broken trendline', 'N=5, +0.28R', '4h close under 49,800', 'claude-code', 'limit']);
    assert.deepEqual(record.targets, [50_500, 51_000], 'the plan as first placed');
    assert.match(record.story, /^Closed in 2 parts: target hit at 50,500\.00, then target hit at 51,000\.00\./);
});

test('a held trade is listed as open, never as a win', () => {
    const account = halfSold();
    const [record] = buildTradeRecords(account, []);
    assert.equal(record.result, 'open');
    assert.equal(record.closedAt, null);
    assert.ok(record.netUsd! > 0, 'what it banked so far is shown');
    assert.match(record.story, /The rest is still open\.$/);
    assert.deepEqual(strategyScores([record]), [], 'and it is not in any score');
});

test('a moved stop joins the record and the first plan stays', () => {
    const opened = halfSold();
    const moved = placePaperOrder({ account: opened, input: { action: 'modify_sl_tp', symbol: 'BTCUSDT', position_id: 'pos-1', stop_loss: 49_900 }, quote: {}, nowMs: T0 + 40 * MIN }).account!;
    const account = tick(moved, T0 + 60 * MIN, 49_850, 50_200);
    const [record] = buildTradeRecords(account, []);
    assert.equal(record.result, 'win', 'the banked half outweighs the small loss on the other');
    assert.equal(record.stop, 49_500);
    assert.deepEqual(record.changes, [{ at: T0 + 40 * MIN, stopLoss: 49_900, takeProfits: [51_000] }]);
    assert.ok(Math.abs(record.riskUsd! - 50) < 0.01);
});

test('a loss says how it was lost', () => {
    let account = place(createPaperAccount(null, T0), limit, T0);
    account = tick(account, T0 + 5 * MIN, 49_990, 50_050);
    account = tick(account, T0 + 20 * MIN, 49_400, 49_600);
    const lost = (high: number): string => buildTradeRecords(
        annotatePaperTrade(account, { action: 'annotate', position_id: 'pos-1', notes: { move: { high, low: 49_400 } } })!, [])[0].story;
    assert.match(lost(50_050), /^Stop hit at .* never went more than 0\.1R our way/);
    assert.match(lost(50_450), /up 0\.9R at its best before it turned/);
    const [record] = buildTradeRecords(account, []);
    assert.equal(record.result, 'loss');
    assert.equal(record.bestR, null, 'unknown until the candles are read');
    assert.doesNotMatch(record.story, /our way/, 'and then nothing is claimed about it');
});

test('a reason cannot be rewritten once the result is known; a lesson can be added', () => {
    const account = tick(halfSold(), T0 + 90 * MIN, 50_600, 51_010);
    const next = annotatePaperTrade(account, {
        action: 'annotate', position_id: 'pos-1', thesis: 'I knew it', notes: { strategy: 'Genius', lesson: 'Take half at the first target' },
    })!;
    for (const row of next.closedTrades) {
        assert.equal(row.thesis, 'Retest of a broken trendline');
        assert.equal(row.notes?.strategy, 'Trendline retest');
        assert.equal(row.notes?.lesson, 'Take half at the first target');
    }
    assert.equal(next.cashBalanceUsd, account.cashBalanceUsd);
    assert.deepEqual(next.closedTrades.map(t => t.netPnlUsd), account.closedTrades.map(t => t.netPnlUsd), 'words never move money');
    assert.equal(annotatePaperTrade(account, { action: 'annotate', position_id: 'nope', notes: { lesson: 'x' } }), null);
    assert.equal(annotatePaperTrade(account, { action: 'annotate', notes: { lesson: 'x' } }), null);
});

test('a trade from before records exist fills its blanks later and shows the rest as not recorded', () => {
    const old = {
        positionId: 'old', symbol: 'BTCUSDT', side: 'long', qty: 0.05102, closedQty: 0.05102, entryPrice: 49_640, exitPrice: 50_280,
        grossPnlUsd: 32.65, feesUsd: 1.02, fundingPaidUsd: 0, netPnlUsd: 31.63, rMultiple: 1.2653, exitReason: 'tp',
        openedAt: T0, closedAt: T0 + 83 * MIN, leverage: 5, stopLoss: 49_150, takeProfits: [50_280], thesis: 'Retest',
    } satisfies PaperSettledTrade;
    const account: PaperAccount = { ...createPaperAccount(null, T0), closedTrades: [old] };
    const [before] = buildTradeRecords(account, []);
    assert.equal(before.strategy, null);
    assert.ok(Math.abs(before.riskUsd! - 25) < 0.01, 'the risk is read back from R');
    assert.match(tradeRecordsMarkdown([before]), /\| Strategy \| Not recorded \|/);
    const filled = annotatePaperTrade(account, { action: 'annotate', position_id: 'old', notes: { strategy: 'Trendline retest' } })!;
    assert.equal(buildTradeRecords(filled, [])[0].strategy, 'Trendline retest');
});

test('records survive a paper account reset, and real trades stand beside them', () => {
    const account = tick(halfSold(), T0 + 90 * MIN, 50_600, 51_010);
    const real = {
        id: 'r1', outcome: TradeOutcome.LOSS, timestamp: new Date(T0 - 60 * MIN).toISOString(), pnlAmount: -12, realizedR: -1,
        analysis: { coinName: 'ETHUSDT', direction: 'Short', strategy: 'Range fade', activeStrategies: [], entryPoints: [{ price: '1,600' }], stopLoss: '1620', takeProfit: [{ price: '1550' }] },
    } as unknown as LoggedTrade;
    const held = { ...real, id: 'r2', outcome: TradeOutcome.PENDING } as LoggedTrade;
    const records = buildTradeRecords(createPaperAccount(null, T0), [...account.closedTrades.map(paperSettlementToLoggedTrade), real, held]);
    assert.deepEqual(records.map(r => [r.number, r.kind, r.coin, r.result]), [[2, 'paper', 'BTCUSDT', 'win'], [1, 'real', 'ETHUSDT', 'loss']]);
    assert.deepEqual(records.map(r => r.editable), [false, false], 'a lesson is only offered where it can be saved');
    assert.deepEqual([records[1].entry, records[1].stop, records[1].strategy], [1_600, 1_620, 'Range fade']);
    assert.deepEqual(strategyScores(records).map(s => [s.strategy, s.wins, s.losses]), [['Trendline retest', 1, 0], ['Range fade', 0, 1]]);
});

test('the CSV has one row per trade and no cell a spreadsheet would run', () => {
    const account = tick(halfSold(), T0 + 90 * MIN, 50_600, 51_010);
    const noted = annotatePaperTrade(account, { action: 'annotate', position_id: 'pos-1', notes: { lesson: '=HYPERLINK("x")\nsecond line' } })!;
    const csv = tradeRecordsCsv(buildTradeRecords(noted, []));
    const [header, row] = csv.split('\r\n');
    assert.equal(csv.split('\r\n').length, 2);
    assert.equal(csv.charCodeAt(0), 0xFEFF, 'Excel reads it as UTF-8');
    assert.equal(header.split('","').length, 34);
    assert.match(row, /^"1","Win","BTCUSDT","Long","Trendline retest","15m","Paper","claude-code","limit"/);
    assert.match(row, /"'=HYPERLINK\(""x""\)\nsecond line"$/);
});

test('the Markdown has a section per trade, and saved words cannot break it', () => {
    const account = tick(halfSold(), T0 + 90 * MIN, 50_600, 51_010);
    const noted = annotatePaperTrade(account, { action: 'annotate', position_id: 'pos-1', notes: { lesson: '# Not a heading\n| nor | a table |' } })!;
    const md = tradeRecordsMarkdown(buildTradeRecords(noted, []), T0);
    assert.match(md, /1 finished trade: 1 won, 0 lost\. Net \+\$/);
    assert.match(md, /\| Trendline retest \| 1 \| 1 \| 0 \| .* \| Too few trades to judge \|/);
    assert.match(md, /\n## Trade 1: BTC\/USDT long · Win \+\$/);
    for (const title of ['Why this trade', 'Evidence', 'Cancel if', 'Exits', 'How it ended', 'Lesson']) assert.ok(md.includes(`**${title}**`), title);
    assert.ok(md.includes('> # Not a heading\n> | nor | a table |'));
});

test('an agent must name the strategy and the reason, and cannot write numbers', () => {
    const order = { action: 'open_limit', symbol: 'BTCUSDT', side: 'long' };
    assert.match(undocumentedOrder(order)!.reason, /add strategy and thesis/);
    assert.match(undocumentedOrder({ ...order, thesis: 'why', strategy: ' ' })!.reason, /add strategy /);
    assert.equal(undocumentedOrder({ ...order, thesis: 'why', strategy: 'Retest' }), null);
    assert.equal(undocumentedOrder({ action: 'close', position_id: 'pos-1' }), null, 'a close is never held up');
    const { notes } = notesFromTool({ ...order, strategy: 'Retest', cancel_if: 'x', move: { high: 9, low: 1 }, plan: {} }, 'agent:claude-code');
    assert.deepEqual(notes, { strategy: 'Retest', cancelIf: 'x', openedBy: 'claude-code' });
    assert.equal(notesFromTool({ action: 'annotate', lesson: 'l' }, 'agent:x').notes?.openedBy, undefined);
});

test('an agent sees which finished trade still needs its lesson', () => {
    const account = tick(halfSold(), T0 + 90 * MIN, 50_600, 51_010);
    const [seen] = recentTradesForAgent(account);
    assert.equal(seen.position_id, 'pos-1');
    assert.equal(seen.lesson, 'missing');
    assert.deepEqual(recentTradesForAgent(halfSold()), [], 'a held trade has no lesson yet');
    assert.equal(recentTradesForAgent(annotatePaperTrade(account, { action: 'annotate', position_id: 'pos-1', notes: { lesson: 'Done' } })!)[0].lesson, 'saved');
});

test('damaged notes lose the damaged field, not the trade', () => {
    assert.deepEqual(readPaperNotes({ strategy: 5, lesson: 'ok', plan: { entry: 'x' }, changes: [null, { at: 1, stopLoss: 2 }], move: 3 }),
        { notes: { lesson: 'ok', changes: [{ at: 1, stopLoss: 2, takeProfits: [] }] } });
    assert.deepEqual(readPaperNotes('junk'), {});
});

test('the best and worst point come from candles inside the trade only', async () => {
    const account = tick(halfSold(), T0 + 90 * MIN, 50_600, 51_010);
    const [trade] = tradesWithoutMove(account);
    assert.equal(tradesWithoutMove(halfSold()).length, 0, 'an open trade is not measured yet');
    const { openedAt, closedAt } = trade.exits[0];
    const bar = (time: number, low: number, high: number) => ({ time, low, high, open: low, close: high, volume: 1 });
    let asked = '';
    const move = await readPriceMove(trade.exits, async (_symbol, interval) => {
        asked = interval;
        return [bar(openedAt - 30_000, 40_000, 60_000), bar(openedAt + MIN, 49_800, 50_900), bar(closedAt - 30_000, 41_000, 61_000)];
    });
    assert.equal(asked, '1m');
    assert.deepEqual(move, { high: 51_000, low: 49_800 }, 'the last fill counts, the wicks outside do not');
    assert.equal(await readPriceMove(trade.exits, async () => []), null, 'no candles is no answer');
    assert.equal(await readPriceMove(trade.exits, async () => [bar(openedAt - 30_000, 40_000, 60_000)]), null, 'nor is a candle that began before the trade');
});

test('the saved account keeps every note through a reload, and annotate works with Paper Mode off', async () => {
    const { storage } = installStorageShim({ initial: [['last_active_user', 'ann']], session: true });
    installWindowShim({ localStorage: storage });
    installDocumentShim();
    const { getPreference, setPreference } = await import('../src/services/infrastructure/PreferencesService');
    const { getPaperAccount, resetPaperAccountForUser, submitPaperOrder } = await import('../src/services/paper/PaperBrokerService');
    const account = halfSold();
    await setPreference('paper_account_v1_ann', JSON.stringify({ ...account, config: { ...account.config, enabled: false } }));
    const loaded = await getPaperAccount('ann');
    assert.deepEqual((loaded.positions[0] as PaperPosition).notes, account.positions[0].notes);
    assert.equal(loaded.closedTrades[0].notes?.strategy, 'Trendline retest');
    const saved = await submitPaperOrder({ action: 'annotate', position_id: 'pos-1', notes: { lesson: 'Wait for the retest' } }, { username: 'ann' });
    assert.equal(saved.ok, true, saved.reason);
    const missing = await submitPaperOrder({ action: 'annotate', position_id: 'gone', notes: { lesson: 'x' } }, { username: 'ann' });
    assert.equal(missing.error, 'trade_not_found');
    assert.match(String(await getPreference('paper_account_v1_ann')), /Wait for the retest/);
    const reset = await resetPaperAccountForUser('ann');
    assert.deepEqual([reset.closedTrades.length, reset.positions.length], [0, 0], 'the reset still empties the ledger');
    const later = await submitPaperOrder({ action: 'annotate', position_id: 'pos-1', notes: { lesson: 'Written after the reset' } }, { username: 'ann' });
    assert.equal(later.ok, true, later.reason);
    const raw = JSON.parse(String(await getPreference('paper_account_v1_ann'))) as PaperAccount;
    assert.equal(buildTradeRecords(raw, [])[0].lesson, 'Written after the reset');
});
