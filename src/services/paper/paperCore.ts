/**
 * The paper account: its limits, what it holds, what an order and a receipt look like, and the numbers read
 * from it. Paper trades are simulated on this PC from public prices; nothing here can reach an exchange.
 *
 * Pure and synchronous: no network, no store. Filling and sizing are in `paperSizing.ts`, what a price update
 * does in `paperTick.ts`, and orders in `paperOrders.ts`.
 */

import type { PaperEntryContext, PaperTradeRecord } from '../../types/trade';
import type { PaperTradeNotes } from './paperNotes';
import { finitePositive, round2 } from './paperNumbers';

// ── limits ──────────────────────────────────────────────────────────────────

/** Fees in basis points of the full position value (quantity × price). */
export const PAPER_MAKER_FEE_BPS = 2;
export const PAPER_TAKER_FEE_BPS = 5;
/** Share of the position value that must stay as margin; it sets the liquidation price. */
export const PAPER_MAINTENANCE_MARGIN_RATE = 0.005;
/** How much worse than its trigger a stop fills. */
export const PAPER_STOP_SLIPPAGE_BPS = 5;

export interface PaperRiskLimits {
    startingBalanceUsd: number;
    makerFeeBps: number;
    takerFeeBps: number;
    maxRiskPerTradePct: number;
    maxLeverage: number;
    maxConcurrentPositions: number;
    dailyDrawdownKillSwitchPct: number;
}

export const DEFAULT_PAPER_RISK_LIMITS: Readonly<PaperRiskLimits> = Object.freeze({
    startingBalanceUsd: 10_000,
    makerFeeBps: PAPER_MAKER_FEE_BPS,
    takerFeeBps: PAPER_TAKER_FEE_BPS,
    maxRiskPerTradePct: 1.0,
    maxLeverage: 10,
    maxConcurrentPositions: 3,
    dailyDrawdownKillSwitchPct: 3.0,
});

export interface PaperAccountConfig extends PaperRiskLimits {
    /** Paper trading on or off. On unless the trader turns it off in Settings. */
    enabled: boolean;
    /** Off unless the trader turns it on: agents do not watch paper orders by themselves. */
    allowAutonomousWatch: boolean;
}

export const DEFAULT_PAPER_ACCOUNT_CONFIG: Readonly<PaperAccountConfig> = Object.freeze({
    ...DEFAULT_PAPER_RISK_LIMITS,
    enabled: true,
    allowAutonomousWatch: false,
});

export const PAPER_LIMIT_BOUNDS: Readonly<Record<keyof PaperRiskLimits, readonly [min: number, max: number]>> = {
    startingBalanceUsd: [100, 10_000_000], makerFeeBps: [0, 100], takerFeeBps: [0, 100], maxRiskPerTradePct: [0.05, 5],
    maxLeverage: [1, 125], maxConcurrentPositions: [1, 20], dailyDrawdownKillSwitchPct: [0.1, 50],
};

/** Every field is brought back into range, because the saved copy may be damaged or old. */
export const normalizePaperConfig = (input?: Partial<PaperAccountConfig> | null): PaperAccountConfig => {
    const num = (key: keyof PaperRiskLimits): number => {
        const v = input?.[key] ?? NaN;
        return Number.isFinite(v) ? Math.min(PAPER_LIMIT_BOUNDS[key][1], Math.max(PAPER_LIMIT_BOUNDS[key][0], v)) : DEFAULT_PAPER_ACCOUNT_CONFIG[key];
    };
    return {
        enabled: input?.enabled !== false,
        allowAutonomousWatch: input?.allowAutonomousWatch === true,
        startingBalanceUsd: num('startingBalanceUsd'),
        makerFeeBps: num('makerFeeBps'),
        takerFeeBps: num('takerFeeBps'),
        maxRiskPerTradePct: num('maxRiskPerTradePct'),
        maxLeverage: Math.floor(num('maxLeverage')),
        maxConcurrentPositions: Math.floor(num('maxConcurrentPositions')),
        dailyDrawdownKillSwitchPct: num('dailyDrawdownKillSwitchPct'),
    };
};

// ── what the account holds ─────────────────────────────────────────────────

export type PaperSide = 'long' | 'short';
export type PaperExitReason = PaperTradeRecord['exitReason'];
export type PaperOrderAction = 'open_market' | 'open_limit' | 'modify_sl_tp' | 'close' | 'cancel' | 'annotate';

export const PAPER_ORDER_ACTIONS: readonly PaperOrderAction[] = Object.freeze([
    'open_market', 'open_limit', 'modify_sl_tp', 'close', 'cancel', 'annotate',
]);

export interface PaperPosition {
    id: string;
    symbol: string;
    side: PaperSide;
    qty: number;
    entryPrice: number;
    /** Set when the position opens, from its leverage then. It does not move afterwards. */
    liquidationPrice: number;
    stopLoss: number;
    takeProfits: number[];
    leverage: number;
    marginUsd: number;
    riskUsd: number;
    entryFeeUsd: number;
    openedAt: number;
    /** Total funding so far. Positive was paid, negative was received. */
    fundingPaidUsd: number;
    lastFundingSlotMs: number;
    closedQty: number;
    highPrice?: number;
    lowPrice?: number;
    entryContext?: PaperEntryContext;
    skillSlug?: string;
    thesis?: string;
    notes?: PaperTradeNotes;
}

export interface PaperPendingOrder {
    id: string;
    symbol: string;
    side: PaperSide;
    limitPrice: number;
    qty: number;
    stopLoss: number;
    takeProfits: number[];
    leverage: number;
    riskUsd: number;
    createdAt: number;
    entryContext?: PaperEntryContext;
    skillSlug?: string;
    thesis?: string;
    notes?: PaperTradeNotes;
}

export interface PaperSettledTrade extends PaperTradeRecord {
    symbol: string;
    leverage: number;
    notes?: PaperTradeNotes;
}

export interface PaperAccount {
    version: 1;
    config: PaperAccountConfig;
    /** Starting balance plus closed profit and loss, less fees and funding. Open positions are not in it. */
    cashBalanceUsd: number;
    positions: PaperPosition[];
    pendingOrders: PaperPendingOrder[];
    /** Newest first. Never trimmed: this is the record the Trade Log and the learning engine read. */
    closedTrades: PaperSettledTrade[];
    /** Finished trades from before a reset, kept for the record only. */
    pastTrades?: PaperSettledTrade[];
    /** The UTC day (YYYY-MM-DD) that the daily loss limit is counted from. */
    dayKey: string;
    dayStartEquityUsd: number;
    killSwitchActive: boolean;
}

export const createPaperAccount = (
    config: Partial<PaperAccountConfig> | null | undefined = null,
    nowMs: number = Date.now(),
): PaperAccount => {
    const cfg = normalizePaperConfig(config);
    return {
        version: 1,
        config: cfg,
        cashBalanceUsd: cfg.startingBalanceUsd,
        positions: [],
        pendingOrders: [],
        closedTrades: [],
        dayKey: utcDayKey(nowMs),
        dayStartEquityUsd: cfg.startingBalanceUsd,
        killSwitchActive: false,
    };
};

export const utcDayKey = (nowMs: number): string => new Date(nowMs).toISOString().slice(0, 10);

/** A copy that a price update or an order can change without touching the saved account. */
export const cloneAccount = (account: PaperAccount): PaperAccount => ({
    ...account,
    config: { ...account.config },
    positions: account.positions.map(p => ({ ...p, takeProfits: [...p.takeProfits] })),
    pendingOrders: account.pendingOrders.map(o => ({ ...o, takeProfits: [...o.takeProfits] })),
    closedTrades: [...account.closedTrades],
});

/** On the first event of a new UTC day, restart the daily loss window and lift the stop on new entries. */
export const dayRollover = (
    account: PaperAccount,
    nowMs: number,
    markPrices: Readonly<Record<string, number>> = {},
): void => {
    const key = utcDayKey(nowMs);
    // Only forward: a replayed candle from yesterday must not restart the day.
    if (key > account.dayKey) {
        account.dayKey = key;
        // From equity, not cash: a day can start with open profit that is already at risk.
        account.dayStartEquityUsd = paperEquity(account, markPrices);
        account.killSwitchActive = false;
    }
};

// ── numbers read from it ───────────────────────────────────────────────────

export const paperUnrealizedPnl = (position: PaperPosition, markPrice: number): number => {
    if (!Number.isFinite(markPrice) || markPrice <= 0) return 0;
    const move = position.side === 'long'
        ? markPrice - position.entryPrice
        : position.entryPrice - markPrice;
    return move * position.qty;
};

export const paperMarginUsed = (account: PaperAccount): number =>
    account.positions.reduce((sum, p) => sum + p.marginUsd, 0);

export const paperEquity = (account: PaperAccount, markPrices: Readonly<Record<string, number>> = {}): number => {
    const unrealized = account.positions.reduce((sum, p) => {
        const mark = markPrices[p.symbol];
        // No usable price means unknown, so value the position at its entry, not at zero.
        return sum + paperUnrealizedPnl(p, finitePositive(mark) ? mark : p.entryPrice);
    }, 0);
    return account.cashBalanceUsd + unrealized;
};

export const paperFreeMargin = (account: PaperAccount): number =>
    account.cashBalanceUsd - paperMarginUsed(account);

/** The price at which the margin of this one position is used up. */
export const isolatedLiquidationPrice = (
    entryPrice: number,
    side: PaperSide,
    leverage: number,
): number => {
    const safeLeverage = Math.max(1, Math.min(125, Math.floor(leverage)));
    const raw = side === 'long'
        ? entryPrice * (1 - 1 / safeLeverage + PAPER_MAINTENANCE_MARGIN_RATE)
        : entryPrice * (1 + 1 / safeLeverage - PAPER_MAINTENANCE_MARGIN_RATE);
    return Math.max(0, Math.round(raw * 1e8) / 1e8);
};

export interface PaperAccountView {
    enabled: boolean;
    equity: number;
    cashBalance: number;
    freeMargin: number;
    unrealizedPnl: number;
    realizedPnlToday: number;
    dailyDrawdownPct: number;
    killSwitchActive: boolean;
    openPositions: PaperPosition[];
    pendingOrders: PaperPendingOrder[];
    riskLimits: PaperRiskLimits;
}

export const paperAccountView = (
    account: PaperAccount,
    markPrices: Readonly<Record<string, number>> = {},
    nowMs: number = Date.now(),
): PaperAccountView => {
    const equity = paperEquity(account, markPrices);
    const unrealizedPnl = equity - account.cashBalanceUsd;
    const dayKey = utcDayKey(nowMs);
    // Another day means no price update has come in yet today, so today's loss is zero. Measuring it against
    // yesterday's equity would be wrong.
    const sameDay = dayKey === account.dayKey;
    const dayStart = sameDay ? account.dayStartEquityUsd : equity;
    const drawdownPct = sameDay && dayStart > 0 ? Math.max(0, ((dayStart - equity) / dayStart) * 100) : 0;
    const startOfDayMs = Date.parse(`${dayKey}T00:00:00.000Z`);
    const realizedPnlToday = account.closedTrades
        .filter(t => t.closedAt >= startOfDayMs)
        .reduce((sum, t) => sum + t.netPnlUsd, 0);
    return {
        enabled: account.config.enabled,
        equity: round2(equity),
        cashBalance: round2(account.cashBalanceUsd),
        freeMargin: round2(paperFreeMargin(account)),
        unrealizedPnl: round2(unrealizedPnl),
        realizedPnlToday: round2(realizedPnlToday),
        dailyDrawdownPct: round2(drawdownPct),
        killSwitchActive: sameDay ? account.killSwitchActive : false,
        openPositions: account.positions.map(p => ({ ...p, notes: p.notes?.strategy ? { strategy: p.notes.strategy } : undefined })),
        pendingOrders: account.pendingOrders.map(o => ({ ...o, notes: o.notes?.strategy ? { strategy: o.notes.strategy } : undefined })),
        riskLimits: { ...account.config },
    };
};

// ── orders and receipts ────────────────────────────────────────────────────

export type PaperReceiptKind =
    | 'paper_fill' | 'paper_pending' | 'paper_modify' | 'paper_close'
    | 'paper_cancel' | 'paper_event' | 'paper_account';

export interface PaperOrderInput {
    action: PaperOrderAction;
    symbol?: string;
    side?: PaperSide;
    risk_pct?: number;
    notional_usd?: number;
    leverage?: number;
    entry_price?: number;
    stop_loss?: number;
    take_profits?: number[];
    position_id?: string;
    order_id?: string;
    skill_slug?: string;
    thesis?: string;
    close_pct?: number;
    clear_early_exit?: 'profit_fade' | 'candle_invalidation';
    notes?: PaperTradeNotes;
}

export interface PaperEvent {
    type: 'entry_fill' | 'pending_fill' | 'sl' | 'tp' | 'liquidation' | 'manual_close' | 'funding' | 'modify' | 'cancel' | 'kill_switch';
    symbol: string;
    positionId?: string;
    orderId?: string;
    price?: number;
    amountUsd?: number;
    at: number;
    /** Shown to the trader exactly as written here. */
    line: string;
}

export interface PaperReceipt {
    ok: boolean;
    action?: PaperOrderAction;
    kind?: PaperReceiptKind;
    error?: string;
    reason?: string;
    message?: string;
    events?: PaperEvent[];
    settlements?: PaperSettledTrade[];
    view?: PaperAccountView;
    account?: PaperAccount;
    positionId?: string;
    orderId?: string;
    /** No order book could fill the order, so the price is an estimate on the cautious side. */
    fillFallback?: boolean;
}

export const refuse = (error: string, reason: string): PaperReceipt => ({ ok: false, error, reason });
