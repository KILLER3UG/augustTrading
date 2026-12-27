/**
 * A tool result over its budget is shortened, and the seat must not misread
 * what is left. On 2026-12-25 `paper_account` came back with
 * `_omitted: { pendingOrders: 2 }` (the LENGTH of `[]`), and the desk told the
 * trader "Two pending orders remain open". There were none.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { budgetToolContent } from '../src/services/analysis/deskTools/budgetToolContent';
import { paperAccountContent, paperOrderContent } from '../src/services/analysis/deskTools/paperToolContent';
import { DEFAULT_PAPER_RISK_LIMITS, paperAccountView, type PaperAccount, type PaperAccountView, type PaperEvent } from '../src/services/paper/paperCore';

type Shaped = Record<string, unknown> & { _omitted?: Record<string, unknown> };
const parse = (text: string): Shaped => JSON.parse(text.slice(0, text.lastIndexOf('}') + 1)) as Shaped;

const thesis = 'Limit at the bottom of the 1h range: lows held five times and the sweep was reclaimed. Targets: broken level, then the range high. Thin evidence: 1h trend_pullback long N=5, 15m turtle_soup N=7. Cancel on a 1h close below 1.2271 or if 1.305 trades first.';
const position = (n: number) => ({
    id: `pos-my2t4pqp-e37jt${n}`, symbol: `COIN${n}USDT`, side: 'long', qty: 679.9304381299959, entryPrice: 1.235,
    liquidationPrice: 0.994175, stopLoss: 1.198, takeProfits: [1.275, 1.305], leverage: 5, marginUsd: 167.942818218109,
    riskUsd: 25.157426210809945, entryFeeUsd: 0.16794281821810902, openedAt: 1798195756357, fundingPaidUsd: 0.178845,
    lastFundingSlotMs: 1798200000000, closedQty: 679.930438, thesis,
});
const limitOrder = (n: number, price = 1.2) => ({
    id: `ord-my2t4pqp-e37jt${n}`, symbol: `CHEAP${n}USDT`, side: 'long', limitPrice: price, qty: 1359.8608762599918,
    stopLoss: price * 0.95, takeProfits: [price * 1.1], leverage: 5, riskUsd: 25.157426210809945, createdAt: 1798195756357, thesis,
});
const accountView = (positions: number, orders: object[] = []): PaperAccountView => paperAccountView({
    config: { enabled: true, ...DEFAULT_PAPER_RISK_LIMITS },
    cashBalanceUsd: 10_021.55, positions: Array.from({ length: positions }, (_, i) => position(i)), pendingOrders: orders,
    closedTrades: [], dayKey: '2026-12-25', dayStartEquityUsd: 10_000, killSwitchActive: false,
} as unknown as PaperAccount, {}, Date.parse('2026-12-25T14:00:00Z'));
const account = (positions: number): string => paperAccountContent(accountView(positions));

describe('a shortened tool result', () => {
    it('gives the paper account whole, reasons included, with two trades open', () => {
        const view = parse(budgetToolContent('paper_account', account(2)));
        assert.equal(view._omitted, undefined);
        assert.deepEqual(view.reasons, { [position(0).id]: thesis, [position(1).id]: thesis });
        assert.deepEqual(view.pendingOrders, []);
    });

    it('shows every trade at the account’s limit, and says so when a reason is held back', () => {
        const limit = DEFAULT_PAPER_RISK_LIMITS.maxConcurrentPositions;
        const out = budgetToolContent('paper_account', account(limit));
        const view = parse(out);
        const shown = view.openPositions as { stopLoss: number; takeProfits: number[] }[];
        assert.equal(shown.length, limit);
        for (const p of shown) assert.deepEqual([p.stopLoss, p.takeProfits], [1.198, [1.275, 1.305]]);
        assert.match(String(view._omitted?.reasons), /^withheld \(\d+ chars\)$/);
        assert.match(out, /call read_tool_output with this id/);
    });

    it('keeps balance, switches and empty lists when the account overflows', () => {
        const view = parse(budgetToolContent('paper_account', account(20)));
        assert.deepEqual(view.pendingOrders, [], 'no orders must still read as no orders');
        assert.equal(view.enabled, true);
        assert.equal(view.killSwitchActive, false);
        assert.equal(view.cashBalance, 10_021.55);
        const shown = (view.openPositions as unknown[]).length;
        assert.ok(shown > 0 && shown < 20);
        assert.equal(view._omitted?.openPositions, `withheld ${20 - shown} of 20 items`);
    });

    it('never records a size as a bare number', () => {
        const wide = { ok: true, interval: '15m', notes: 'n'.repeat(400), few: [{ a: 'x'.repeat(60) }], rows: Array.from({ length: 300 }, (_, i) => ({ i, v: 'y'.repeat(40) })) };
        const view = parse(budgetToolContent('order_flow', JSON.stringify(wide)));
        assert.equal(view.interval, '15m');
        assert.equal(view._omitted?.notes, 'withheld (402 chars)');
        assert.equal(view._omitted?.few, 'withheld all 1 items');
        for (const value of Object.values(view._omitted ?? {})) assert.equal(typeof value, 'string');
    });

    it('counts order-book levels against the whole book', () => {
        const level = (i: number) => ({ price: 49_000 + i, qty: 1.5, usdValue: 73_000 + i });
        const side = Array.from({ length: 100 }, (_, i) => level(i));
        const view = parse(budgetToolContent('get_order_book', JSON.stringify({ symbol: 'BTCUSDT', bids: side, asks: side, buyWalls: side.slice(0, 9), sellWalls: [] })));
        assert.equal((view.bids as unknown[]).length, 8);
        assert.equal(view._omitted?.bids, 'withheld 92 of 100 items');
        assert.equal(view._omitted?.buyWalls, 'withheld 4 of 9 items');
        assert.equal(view._omitted?.sellWalls, undefined);
    });

    it('counts a second cut against the full list, not the first cut', () => {
        const recentEvents = Array.from({ length: 50 }, (_, i) => ({ usdValue: i, note: 'e'.repeat(1500) }));
        const view = parse(budgetToolContent('get_liquidations', JSON.stringify({ recentEvents })));
        const shown = (view.recentEvents as unknown[]).length;
        assert.equal(view._omitted?.recentEvents, `withheld ${50 - shown} of 50 items`);
    });

    it('gives up small fields before a payload that has no list to shorten', () => {
        const values = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 'v'.repeat(55)]));
        const small = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`s${i}`, 'a'.repeat(20)]));
        const view = parse(budgetToolContent('order_flow', JSON.stringify({ ...small, values })));
        assert.deepEqual(view.values, values);
    });

    it('keeps the fill line and the trade just opened in an order receipt', () => {
        const events: PaperEvent[] = [{ type: 'entry_fill', symbol: 'COIN2USDT', positionId: position(2).id, price: 1.235, at: 1798195756357, line: 'Paper LONG COIN2USDT 679.93 @ 1.235 · taker fee $0.17 · SL 1.198 · TP 1.275 / 1.305' }];
        const out = budgetToolContent('paper_order', paperOrderContent({
            ok: true, action: 'open_market', kind: 'paper_fill', positionId: position(2).id, events, view: accountView(3),
        }), 0, true, '', ['events']);
        const receipt = parse(out);
        assert.ok(out.length <= 1600);
        assert.deepEqual(receipt.events, events);
        assert.equal((receipt.openPositions as { id: string }[])[0]!.id, position(2).id);
        assert.deepEqual(receipt.pendingOrders, []);
    });

    it('never hides the open trades to keep long reasons or waiting orders', () => {
        const long = accountView(3);
        for (const p of long.openPositions) p.thesis = 'r'.repeat(800);
        const withOrders = accountView(3, [0, 1, 2].map(n => limitOrder(n)));
        for (const view of [long, withOrders]) {
            const out = parse(budgetToolContent('paper_account', paperAccountContent(view)));
            assert.equal((out.openPositions as unknown[]).length, 3);
            assert.match(String(out._omitted?.reasons), /^withheld/);
        }
    });

    it('keeps the close when two weeks of funding settle with it', () => {
        const id = position(0).id;
        const funding: PaperEvent[] = Array.from({ length: 42 }, (_, i) => ({ type: 'funding', symbol: 'COIN0USDT', positionId: id, amountUsd: 0.1, at: i, line: `Paper funding COIN0USDT · 0.0100% @ 1.24 · -$0.10` }));
        const close: PaperEvent = { type: 'manual_close', symbol: 'COIN0USDT', positionId: id, price: 1.25, at: 43, line: 'Paper CLOSE COIN0USDT · 679.93 @ 1.25 · net +$6.00' };
        const out = budgetToolContent('paper_order', paperOrderContent({
            ok: true, action: 'close', kind: 'paper_close', positionId: id, events: [...funding, close], view: accountView(2),
        }), 0, true, '', ['events']);
        const receipt = parse(out);
        assert.ok(out.length <= 1600, String(out.length));
        assert.equal(receipt.ok, true);
        const events = receipt.events as PaperEvent[];
        assert.deepEqual(events[0], close);
        assert.equal(events[1]!.line, 'Paper funding COIN0USDT · 42 slots · paid $4.20 in total');
        assert.equal(events.length, 2);
    });

    it('keeps the limit order just placed, at its exact price', () => {
        const orders = [limitOrder(0), limitOrder(1, 0.00001111)];
        const out = budgetToolContent('paper_order', paperOrderContent({
            ok: true, action: 'open_limit', kind: 'paper_pending', orderId: orders[1]!.id, events: [], view: accountView(2, orders),
        }), 0, true, '', ['events']);
        const first = (parse(out).pendingOrders as { id: string; limitPrice: number }[])[0]!;
        assert.deepEqual([first.id, first.limitPrice], [orders[1]!.id, 0.00001111]);
    });

    it('stays parseable and inside the budget', () => {
        for (const [name, body, cap] of [['paper_account', account(20), 2200], ['order_flow', JSON.stringify({ a: 1, blob: 'z'.repeat(9000) }), 3000]] as const) {
            const out = budgetToolContent(name, body);
            assert.ok(out.length <= cap, `${name} ${out.length}`);
            assert.doesNotThrow(() => parse(out));
        }
    });
});
