import test from 'node:test';
import assert from 'node:assert/strict';
import { TradeOutcome } from '../src/types/enums';
import type { LoggedTrade } from '../src/types/trade';
import { buildTradeRecords, recentTradesForAgent, strategyScores } from '../src/services/journal/tradeRecords';
import {
    createPaperAccount,
    type PaperAccount,
    type PaperOrderInput,
    type PaperPosition,
} from '../src/services/paper/paperCore';
import { placePaperOrder } from '../src/services/paper/paperOrders';
import { evaluatePaperTick } from '../src/services/paper/paperTick';
import { paperPositionToLoggedTrade, paperSettlementToLoggedTrade } from '../src/services/paper/paperJournal';
import {
    annotatePaperTrade, archiveFinishedTrades, notesFromTool, readPaperNotes, undocumentedOrder,
} from '../src/services/paper/paperNotes';
import { readPriceMove, tradesWithoutMove } from '../src/services/paper/paperPriceMove';
import { tradeRecordsCsv, tradeRecordsMarkdown } from '../src/utils/tradeRecordExport';
import { buildPaperOrderFromProposal } from '../src/components/trade/panels/TradeProposalPaperExecution';
import { coerceToolArguments } from '../src/services/analysis/toolArgCoercionCore';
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
/** Placed, filled, half sold at the first target; caller decides the rest. */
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

test('a half-sold trade counts as a win so far, and resetting never marks it as finished', () => {
    const account = halfSold();
    const [openRec] = buildTradeRecords(account, []);
    assert.equal(openRec.result, 'win', 'the banked half counts');
    assert.equal(openRec.stillOpen, true);
    assert.equal(openRec.closedAt, null);
    assert.ok(openRec.netR! > 0.45 && openRec.netR! < 0.5, 'half sold at 1R is half an R of the whole trade');
    assert.equal(strategyScores([openRec])[0].wins, 1);
    assert.match(tradeRecordsMarkdown([openRec]), /0 finished trades and 1 partly closed: 1 won, 0 lost\. Net \+\$/);

    // Review finding #2: resetting while half-sold must NOT archive it as a finished win
    const archived = archiveFinishedTrades(account);
    assert.equal(archived.length, 0, 'still-open partial trade is NOT archived as finished');

    const journalRow = paperPositionToLoggedTrade(account.closedTrades, true);
    assert.equal(journalRow.paperStillOpen, true);
    const afterResetAccount = createPaperAccount(account.config, T0 + 120 * MIN);
    const [afterResetRec] = buildTradeRecords(afterResetAccount, [journalRow]);
    assert.equal(afterResetRec.stillOpen, true, 'a half-sold journal row is not finished by a reset');
    assert.equal(afterResetRec.closedAt, null);
});

test('annotate stamps postHocFields when filling blanks after close and reports no_changes on no-op', () => {
    // Open a legacy-style trade without strategy/cancelIf, then close it
    const bare: PaperOrderInput = {
        action: 'open_market', symbol: 'BTCUSDT', side: 'long', entry_price: 50_000, stop_loss: 49_500, take_profits: [51_000],
        leverage: 5, risk_pct: 0.5,
    };
    let account = place(createPaperAccount(null, T0), bare, T0, 50_000);
    account = tick(account, T0 + 15 * MIN, 49_400, 50_020);

    // Review finding #1: adding strategy/thesis after close marks them in postHocFields
    const res1 = annotatePaperTrade(account, {
        action: 'annotate', position_id: 'pos-1', thesis: 'Added later',
        notes: { strategy: 'Late label', cancelIf: 'Late cancel' },
    });
    assert.equal(res1.found, true);
    assert.equal(res1.changed, true);
    const [rec] = buildTradeRecords(res1.account, []);
    assert.deepEqual([...rec.postHocFields].sort(), ['cancelIf', 'strategy', 'thesis']);
    const [score] = strategyScores([rec]);
    assert.equal(score.strategy, 'Late label (added after close)', 'post-hoc strategy must NOT mix into pre-trade strategy buckets');
    const md = tradeRecordsMarkdown([rec]);
    assert.match(md, /Late label \(added after close\)/);
    assert.match(md, /Why this trade \(added after close\)/);

    // Calling placePaperOrder directly with action:'annotate' never falls through to open_market
    const directAnnotate = placePaperOrder({
        account: res1.account,
        input: { action: 'annotate', symbol: 'BTCUSDT', position_id: 'pos-1', side: 'long', entry_price: 50_000, stop_loss: 49_000, notes: { lesson: 'Direct annotate' } },
        quote: { last: 50_000, bestBid: 50_000, bestAsk: 50_000 },
        nowMs: T0 + 30 * MIN,
    });
    assert.equal(directAnnotate.ok, true);
    assert.equal(directAnnotate.account?.positions.length, 0, 'annotate must NEVER open a market position');
    assert.equal(buildTradeRecords(directAnnotate.account!, [])[0].lesson, 'Direct annotate');

    // Review finding #6a: calling annotate again with same already-filled fields reports changed=false
    const res2 = annotatePaperTrade(res1.account, {
        action: 'annotate', position_id: 'pos-1', thesis: 'Attempted rewrite',
        notes: { strategy: 'Another label' },
    });
    assert.equal(res2.found, true);
    assert.equal(res2.changed, false, 'must NOT report saved/changed when nothing changed');
});

test('partial candle reads never claim absolute "Price never went more than X", while tick reads do', async () => {
    const bare: PaperOrderInput = {
        action: 'open_market', symbol: 'BTCUSDT', side: 'long', entry_price: 50_000, stop_loss: 49_500, take_profits: [51_000],
        leverage: 5, risk_pct: 0.5,
    };
    let account = place(createPaperAccount(null, T0), bare, T0, 50_000);
    account = tick(account, T0 + 5 * MIN, 49_950, 50_100);
    account = tick(account, T0 + 15 * MIN, 49_400, 50_000);

    // Live tick-tracked trade has full-hold tick extremes -> exact claim allowed
    const [tickRec] = buildTradeRecords(account, []);
    assert.equal(tickRec.moveSource, 'ticks');
    assert.equal(tickRec.movePartial, false);
    assert.match(tickRec.story, /Price never went more than 0\.[12]R our way/);

    // Review finding #3: legacy trade without tick extremes falling back to partial candles
    const legacyClosed = account.closedTrades.map(t => ({
        ...t, highPrice: undefined, lowPrice: undefined,
        notes: { ...t.notes, move: { high: 50_050, low: 49_400, source: 'candles' as const, interval: '1m', partial: true } },
    }));
    const [candleRec] = buildTradeRecords({ ...account, closedTrades: legacyClosed }, []);
    assert.equal(candleRec.moveSource, 'candles');
    assert.equal(candleRec.movePartial, true);
    assert.equal(/Price never went more than/.test(candleRec.story), false, 'must not make absolute claim from partial candles');
    assert.match(candleRec.story, /entry\/exit bars excluded/);

    // readPriceMove flags partial when timestamps don't align to candle boundaries
    const bar = (time: number, low: number, high: number) => ({ time, low, high, open: low, close: high, volume: 1 });
    const legacyNoMove = account.closedTrades.map(t => ({ ...t, highPrice: undefined, lowPrice: undefined }));
    const move = await readPriceMove(legacyNoMove, async () => [
        bar(legacyNoMove[0].openedAt + MIN, 49_800, 50_080),
    ]);
    assert.equal(move?.source, 'candles');
    assert.equal(move?.partial, true);
});

test('strategy is never invented from "August plan" or unrequested skillSlug fallback', () => {
    // Review finding #4: proposal without playbookId leaves strategy unset even when skillSlug was auto-attached
    const order = buildPaperOrderFromProposal({
        symbol: 'BTCUSDT', direction: 'Long', entry: 50_000, stopLoss: 49_500, takeProfits: [51_000],
        confidence: 'Medium', rationale: 'Clean level', skillSlug: 'auto-viewed-skill',
    }, 1, 5);
    assert.equal(order.notes?.strategy, undefined, 'must NOT invent strategy from auto-attached skillSlug or "August plan"');
    assert.equal(order.skill_slug, 'auto-viewed-skill');

    // Auto-attached skillSlug without explicit notes.strategy does NOT masquerade as named strategy in TradeRecords
    const bare: PaperOrderInput = {
        action: 'open_market', symbol: 'BTCUSDT', side: 'long', entry_price: 50_000, stop_loss: 49_500, take_profits: [51_000],
        leverage: 5, risk_pct: 0.5, skill_slug: 'last-viewed-skill',
    };
    let account = place(createPaperAccount(null, T0), bare, T0, 50_000);
    account = tick(account, T0 + 10 * MIN, 50_000, 51_050);
    const [rec] = buildTradeRecords(account, []);
    assert.equal(rec.strategy, null, 'implicit skillSlug must not become strategy when notes.strategy was not recorded');
});

test('real break-even trades are included in records and strategy scores', () => {
    // Review finding #5
    const beTrade = {
        id: 'real-be-1',
        outcome: TradeOutcome.BREAKEVEN,
        timestamp: new Date(T0).toISOString(),
        pnlAmount: 0,
        pnlPercent: 0,
        analysis: {
            coinName: 'ETHUSDT', direction: 'Long', strategy: 'Breakout retest',
            entryPoints: [{ price: '3000' }], stopLoss: '2950', takeProfit: [{ price: '3100' }],
        },
    } as unknown as LoggedTrade;
    const records = buildTradeRecords(null, [beTrade]);
    assert.equal(records.length, 1);
    assert.equal(records[0].result, 'even');
    const [score] = strategyScores(records);
    assert.equal(score.trades, 1);
    assert.equal(score.evens, 1);
});

test('close/modify preserves lesson & closeReason, agent close does NOT read "Closed by hand", and recentTrades sorts by close time', () => {
    // Review finding #6b & #6c
    let account = place(createPaperAccount(null, T0), limit, T0);
    account = tick(account, T0 + 5 * MIN, 49_990, 50_050);

    // Modify with cancelIf/lesson attached
    const modReceipt = placePaperOrder({
        account,
        input: {
            action: 'modify_sl_tp', symbol: 'BTCUSDT', position_id: 'pos-1', stop_loss: 49_700,
            ...notesFromTool({ action: 'modify_sl_tp', lesson: 'Tightened after reclaim' }, 'agent:claude-code'),
        },
        quote: {}, nowMs: T0 + 20 * MIN,
    });
    assert.equal(modReceipt.ok, true);
    account = modReceipt.account!;
    assert.equal(account.positions[0].notes?.lesson, 'Tightened after reclaim');

    // Agent close with close_reason and updated lesson
    const closeReceipt = placePaperOrder({
        account,
        input: {
            action: 'close', symbol: 'BTCUSDT', position_id: 'pos-1',
            ...notesFromTool({ action: 'close', close_reason: 'Momentum faded before TP', lesson: 'Good early exit' }, 'agent:claude-code'),
        },
        quote: { last: 50_300 }, nowMs: T0 + 45 * MIN,
    });
    assert.equal(closeReceipt.ok, true);
    const [rec] = buildTradeRecords(closeReceipt.account!, []);
    assert.equal(rec.lesson, 'Good early exit');
    assert.equal(rec.closedBy, 'claude-code');
    assert.equal(rec.exits[0].reason, 'Closed by claude-code (Momentum faded before TP)');
    assert.equal(/Closed by hand/.test(rec.story), false);

    // recentTradesForAgent sorts by closedAt desc, not openedAt
    const secondOpen = placePaperOrder({
        account: closeReceipt.account!,
        input: {
            action: 'open_market', symbol: 'ETHUSDT', side: 'long', entry_price: 3_000, stop_loss: 2_900, take_profits: [3_200],
            leverage: 5, risk_pct: 0.5, thesis: 'Second opened earlier close test', notes: { strategy: 'S2' },
        },
        quote: { last: 3_000, bestBid: 3_000, bestAsk: 3_000 }, nowMs: T0 + 10 * MIN, nextId: p => `${p}-2`,
    }).account!;
    const secondClose = placePaperOrder({
        account: secondOpen,
        input: { action: 'close', symbol: 'ETHUSDT', position_id: 'pos-2' },
        quote: { last: 3_050 }, nowMs: T0 + 90 * MIN,
    }).account!;
    const recent = recentTradesForAgent(secondClose);
    assert.equal(recent[0].position_id, 'pos-2', 'most recently CLOSED trade must come first');
});

test('CSV guards coin cell and all text cells against spreadsheet formulas, and cancelIf/closeReason coerce cleanly', () => {
    // Review finding #6e + Suspicion S2
    const malicious = {
        id: 'real-formula-1',
        outcome: TradeOutcome.WIN,
        timestamp: new Date(T0).toISOString(),
        analysis: {
            coinName: '=CMD|calc', direction: 'Long', strategy: ' +SUM(A1:A2)',
            entryPoints: [{ price: '100' }], stopLoss: '95', takeProfit: [{ price: '110' }],
        },
    } as unknown as LoggedTrade;
    const csv = tradeRecordsCsv(buildTradeRecords(null, [malicious]));
    assert.match(csv, /"'=CMD\|calc"/);
    assert.match(csv, /"' \+SUM\(A1:A2\)"/);

    const { args } = coerceToolArguments('paper_order', { action: 'open_limit', cancelIf: 'close below 49k', closeReason: 'fading' });
    assert.equal(args.cancel_if, 'close below 49k');
    assert.equal(args.close_reason, 'fading');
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
    assert.deepEqual(readPaperNotes({ strategy: 5, lesson: 'ok', plan: { entry: 'x' }, changes: [null, { at: 1, stopLoss: 2 }], move: 3 }),
        { notes: { lesson: 'ok', changes: [{ at: 1, stopLoss: 2, takeProfits: [] }] } });
});

test('saved account keeps notes through reload, annotate works with Paper Mode off, and reset archives only finished trades', async () => {
    const { storage } = installStorageShim({ initial: [['last_active_user', 'ann']], session: true });
    installWindowShim({ localStorage: storage });
    installDocumentShim();
    const { getPreference, setPreference } = await import('../src/services/infrastructure/PreferencesService');
    const { getPaperAccount, resetPaperAccountForUser, submitPaperOrder } = await import('../src/services/paper/PaperBrokerService');
    const finished = tick(halfSold(), T0 + 90 * MIN, 50_600, 51_010);
    await setPreference('paper_account_v1_ann', JSON.stringify({ ...finished, config: { ...finished.config, enabled: false } }));
    const loaded = await getPaperAccount('ann');
    assert.equal(loaded.closedTrades[0].notes?.strategy, 'Trendline retest');
    assert.equal(tradesWithoutMove(loaded).length, 0, 'tick-tracked trade needs no candle fetch');

    const saved = await submitPaperOrder({ action: 'annotate', position_id: 'pos-1', notes: { lesson: 'Wait for the retest' } }, { username: 'ann' });
    assert.equal(saved.ok, true, saved.reason);
    const noop = await submitPaperOrder({ action: 'annotate', position_id: 'pos-1', notes: { lesson: 'Wait for the retest' } }, { username: 'ann' });
    assert.equal(noop.ok, false);
    assert.equal(noop.error, 'no_changes');
    const missing = await submitPaperOrder({ action: 'annotate', position_id: 'gone', notes: { lesson: 'x' } }, { username: 'ann' });
    assert.equal(missing.error, 'trade_not_found');

    const reset = await resetPaperAccountForUser('ann');
    assert.deepEqual([reset.closedTrades.length, reset.positions.length], [0, 0]);
    assert.equal(reset.pastTrades?.length, 2, 'finished trade slices stay archived across reset');
    const later = await submitPaperOrder({ action: 'annotate', position_id: 'pos-1', notes: { lesson: 'Written after reset' } }, { username: 'ann' });
    assert.equal(later.ok, true, later.reason);
    const raw = JSON.parse(String(await getPreference('paper_account_v1_ann'))) as PaperAccount;
    assert.equal(buildTradeRecords(raw, [])[0].lesson, 'Written after reset');
    assert.equal((loaded.positions[0] as PaperPosition | undefined), undefined);
});
