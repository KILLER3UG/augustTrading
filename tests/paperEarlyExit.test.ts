import test from 'node:test';
import assert from 'node:assert/strict';
import { createPaperAccount, type PaperAccount, type PaperOrderInput } from '../src/services/paper/paperCore';
import { placePaperOrder } from '../src/services/paper/paperOrders';
import { evaluatePaperTick } from '../src/services/paper/paperTick';
import {
    evaluateCandleInvalidationTrigger, evaluateOpenPositionHealth, evaluateProfitFadeTrigger,
} from '../src/services/paper/paperEarlyExit';
import { __resetEarlyExitMonitorCache, sweepCandleInvalidations } from '../src/services/paper/paperEarlyExitMonitor';
import { buildTradeRecords } from '../src/services/journal/tradeRecords';
import { coerceToolArguments } from '../src/services/analysis/toolArgCoercionCore';
import { installDocumentShim, installStorageShim, installWindowShim } from './helpers/testEnvironment';

const T0 = 1_798_200_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;

const openLong = (extra: Partial<PaperOrderInput> = {}): PaperAccount => {
    const res = placePaperOrder({
        account: createPaperAccount(null, T0),
        input: {
            action: 'open_market',
            symbol: 'RIVERUSDT',
            side: 'long',
            entry_price: 1.235,
            stop_loss: 1.198,
            take_profits: [1.305],
            leverage: 5,
            risk_pct: 1,
            thesis: '1h higher low support reclaim',
            notes: { strategy: 'Higher-low reclaim' },
            ...extra,
        },
        quote: { last: 1.235, bestBid: 1.235, bestAsk: 1.235 },
        nowMs: T0,
        nextId: p => `${p}-1`,
    });
    assert.equal(res.ok, true, res.reason);
    return res.account!;
};

test('partial early close (close_pct=50) banks pro-rata PnL, preserves fees/funding invariants, and keeps remainder open', () => {
    const acct = openLong();
    const pos = acct.positions[0];
    const startQty = pos.qty;
    const startMargin = pos.marginUsd;
    const startRisk = pos.riskUsd;

    const half = placePaperOrder({
        account: acct,
        input: {
            action: 'close',
            symbol: 'RIVERUSDT',
            position_id: pos.id,
            close_pct: 50,
            notes: { closedBy: 'trader', closeReason: 'Profit fading before TP' },
        },
        quote: { last: 1.275 },
        nowMs: T0 + 20 * MIN,
    });
    assert.equal(half.ok, true, half.reason);
    const next = half.account!;
    assert.equal(next.positions.length, 1, 'remaining 50% stays open');
    assert.ok(Math.abs(next.positions[0].qty - startQty / 2) < 0.001);
    assert.ok(Math.abs(next.positions[0].marginUsd - startMargin / 2) < 0.01);
    assert.ok(Math.abs(next.positions[0].riskUsd - startRisk / 2) < 0.01);
    assert.equal(next.closedTrades.length, 1);
    assert.ok(next.closedTrades[0].netPnlUsd > 0);
    assert.equal(next.closedTrades[0].notes?.closeReason, 'Profit fading before TP');

    // Now close remaining 100% with plain manual close (no closeReason) and verify:
    // (1) wallet conservation: cash = startingBalanceUsd + sum(netPnl)
    // (2) remainder did NOT inherit the partial slice's closeReason/closedBy
    const rest = placePaperOrder({
        account: next,
        input: { action: 'close', symbol: 'RIVERUSDT', position_id: pos.id, notes: { closedBy: 'trader' } },
        quote: { last: 1.26 },
        nowMs: T0 + 40 * MIN,
    });
    assert.equal(rest.ok, true, rest.reason);
    const final = rest.account!;
    assert.equal(final.positions.length, 0);
    const totalNet = final.closedTrades.reduce((s, t) => s + t.netPnlUsd, 0);
    assert.ok(Math.abs(final.cashBalanceUsd - (final.config.startingBalanceUsd + totalNet)) < 0.05);
    assert.equal(final.closedTrades[0].notes?.closeReason, undefined, 'later close must NOT inherit partial slice closeReason');

    // Tiny-qty dust close never creates a 0-qty zombie position
    const tiny = { ...acct, positions: [{ ...pos, qty: 1e-8 }] };
    const tinyRefused = placePaperOrder({
        account: tiny,
        input: { action: 'close', symbol: 'RIVERUSDT', position_id: pos.id, close_pct: 5 },
        quote: { last: 1.25 },
        nowMs: T0 + 20 * MIN,
    });
    assert.equal(tinyRefused.ok, false);
    assert.equal(tinyRefused.error, 'close_slice_too_small');

    // Invalid close_pct refused
    const bad = placePaperOrder({
        account: acct,
        input: { action: 'close', symbol: 'RIVERUSDT', position_id: pos.id, close_pct: 150 },
        quote: { last: 1.25 },
        nowMs: T0 + 20 * MIN,
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid_close_pct');
});

test('modify_sl_tp allows moving stop to break-even or trailing profit when live mark is in profit, but refuses stops past mark', () => {
    const acct = openLong();
    const pos = acct.positions[0];

    // While price is NOT in profit (at entry), moving SL to entry is refused
    const refusedAtEntry = placePaperOrder({
        account: acct,
        input: { action: 'modify_sl_tp', symbol: 'RIVERUSDT', position_id: pos.id, stop_loss: pos.entryPrice },
        quote: { last: pos.entryPrice },
        nowMs: T0 + MIN,
    });
    assert.equal(refusedAtEntry.ok, false);
    assert.equal(refusedAtEntry.error, 'inverted_stop');

    // Once price moves into profit (1.28), moving SL to break-even (entry) succeeds
    const toBe = placePaperOrder({
        account: acct,
        input: { action: 'modify_sl_tp', symbol: 'RIVERUSDT', position_id: pos.id, stop_loss: pos.entryPrice },
        quote: { last: 1.28 },
        nowMs: T0 + 5 * MIN,
    });
    assert.equal(toBe.ok, true, toBe.reason);
    assert.equal(toBe.account!.positions[0].stopLoss, pos.entryPrice);

    // Trailing SL in profit (1.26 < mark 1.28) succeeds, while SL >= mark (1.285) refuses
    const trail = placePaperOrder({
        account: toBe.account!,
        input: { action: 'modify_sl_tp', symbol: 'RIVERUSDT', position_id: pos.id, stop_loss: 1.26 },
        quote: { last: 1.28 },
        nowMs: T0 + 6 * MIN,
    });
    assert.equal(trail.ok, true, trail.reason);
    const pastMark = placePaperOrder({
        account: trail.account!,
        input: { action: 'modify_sl_tp', symbol: 'RIVERUSDT', position_id: pos.id, stop_loss: 1.285 },
        quote: { last: 1.28 },
        nowMs: T0 + 7 * MIN,
    });
    assert.equal(pastMark.ok, false);
    assert.equal(pastMark.error, 'inverted_stop');
});

test('profit-fade rule auto-closes early during tick sweep once peak >= activateAtR and gain pulls back by givebackPct%', () => {
    const acct = openLong({
        notes: {
            strategy: 'Higher-low reclaim',
            earlyExit: { profitFade: { activateAtR: 1.0, givebackPct: 50, closePct: 100 } },
        },
    });
    const entry = acct.positions[0].entryPrice;
    const stopDist = entry - 1.198;

    // Price rallies +1.2R -> peak recorded, no pullback yet -> stays open
    const rallyPx = entry + stopDist * 1.2;
    const afterRally = evaluatePaperTick(acct, {
        symbol: 'RIVERUSDT', timestamp: T0 + 10 * MIN, price: rallyPx, markPrice: rallyPx, low: entry, high: rallyPx,
    }).account;
    assert.equal(afterRally.positions.length, 1);
    assert.equal(evaluateProfitFadeTrigger(afterRally.positions[0], rallyPx), null);

    // Price fades back to +0.55R (> 50% giveback of +1.2R peak) -> auto-closes early before SL!
    const fadePx = entry + stopDist * 0.55;
    const afterFade = evaluatePaperTick(afterRally, {
        symbol: 'RIVERUSDT', timestamp: T0 + 25 * MIN, price: fadePx, markPrice: fadePx, low: fadePx, high: rallyPx,
    });
    assert.equal(afterFade.account.positions.length, 0, 'profit-fade rule closed position early');
    assert.equal(afterFade.settlements.length, 1);
    assert.ok(afterFade.settlements[0].netPnlUsd > 0, 'banked positive profit before full fade');
    assert.equal(afterFade.settlements[0].notes?.closedBy, 'early_exit_rule');
    const [rec] = buildTradeRecords(afterFade.account, []);
    assert.match(rec.exits[0].reason, /^Early exit \(Profit fade rule:/);
});

test('completed-candle invalidation rule (e.g. 1h close below 1.2271) ignores forming/pre-entry bars and fires on closed breach', async () => {
    __resetEarlyExitMonitorCache();
    const acct = openLong({
        notes: {
            strategy: 'Higher-low reclaim',
            earlyExit: { candleInvalidation: { interval: '1h', direction: 'below', price: 1.2271, closePct: 100 } },
        },
    });
    const pos = acct.positions[0];

    // Pre-entry bar (closed before T0) and forming bar (closes after now) must NOT fire
    const noHit = evaluateCandleInvalidationTrigger(pos, [
        { time: T0 - 2 * HOUR, close: 1.21 }, // closed at T0 - 1h (before entry)
        { time: T0 + 10 * MIN, close: 1.22 }, // forming (closes at T0 + 70m > T0 + 50m)
    ], T0 + 50 * MIN);
    assert.equal(noHit, null);

    // Completed 1h candle closing AFTER entry at 1.2240 (< 1.2271) fires!
    const hit = evaluateCandleInvalidationTrigger(pos, [
        { time: T0 + 5 * MIN, close: 1.2240 },
    ], T0 + 2 * HOUR);
    assert.ok(hit);
    assert.match(hit.reason, /1h candle closed below 1\.2271/);

    // End-to-end monitor sweep submits the early close once per candle bucket,
    // retries on failed close, and clears candleInvalidation on partial close!
    const submitted: PaperOrderInput[] = [];
    const failedTry = await sweepCandleInvalidations(acct, {
        nowMs: T0 + 2 * HOUR,
        fetchCandles: async () => [{ time: T0 + 5 * MIN, close: 1.2240 }],
        submitClose: async () => ({ ok: false, error: 'quote_unavailable' }),
    });
    assert.equal(failedTry, 0, 'failed close must NOT count or suppress retry');

    const count1 = await sweepCandleInvalidations(acct, {
        nowMs: T0 + 2 * HOUR,
        fetchCandles: async () => [{ time: T0 + 5 * MIN, close: 1.2240 }],
        submitClose: async inp => { submitted.push(inp); return { ok: true }; },
    });
    assert.equal(count1, 1);
    assert.equal(submitted[0].action, 'close');
    assert.equal(submitted[0].clear_early_exit, 'candle_invalidation');
    assert.equal(submitted[0].notes?.closedBy, 'early_exit_rule');

    // Partial candle invalidation clears the rule on the remaining position
    const partialAcct = openLong({
        notes: {
            strategy: 'Higher-low reclaim',
            earlyExit: { candleInvalidation: { interval: '1h', direction: 'below', price: 1.2271, closePct: 50 } },
        },
    });
    const afterPartialCi = placePaperOrder({
        account: partialAcct,
        input: {
            action: 'close', symbol: 'RIVERUSDT', position_id: partialAcct.positions[0].id,
            close_pct: 50, clear_early_exit: 'candle_invalidation',
            notes: { closedBy: 'early_exit_rule', closeReason: '1h candle closed below 1.2271' },
        },
        quote: { last: 1.224 },
        nowMs: T0 + 2 * HOUR,
    }).account!;
    assert.equal(afterPartialCi.positions.length, 1);
    assert.equal(afterPartialCi.positions[0].notes?.earlyExit?.candleInvalidation, undefined, 'partial candle invalidation must clear rule so it never loops');
    assert.equal(afterPartialCi.positions[0].notes?.closedBy, undefined, 'remainder must not inherit early_exit_rule closedBy');

    // Second sweep in the same 1h bucket is throttled (no duplicate close)
    const count2 = await sweepCandleInvalidations(acct, {
        nowMs: T0 + 2 * HOUR + 30_000,
        fetchCandles: async () => [{ time: T0 + 5 * MIN, close: 1.2240 }],
        submitClose: async inp => { submitted.push(inp); return { ok: true }; },
    });
    assert.equal(count2, 0);
});

test('submitPaperOrder permits break-even/trailing modify_sl_tp even when entry_price is passed, and short-side profit-fade works', async () => {
    const { storage } = installStorageShim({ initial: [['last_active_user', 'early-user']], session: true });
    installWindowShim({ localStorage: storage });
    installDocumentShim();
    const { submitPaperOrder, getPaperAccount } = await import('../src/services/paper/PaperBrokerService');

    const opened = await submitPaperOrder({
        action: 'open_market', symbol: 'BTCUSDT', side: 'short', entry_price: 50_000, stop_loss: 51_000, take_profits: [48_000],
        leverage: 5, risk_pct: 1, thesis: 'Resistance rejection',
        notes: { strategy: 'Resistance fade', earlyExit: { profitFade: { activateAtR: 1.0, givebackPct: 50, closePct: 50 } } },
    }, {
        username: 'early-user', nowMs: T0, knownSymbol: async () => true,
        quoteProvider: async () => ({ quote: { last: 50_000, bestBid: 50_000, bestAsk: 50_000 }, mark: 50_000 }),
    });
    assert.equal(opened.ok, true, opened.reason);
    const pos = (await getPaperAccount('early-user', T0)).positions[0];

    // Move short SL to break-even while in profit (mark 48,800) WITH entry_price passed -> must NOT be vetoed by paperPlanGate!
    const moved = await submitPaperOrder({
        action: 'modify_sl_tp', symbol: 'BTCUSDT', position_id: pos.id, entry_price: pos.entryPrice, stop_loss: pos.entryPrice,
    }, {
        username: 'early-user', nowMs: T0 + 5 * MIN, knownSymbol: async () => true,
        quoteProvider: async () => ({ quote: { last: 48_800, bestBid: 48_800, bestAsk: 48_800 }, mark: 48_800 }),
    });
    assert.equal(moved.ok, true, moved.reason);
    assert.equal((await getPaperAccount('early-user', T0 + 5 * MIN)).positions[0].stopLoss, pos.entryPrice);

    // Short-side partial profit-fade: rallies in favor to +1.2R (48,700), then fades back to +0.5R (49,450)
    const acct = await getPaperAccount('early-user', T0 + 5 * MIN);
    const afterRally = evaluatePaperTick(acct, {
        symbol: 'BTCUSDT', timestamp: T0 + 10 * MIN, price: 48_700, markPrice: 48_700, low: 48_700, high: 49_900,
    }).account;
    const afterFade = evaluatePaperTick(afterRally, {
        symbol: 'BTCUSDT', timestamp: T0 + 20 * MIN, price: 49_450, markPrice: 49_450, low: 48_700, high: 49_450,
    });
    assert.equal(afterFade.account.positions.length, 1, '50% partial fade leaves half open');
    assert.equal(afterFade.account.positions[0].notes?.earlyExit?.profitFade, undefined, 'cleared so it never re-fires');
    assert.equal(afterFade.account.positions[0].notes?.closedBy, undefined, 'remainder has clean notes');
});

test('open position health flags profit fade, break-even eligibility, armed rules, and coerces camelCase early-exit args', () => {
    const acct = openLong({
        notes: {
            strategy: 'Higher-low reclaim',
            earlyExit: {
                candleInvalidation: { interval: '1h', direction: 'below', price: 1.2271 },
                profitFade: { activateAtR: 1.0, givebackPct: 50 },
            },
        },
    });
    const entry = acct.positions[0].entryPrice;
    const stopDist = entry - 1.198;
    const peaked = { ...acct.positions[0], highPrice: entry + stopDist * 1.2 };
    const health = evaluateOpenPositionHealth(peaked, entry + stopDist * 0.5);
    assert.equal(health.profitFading, true);
    assert.equal(health.canMoveToBreakEven, true);
    assert.equal(health.armedRules.length, 2);

    const { args } = coerceToolArguments('paper_order', {
        action: 'close', closePct: '50', profitFade: { activate_at_r: 1, giveback_pct: 50 },
        candleInvalidation: { interval: '1h', direction: 'below', price: 1.2271 },
    });
    assert.equal(args.close_pct, 50);
    assert.ok(args.profit_fade);
    assert.ok(args.candle_invalidation);
});
