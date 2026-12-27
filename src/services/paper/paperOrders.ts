/**
 * Carries out one paper order: open, move the stop or targets, close, cancel, or add a note. Pure: it gets the
 * account and a price, and returns a receipt with the next account. A refused order carries no account, so
 * there is nothing to save.
 */
import {
    cloneAccount, dayRollover, isolatedLiquidationPrice, paperAccountView, paperEquity, paperFreeMargin,
    PAPER_ORDER_ACTIONS, refuse,
    type PaperAccount, type PaperEvent, type PaperOrderInput, type PaperPendingOrder, type PaperPosition,
    type PaperReceipt, type PaperSide,
} from './paperCore';
import {
    applyPartialManualClose, clearTriggeredEarlyExitRule, normalizeClosePct, validateModifiedStop,
} from './paperEarlyExit';
import { accruePaperFunding, type PaperFundingFrame } from './paperFundingCharge';
import { annotatePaperTrade, mergeActionNotes, openingNotes, withChange } from './paperNotes';
import { finitePositive, round6, roundPrice } from './paperNumbers';
import { applyExit, settlePosition } from './paperSettlement';
import {
    resolveMarketFill, resolvePaperSizing, validateTakeProfits, type PaperQuote, type SizingResult,
} from './paperSizing';

export interface PlaceOrderEnv {
    account: PaperAccount;
    input: PaperOrderInput;
    quote: PaperQuote;
    nowMs: number;
    isKnownSymbol?: (symbol: string) => boolean;
    nextId?: (prefix: string) => string;
    fundingRate?: number | null;
    fundingFrames?: ReadonlyArray<PaperFundingFrame>;
    markPrices?: Readonly<Record<string, number>>;
}

/** An order being carried out. `account` is the copy that a successful receipt returns. */
interface OrderRun extends PlaceOrderEnv {
    /** The order's own coin, checked and in capitals. */
    symbol: string;
}

const makeId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** The receipt of an order that went through. */
const done = (run: OrderRun, kind: PaperReceipt['kind'], events: PaperEvent[], extra: Partial<PaperReceipt>): PaperReceipt => ({
    ok: true,
    action: run.input.action,
    kind,
    events,
    account: run.account,
    view: paperAccountView(run.account, {}, run.nowMs),
    ...extra,
});

const annotate = ({ account, input }: PlaceOrderEnv): PaperReceipt => {
    const res = annotatePaperTrade(cloneAccount(account), input);
    if (!res.found) return refuse('trade_not_found', 'no paper trade has that position_id or order_id');
    if (!res.changed) return refuse('no_changes', 'nothing changed — those fields are already recorded (only the lesson can be updated)');
    return { ok: true, action: input.action, account: res.account, message: 'Saved to the trade record.' };
};

const cancelOrder = (run: OrderRun): PaperReceipt => {
    const { account, input, nowMs } = run;
    if (typeof input.order_id !== 'string' || !input.order_id) {
        return refuse('missing_order_id', 'cancel requires an order_id');
    }
    const order = account.pendingOrders.find(o => o.id === input.order_id);
    if (!order) return refuse('order_not_found', `no pending order ${input.order_id}`);
    account.pendingOrders = account.pendingOrders.filter(o => o.id !== order.id);
    return done(run, 'paper_cancel', [{
        type: 'cancel', symbol: order.symbol, orderId: order.id, at: nowMs,
        line: `Paper LIMIT ${order.symbol} · canceled`,
    }], { orderId: order.id });
};

const noSuchPosition = ({ action, position_id: id }: PaperOrderInput): PaperReceipt => (id && typeof id === 'string'
    ? refuse('position_not_found', `no open paper position ${id}`)
    : refuse('missing_position_id', `${action} requires a position_id`));

const moveStopOrTargets = (run: OrderRun): PaperReceipt => {
    const { account, input, quote, nowMs, symbol } = run;
    const position = account.positions.find(p => p.id === input.position_id);
    if (!position) return noSuchPosition(input);
    if (input.stop_loss !== undefined) {
        const mark = run.markPrices?.[position.symbol] ?? (position.symbol === symbol ? quote.last : undefined);
        const stopCheck = validateModifiedStop(position, input.stop_loss, mark);
        if (!stopCheck.ok) return refuse(finitePositive(input.stop_loss) ? 'inverted_stop' : 'invalid_stop', stopCheck.reason);
    }
    if (!validateTakeProfits(position.entryPrice, position.side, input.take_profits)) {
        return refuse('inverted_target', 'take_profits must sit beyond entry on the right side');
    }
    const updated = mergeActionNotes({
        ...position,
        stopLoss: input.stop_loss ?? position.stopLoss,
        takeProfits: input.take_profits ?? position.takeProfits,
    }, input, false, nowMs);
    account.positions = account.positions.map(p => p.id === position.id ? { ...updated, ...withChange(updated, nowMs) } : p);
    return done(run, 'paper_modify', [{
        type: 'modify', symbol: position.symbol, positionId: position.id, at: nowMs,
        line: `Paper ${position.side.toUpperCase()} ${position.symbol} · SL ${roundPrice(updated.stopLoss)} · TP ${updated.takeProfits.map(roundPrice).join('/') || '—'}`,
    }], { positionId: position.id });
};

const closePosition = (run: OrderRun): PaperReceipt => {
    const { account, input, quote, nowMs, symbol } = run;
    const position = account.positions.find(p => p.id === input.position_id);
    if (!position) return noSuchPosition(input);
    // `quote` is for the order's coin, which may not be the position's. Never close at another coin's price.
    const ownMark = run.markPrices?.[position.symbol] ?? undefined;
    const quoted = position.symbol === symbol ? quote.last : undefined;
    const price = finitePositive(ownMark) ? ownMark : quoted;
    if (!finitePositive(price)) {
        return refuse('quote_unavailable', `no live mark for ${position.symbol} — refusing to price a manual close from another symbol's quote`);
    }
    const closePct = normalizeClosePct(input.close_pct);
    if (closePct === null) return refuse('invalid_close_pct', 'close_pct must be between 1 and 100');
    if (closePct < 100 && position.qty * (closePct / 100) <= 1e-9) {
        return refuse('close_slice_too_small', 'partial close size is too small to settle — close 100% instead');
    }
    const events: PaperEvent[] = [];
    accruePaperFunding(account, nowMs, run.fundingRate, run.fundingFrames, price, events, position.symbol);
    const noted = mergeActionNotes(position, input, true, nowMs);
    const notesAfter = input.clear_early_exit ? clearTriggeredEarlyExitRule(noted.notes, input.clear_early_exit) : noted.notes;
    account.positions = account.positions.map(p => p.id === noted.id ? noted : p);
    const feeBps = account.config.takerFeeBps;
    const partial = closePct < 100
        ? applyPartialManualClose(account, noted, closePct, price, feeBps, nowMs, events, [], settlePosition, 'Paper CLOSE', notesAfter)
        : null;
    if (!partial) applyExit(account, noted, price, feeBps, 'manual_close', nowMs, events, [], 'Paper CLOSE');
    // Both ways of closing put the new exit first in the ledger.
    return done(run, 'paper_close', events, { settlements: [account.closedTrades[0]], positionId: position.id });
};

/** What both kinds of opening order need once the size is settled. */
interface OpeningOrder {
    side: PaperSide;
    stopLoss: number;
    takeProfits: number[];
}

const placeLimit = (run: OrderRun, { side, stopLoss, takeProfits }: OpeningOrder, size: SizingResult): PaperReceipt => {
    const { account, input, nowMs, symbol } = run;
    const limitPrice = input.entry_price as number;
    const { qty, leverage, riskUsd } = size;
    const order: PaperPendingOrder = {
        id: (run.nextId ?? makeId)('ord'),
        symbol, side, limitPrice, qty, stopLoss, takeProfits, leverage, riskUsd,
        createdAt: nowMs,
        ...openingNotes(input, { entry: limitPrice, stopLoss, takeProfits, qty, riskUsd }, nowMs),
    };
    account.pendingOrders.push(order);
    return done(run, 'paper_pending', [{
        type: 'pending_fill', symbol, orderId: order.id, at: nowMs,
        line: `Paper LIMIT ${symbol} · ${round6(qty)} @ ${roundPrice(limitPrice)} · resting`,
    }], { orderId: order.id });
};

const openAtMarket = (
    run: OrderRun,
    { side, stopLoss, takeProfits }: OpeningOrder,
    planned: SizingResult,
    sizeAt: (entryPrice: number) => ReturnType<typeof resolvePaperSizing>,
): PaperReceipt => {
    const { account, input, nowMs, symbol } = run;
    const fill = resolveMarketFill(side, planned.notionalUsd, run.quote);
    if (!fill) return refuse('quote_unavailable', 'no live bid/ask/mark quote — refusing to price a market fill');
    // Size and check again at the real fill price, so the risk limit holds for what was bought, not for the plan.
    const sized = sizeAt(fill.price);
    if (!sized.ok) return refuse(sized.error, sized.reason);
    if (!validateTakeProfits(fill.price, side, input.take_profits)) {
        return refuse('inverted_target', 'take_profits must sit beyond the ACTUAL fill price on the right side');
    }
    const { qty, notionalUsd, riskUsd, leverage, marginUsd } = sized.value;
    const position: PaperPosition = {
        id: (run.nextId ?? makeId)('pos'),
        symbol, side, qty,
        entryPrice: fill.price,
        liquidationPrice: isolatedLiquidationPrice(fill.price, side, leverage),
        stopLoss, takeProfits, leverage, marginUsd, riskUsd,
        entryFeeUsd: notionalUsd * (account.config.takerFeeBps / 10_000),
        openedAt: nowMs,
        fundingPaidUsd: 0,
        lastFundingSlotMs: nowMs,
        closedQty: 0,
        highPrice: fill.price,
        lowPrice: fill.price,
        ...openingNotes(input, { entry: fill.price, stopLoss, takeProfits, qty, riskUsd }, nowMs),
    };
    account.cashBalanceUsd -= position.entryFeeUsd;
    account.positions.push(position);
    return done(run, 'paper_fill', [{
        type: 'entry_fill', symbol, positionId: position.id, price: fill.price, at: nowMs,
        line: `Paper ${side.toUpperCase()} ${symbol} · ${round6(qty)} @ ${roundPrice(fill.price)} · SL ${roundPrice(stopLoss)} ›`,
    }], {
        positionId: position.id,
        fillFallback: fill.fallback,
        message: fill.fallback ? fill.note : undefined,
    });
};

const openPosition = (run: OrderRun): PaperReceipt => {
    const { account, input, quote, symbol } = run;
    const { side } = input;
    if (side !== 'long' && side !== 'short') return refuse('invalid_side', 'side must be "long" or "short"');
    if (account.positions.length >= account.config.maxConcurrentPositions) {
        return refuse('max_positions', `${account.config.maxConcurrentPositions} concurrent positions already open`);
    }
    if (account.killSwitchActive) {
        return refuse('kill_switch_active',
            'daily drawdown kill-switch active — new entries halt until 00:00 UTC; closing/reducing is allowed');
    }
    // The risk budget follows live equity, so profit and loss on open positions count.
    const quoteMark = finitePositive(quote.last) ? quote.last : quote.bestAsk;
    const equityUsd = paperEquity(account, {
        ...(finitePositive(quoteMark) ? { [symbol]: quoteMark } : {}),
        ...(run.markPrices ?? {}),
    });
    const sizeAt = (entryPrice: number): ReturnType<typeof resolvePaperSizing> => resolvePaperSizing({
        entryPrice,
        stopLoss: input.stop_loss ?? 0,
        side,
        equityUsd,
        freeMarginUsd: paperFreeMargin(account),
        riskPct: input.risk_pct,
        notionalUsd: input.notional_usd,
        leverage: input.leverage,
        limits: account.config,
    });
    // Also refuses a missing entry or stop, so both are real prices from here on.
    const planned = sizeAt(input.entry_price ?? 0);
    if (!planned.ok) return refuse(planned.error, planned.reason);
    if (!validateTakeProfits(input.entry_price as number, side, input.take_profits)) {
        return refuse('inverted_target', 'take_profits must sit beyond entry on the right side');
    }
    const order: OpeningOrder = { side, stopLoss: input.stop_loss as number, takeProfits: input.take_profits ?? [] };
    return input.action === 'open_limit'
        ? placeLimit(run, order, planned.value)
        : openAtMarket(run, order, planned.value, sizeAt);
};

export const placePaperOrder = (env: PlaceOrderEnv): PaperReceipt => {
    const { input, quote, nowMs } = env;
    if (input.action === 'annotate') return annotate(env);
    if (!env.account.config.enabled) {
        return refuse('paper_mode_disabled', 'Paper Mode is off in Settings — no order was placed');
    }
    if (!PAPER_ORDER_ACTIONS.includes(input.action)) {
        return refuse('unknown_action', `unsupported paper_order action "${String(input.action)}"`);
    }
    const symbol = typeof input.symbol === 'string' ? input.symbol.trim().toUpperCase() : '';
    if (!symbol || !/^[A-Z0-9]{3,20}USDT$/.test(symbol)) {
        return refuse('unknown_symbol', `symbol "${String(input.symbol ?? '')}" is not a USDT perpetual symbol`);
    }
    if (env.isKnownSymbol && !env.isKnownSymbol(symbol)) {
        return refuse('unknown_symbol', `symbol "${symbol}" is not a TRADING USDT perpetual in the live universe`);
    }
    const run: OrderRun = { ...env, account: cloneAccount(env.account), symbol };
    dayRollover(run.account, nowMs, { [symbol]: [quote.last, quote.bestAsk, quote.bestBid].find(finitePositive) ?? 0 });
    switch (input.action) {
        case 'cancel': return cancelOrder(run);
        case 'modify_sl_tp': return moveStopOrTargets(run);
        case 'close': return closePosition(run);
        default: return openPosition(run);
    }
};
