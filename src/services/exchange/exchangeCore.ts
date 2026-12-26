/**
 * exchangeCore — pure, deterministic real-exchange helpers (zero Tauri/DOM/network).
 *
 * Owner ruling (2026-12-25): the trader approves EVERY real order inside the
 * app; no agent sends or approves one. This module builds and validates order
 * drafts, formats venue metadata, and converts confirmed real fills into
 * Trade Log entries (`simulated: false`).
 */

import type { TradeProposal } from '../trade/proposedTrade';
import type {
    ExchangeAccountSnapshot,
    ExchangeClosedFill,
    ExchangeConnectionMeta,
    ExchangePosition,
    ExchangeVenue,
    RealOrderDraft,
    RealOrderReceipt,
} from '../../types/exchange';
import type { LoggedTrade } from '../../types/trade';
import { TradeOutcome } from '../../types/enums';
import { plannedRiskRewardSigned, targetsByDistance } from '../../utils/riskReward';

export interface ExchangeVenueMetadata {
    id: ExchangeVenue;
    name: string;
    shortName: string;
    requiresPassphrase: boolean;
    minApiBalanceNote: string;
    demoNote: string;
    liveHost: string;
    demoHost: string;
}

export const EXCHANGE_VENUES: Readonly<Record<ExchangeVenue, ExchangeVenueMetadata>> = Object.freeze({
    bitget: {
        id: 'bitget',
        name: 'Bitget (USDT-M Futures)',
        shortName: 'Bitget',
        requiresPassphrase: true,
        minApiBalanceNote: '$0 minimum balance to create trading API keys',
        demoNote: 'Create keys inside Bitget Demo Trading (uses paptrading: 1 header)',
        liveHost: 'api.bitget.com',
        demoHost: 'api.bitget.com (Demo)',
    },
    binance: {
        id: 'binance',
        name: 'Binance (USDT-M Futures)',
        shortName: 'Binance',
        requiresPassphrase: false,
        minApiBalanceNote: '$0 minimum balance to create trading API keys',
        demoNote: 'Uses Binance Futures Demo (demo-fapi.binance.com)',
        liveHost: 'fapi.binance.com',
        demoHost: 'demo-fapi.binance.com',
    },
    okx: {
        id: 'okx',
        name: 'OKX (USDT Perpetual Swaps)',
        shortName: 'OKX',
        requiresPassphrase: true,
        minApiBalanceNote: 'OKX requires $100 equity for live trading API keys ($0 for Demo)',
        demoNote: 'Create keys inside OKX Demo Trading (uses x-simulated-trading: 1)',
        liveHost: 'www.okx.com',
        demoHost: 'www.okx.com (Demo)',
    },
});

export const EXCHANGE_VENUE_LIST: readonly ExchangeVenue[] = Object.freeze(['bitget', 'binance', 'okx']);

const finitePos = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

/**
 * Deterministic real-order draft from a TradeProposal + trader risk/leverage +
 * connection caps. Size is capped by BOTH risk budget (`equity × risk% / stopDist`)
 * and the connection's `maxNotionalUsd`, and leverage is clamped to `maxLeverage`.
 */
export const buildRealOrderDraftFromProposal = (params: {
    proposal: TradeProposal;
    connection: ExchangeConnectionMeta;
    equityUsd: number;
    riskPct: number;
    leverage: number;
    orderType: 'market' | 'limit';
    referencePrice?: number | null;
}): RealOrderDraft => {
    const { proposal, connection, equityUsd, riskPct, leverage, orderType } = params;
    const entryRef = orderType === 'limit'
        ? proposal.entry
        : (finitePos(params.referencePrice) ? params.referencePrice : proposal.entry);
    const clampedLev = Math.min(
        connection.maxLeverage,
        Math.max(1, Math.floor(finitePos(leverage) ? leverage : 1)),
    );
    const clampedRiskPct = Math.min(
        connection.maxRiskPct,
        finitePos(riskPct) ? riskPct : 1,
    );
    const stopDist = Math.abs(entryRef - proposal.stopLoss);
    const riskUsd = finitePos(equityUsd) ? (equityUsd * clampedRiskPct) / 100 : 0;
    const riskQty = stopDist > 0 && riskUsd > 0 ? riskUsd / stopDist : 0;
    const maxQtyByNotional = entryRef > 0 ? connection.maxNotionalUsd / entryRef : 0;
    const qty = round6(riskQty > 0 ? Math.min(riskQty, maxQtyByNotional) : 0);
    const nearestTp = targetsByDistance(entryRef, proposal.takeProfits)[0];

    return {
        connectionId: connection.id,
        symbol: proposal.symbol.trim().toUpperCase(),
        side: proposal.direction === 'Long' ? 'buy' : 'sell',
        orderType,
        quantity: qty,
        ...(orderType === 'limit' ? { price: proposal.entry } : {}),
        referencePrice: entryRef,
        leverage: clampedLev,
        ...(finitePos(proposal.stopLoss) ? { stopLoss: proposal.stopLoss } : {}),
        ...(finitePos(nearestTp) ? { takeProfit: nearestTp } : {}),
        reduceOnly: false,
    };
};

/** Client-side pre-flight check before asking Rust to preview & arm a token. */
export const validateRealOrderDraft = (
    draft: RealOrderDraft,
    connection: ExchangeConnectionMeta,
): { ok: true } | { ok: false; reason: string } => {
    if (!connection.enabled) {
        return { ok: false, reason: `${connection.label} is disabled in Settings.` };
    }
    if (!/^[A-Z0-9]{4,24}$/.test(draft.symbol.trim().toUpperCase())) {
        return { ok: false, reason: 'Symbol must be an alphanumeric futures pair like BTCUSDT.' };
    }
    if (!finitePos(draft.quantity)) {
        return { ok: false, reason: 'Quantity must be greater than zero.' };
    }
    const refPx = draft.orderType === 'limit' ? draft.price : (draft.referencePrice ?? draft.price);
    if (!finitePos(refPx)) {
        return { ok: false, reason: draft.orderType === 'limit' ? 'Limit price is required.' : 'Live reference price is required.' };
    }
    const lev = draft.leverage ?? 1;
    if (!Number.isInteger(lev) || lev < 1) {
        return { ok: false, reason: 'Leverage must be a whole number of at least 1x.' };
    }
    if (!draft.reduceOnly && lev > connection.maxLeverage) {
        return { ok: false, reason: `Leverage ${lev}x exceeds this connection's ${connection.maxLeverage}x cap.` };
    }
    const notional = draft.quantity * refPx;
    if (!Number.isFinite(notional)) {
        return { ok: false, reason: 'Order notional could not be calculated.' };
    }
    if (!draft.reduceOnly && notional > connection.maxNotionalUsd) {
        return { ok: false, reason: `Estimated notional $${notional.toFixed(2)} exceeds the $${connection.maxNotionalUsd.toFixed(2)} cap.` };
    }
    if (!draft.reduceOnly && draft.stopLoss === undefined) {
        return { ok: false, reason: `A ${EXCHANGE_VENUES[connection.venue].shortName} entry needs a stop-loss.` };
    }
    if (!draft.reduceOnly && draft.stopLoss !== undefined) {
        const slOk = draft.side === 'buy' ? draft.stopLoss < refPx : draft.stopLoss > refPx;
        if (!finitePos(draft.stopLoss) || !slOk) {
            return { ok: false, reason: 'Stop loss sits on the wrong side of the entry price.' };
        }
    }
    if (!draft.reduceOnly && draft.takeProfit !== undefined) {
        const tpOk = draft.side === 'buy' ? draft.takeProfit > refPx : draft.takeProfit < refPx;
        if (!finitePos(draft.takeProfit) || !tpOk) {
            return { ok: false, reason: 'Take profit sits on the wrong side of the entry price.' };
        }
    }
    return { ok: true };
};

/** Record a trader-approved real exchange submission into the Trade Log (`simulated: false` for live). */
export const realOrderReceiptToLoggedTrade = (
    receipt: RealOrderReceipt,
    draft: RealOrderDraft,
    meta?: { strategy?: string; thesis?: string },
): LoggedTrade => {
    const direction = receipt.side === 'buy' ? 'Long' : 'Short';
    const entryPrice = receipt.price ?? draft.price ?? draft.referencePrice ?? 0;
    const rr = finitePos(entryPrice) && finitePos(draft.stopLoss) && finitePos(draft.takeProfit)
        ? plannedRiskRewardSigned({
            entry: entryPrice,
            stopLoss: draft.stopLoss,
            takeProfits: [draft.takeProfit],
            direction,
        }).ratio
        : 0;
    const atIso = new Date(receipt.executedAt).toISOString();
    const strategy = meta?.strategy?.trim() || '';
    const thesis = meta?.thesis?.trim() || '';
    return {
        id: `live-${receipt.venue}-${receipt.orderId || receipt.executedAt}`,
        source: 'manual',
        venue: `${receipt.venue}:${receipt.mode}`,
        simulated: receipt.mode === 'demo',
        outcome: TradeOutcome.PENDING,
        timestamp: atIso,
        decidedAt: atIso,
        resolutionSource: 'manual',
        leverage: draft.leverage ?? 1,
        analysis: {
            coinName: receipt.symbol,
            direction,
            confidence: 'Medium',
            probability: 0,
            strategy,
            activeStrategies: strategy ? [strategy] : [],
            entryPoints: [{ description: `${EXCHANGE_VENUES[receipt.venue].shortName} ${receipt.mode} ${receipt.orderType}`, price: String(entryPrice) }],
            stopLoss: draft.stopLoss !== undefined ? String(draft.stopLoss) : '—',
            takeProfit: draft.takeProfit !== undefined ? [{ price: String(draft.takeProfit) }] : [],
            ...(rr > 0 ? { rrRatio: rr } : {}),
            marketConditions: {
                pattern: '—',
                candleBehavior: '—',
                timeframeAlignment: '—',
                rsi: '—',
                macd: '—',
                sentiment: '—',
            },
            historicalCorrelation: thesis || `${EXCHANGE_VENUES[receipt.venue].shortName} (${receipt.mode}) order #${receipt.orderId}`,
            createdAt: atIso,
        },
    } as LoggedTrade;
};

/** Build a 2-step reduce-only partial/full close draft for a live exchange position. */
export const buildRealPartialCloseDraft = (
    connectionId: string,
    pos: ExchangePosition,
    closeFraction: 0.25 | 0.5 | 1.0,
): RealOrderDraft => {
    const qty = round6(Math.max(0, pos.quantity * closeFraction));
    const refPx = finitePos(pos.markPrice) ? pos.markPrice : pos.entryPrice;
    return {
        connectionId,
        symbol: pos.symbol.trim().toUpperCase(),
        side: pos.side === 'long' ? 'sell' : 'buy',
        orderType: 'market',
        quantity: qty,
        referencePrice: refPx,
        leverage: Math.max(1, Math.floor(pos.leverage || 1)),
        reduceOnly: true,
    };
};

/**
 * Convert one exchange-synced closed fill/position into a deduplicated
 * `LoggedTrade` (`id: real-fill-${venue}-${mode}-${fillId}`).
 *
 * ZERO LEAKAGE:
 *  - Post-close `exitPrice` is NEVER placed into `analysis.takeProfit`
 *    (which represents entry-time planned targets `decision.takeProfits`).
 *  - Unknown exchange fill side (e.g. Binance income ledger) maps to `'Neutral'`
 *    rather than falsely labeling Shorts as Longs.
 */
export const closedFillToLoggedTrade = (
    fill: ExchangeClosedFill,
    snapshot: Pick<ExchangeAccountSnapshot, 'venue' | 'mode'>,
): LoggedTrade => {
    const netUsd = Math.round(fill.realizedPnlUsd * 100) / 100;
    const outcome = netUsd > 0.01 ? TradeOutcome.WIN : netUsd < -0.01 ? TradeOutcome.LOSS : TradeOutcome.BREAKEVEN;
    const closedMs = typeof fill.closedAt === 'number' && Number.isFinite(fill.closedAt) && fill.closedAt > 0
        ? fill.closedAt : Date.now();
    const closedIso = new Date(closedMs).toISOString();
    const openedIso = typeof fill.openedAt === 'number' && Number.isFinite(fill.openedAt) && fill.openedAt > 0
        ? new Date(fill.openedAt).toISOString() : undefined;
    const sideLower = (fill.side ?? '').trim().toLowerCase();
    const direction = sideLower === 'short' ? 'Short' : sideLower === 'long' ? 'Long' : 'Neutral';
    const entryPx = finitePos(fill.entryPrice) ? fill.entryPrice : undefined;
    const exitPx = finitePos(fill.exitPrice) ? fill.exitPrice : undefined;
    const lev = fill.leverage && fill.leverage >= 1 ? fill.leverage : 1;
    const marginUsd = entryPx && finitePos(fill.quantity) ? (entryPx * fill.quantity) / lev : 0;
    const pnlPercent = marginUsd > 0 ? Math.round((netUsd / marginUsd) * 10_000) / 100 : undefined;
    const feeParts = [
        exitPx !== undefined ? `exit ${exitPx}` : null,
        Number.isFinite(fill.feesUsd) && fill.feesUsd !== 0 ? `fees $${fill.feesUsd.toFixed(2)}` : null,
        Number.isFinite(fill.fundingUsd) && fill.fundingUsd !== 0 ? `funding $${fill.fundingUsd.toFixed(2)}` : null,
    ].filter(Boolean).join(' · ');

    return {
        id: `real-fill-${snapshot.venue}-${snapshot.mode}-${fill.fillId}`,
        source: 'imported',
        venue: `${snapshot.venue}:${snapshot.mode}`,
        simulated: snapshot.mode === 'demo',
        outcome,
        timestamp: closedIso,
        ...(openedIso ? { decidedAt: openedIso } : {}),
        outcomeResolvedAt: closedIso,
        resolutionSource: 'manual',
        leverage: lev,
        pnlAmount: netUsd,
        ...(pnlPercent !== undefined ? { pnlPercent } : {}),
        analysis: {
            coinName: fill.symbol.trim().toUpperCase(),
            direction,
            confidence: 'Medium',
            probability: 0,
            strategy: '',
            activeStrategies: [],
            entryPoints: [{
                description: `${EXCHANGE_VENUES[snapshot.venue].shortName} ${snapshot.mode} synced fill`,
                price: entryPx !== undefined ? String(entryPx) : '—',
            }],
            stopLoss: '—',
            takeProfit: [],
            marketConditions: {
                pattern: '—',
                candleBehavior: '—',
                timeframeAlignment: '—',
                rsi: '—',
                macd: '—',
                sentiment: '—',
            },
            historicalCorrelation: `Synced closed fill #${fill.fillId} (${EXCHANGE_VENUES[snapshot.venue].shortName} ${snapshot.mode}${feeParts ? ` · ${feeParts}` : ''})`,
            ...(openedIso ? { createdAt: openedIso } : {}),
        },
    } as LoggedTrade;
};
