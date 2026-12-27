/**
 * Shared types for real exchange connections (Bitget v2, Binance USDT-M Futures,
 * OKX v5), mirroring `crates/august-runtime/src/exchange/mod.rs`.
 *
 * Security invariant: `ExchangeConnectionMeta` carries ONLY masked metadata
 * (`apiKeyLast4`). API secrets and passphrases never cross back into the renderer.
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
    /** Recent closed positions/fills discovered during Test & sync. */
    recentClosedFills?: ExchangeClosedFill[];
    /** What a sync removed or could not settle (Binance leftover stops). */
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

/** After an entry: read back as live, accepted but not read back, or not there. */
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
    /** Post-entry stop-loss verification status across Binance, Bitget, and OKX. */
    stopLossStatus?: StopLossStatus;
    warnings: string[];
    executedAt: number;
    error?: string;
}
