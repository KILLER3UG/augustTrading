/**
 * The types for real exchange connections. Keep them the same as `crates/august-runtime/src/exchange/mod.rs`.
 *
 * The desktop side never sends a key, secret or passphrase back, only the last 4 characters of the key.
 */

export type ExchangeVenue = 'bitget' | 'binance' | 'okx';
export type ExchangeMode = 'demo' | 'live';
export type RealOrderSide = 'buy' | 'sell';
export type RealOrderType = 'market' | 'limit';

export interface ExchangeConnectionMeta {
    id: string;
    venue: ExchangeVenue;
    mode: ExchangeMode;
    label: string;
    apiKeyLast4: string;
    hasPassphrase: boolean;
    enabled: boolean;
    maxRiskPct: number;
    maxLeverage: number;
    maxNotionalUsd: number;
    updatedAt: number;
}

export interface SaveExchangeConnectionInput {
    id?: string;
    venue: ExchangeVenue;
    mode: ExchangeMode;
    label?: string;
    apiKey?: string;
    apiSecret?: string;
    passphrase?: string;
    enabled?: boolean;
    maxRiskPct?: number;
    maxLeverage?: number;
    maxNotionalUsd?: number;
}

export interface ExchangePosition {
    symbol: string;
    side: 'long' | 'short';
    quantity: number;
    entryPrice: number;
    markPrice: number;
    unrealizedPnlUsd: number;
    leverage: number;
    liquidationPrice: number | null;
}

export interface ExchangeOpenOrder {
    orderId: string;
    symbol: string;
    side: string;
    orderType: string;
    quantity: number;
    price: number;
    status: string;
}

export interface ExchangeClosedFill {
    fillId: string;
    symbol: string;
    side: string;
    quantity: number;
    entryPrice?: number | null;
    exitPrice?: number | null;
    realizedPnlUsd: number;
    feesUsd: number;
    fundingUsd: number;
    leverage?: number | null;
    openedAt?: number | null;
    closedAt: number;
    /** Part of the position is still open, so this is its result so far. */
    stillOpen?: boolean;
    /** The orders that opened the position or added to it. Missing when the exchange does not say. */
    entryOrderIds?: string[];
}

export interface ExchangeAccountSnapshot {
    connectionId: string;
    venue: ExchangeVenue;
    mode: ExchangeMode;
    label: string;
    walletBalanceUsd: number;
    availableBalanceUsd: number;
    unrealizedPnlUsd: number;
    equityUsd: number;
    positions: ExchangePosition[];
    openOrders: ExchangeOpenOrder[];
    /** Closed positions found by "Test & sync". */
    recentClosedFills?: ExchangeClosedFill[];
    /** What a sync removed or could not finish, such as old stop orders on Binance. */
    notes?: string[];
    fetchedAt: number;
}

export interface RealOrderDraft {
    connectionId: string;
    symbol: string;
    side: RealOrderSide;
    orderType: RealOrderType;
    quantity: number;
    price?: number;
    referencePrice?: number;
    leverage?: number;
    stopLoss?: number;
    takeProfit?: number;
    reduceOnly?: boolean;
}

export interface RealOrderPreview {
    confirmationToken: string;
    expiresAtMs: number;
    connectionId: string;
    venue: ExchangeVenue;
    mode: ExchangeMode;
    label: string;
    symbol: string;
    side: RealOrderSide;
    orderType: RealOrderType;
    quantity: number;
    price?: number;
    referencePrice: number;
    estimatedNotionalUsd: number;
    leverage: number;
    stopLoss?: number;
    takeProfit?: number;
    reduceOnly: boolean;
}

/** The stop after an entry: seen on the exchange, accepted but not seen yet, or missing. */
export type StopLossStatus = 'confirmed' | 'unconfirmed' | 'missing';

export interface RealOrderReceipt {
    ok: boolean;
    connectionId: string;
    venue: ExchangeVenue;
    mode: ExchangeMode;
    symbol: string;
    side: RealOrderSide;
    orderType: RealOrderType;
    orderId: string;
    status: string;
    quantity: number;
    price?: number;
    stopLossStatus?: StopLossStatus;
    warnings: string[];
    executedAt: number;
    error?: string;
}
