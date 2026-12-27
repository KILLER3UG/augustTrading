/** What a market order fills at, how large a position may be, and whether its targets make sense. */
import type { OrderBookData } from '../analysis/MarketDataService';
import { estimateBookSlippage } from '../analysis/MarketDataService';
import type { PaperRiskLimits, PaperSide } from './paperCore';
import { finitePositive, round2 } from './paperNumbers';

/** Added to the price when the order book cannot be used: half the spread plus the impact, in basis points. */
const PAPER_FALLBACK_SPREAD_BPS = 4;
const PAPER_FALLBACK_IMPACT_BPS = 3;

export interface PaperQuote {
    bestBid?: number;
    bestAsk?: number;
    last?: number;
    /** The order book. A market order is filled level by level from the best price. */
    depth?: Pick<OrderBookData, 'bids' | 'asks'> | null;
}

export interface PaperFillQuote {
    price: number;
    source: 'l2' | 'spread_fallback' | 'price_fallback';
    fallback: boolean;
    note?: string;
}

/**
 * The price a market order fills at: through the order book when it is deep enough, else an estimate that is
 * worse than the quote and marked `fallback`. Null when there is no price at all.
 */
export const resolveMarketFill = (
    side: PaperSide,
    notionalUsd: number,
    quote: PaperQuote,
): PaperFillQuote | null => {
    if (!finitePositive(notionalUsd)) return null;
    const bookSide = side === 'long' ? 'buy' : 'sell';
    const ladder = quote.depth;
    if (ladder && Array.isArray(ladder.bids) && Array.isArray(ladder.asks)) {
        const est = estimateBookSlippage(ladder.bids, ladder.asks, bookSide, notionalUsd);
        if (est.available && finitePositive(est.vwapFillPrice)) {
            return { price: est.vwapFillPrice as number, source: 'l2', fallback: false };
        }
    }
    const { bestBid, bestAsk, last } = quote;
    const friction = (PAPER_FALLBACK_SPREAD_BPS / 2 + PAPER_FALLBACK_IMPACT_BPS) / 10_000;
    const worsened = (price: number): number => (side === 'long' ? price * (1 + friction) : price * (1 - friction));
    if (finitePositive(bestBid) && finitePositive(bestAsk) && bestAsk >= bestBid) {
        return {
            price: worsened(side === 'long' ? bestAsk : bestBid),
            source: 'spread_fallback',
            fallback: true,
            note: ladder ? 'order book too thin for this notional' : 'order book unavailable',
        };
    }
    if (finitePositive(last)) {
        return {
            price: worsened(last),
            source: 'price_fallback',
            fallback: true,
            note: 'no two-sided book — priced from last trade with conservative spread+impact',
        };
    }
    return null;
};

export interface SizingInput {
    entryPrice: number;
    stopLoss: number;
    side: PaperSide;
    equityUsd: number;
    freeMarginUsd: number;
    riskPct?: number;
    notionalUsd?: number;
    leverage?: number;
    limits: PaperRiskLimits;
}

export interface SizingResult {
    qty: number;
    notionalUsd: number;
    riskUsd: number;
    leverage: number;
    marginUsd: number;
}

/** How much to buy or sell, or why the order breaks one of the account's limits. */
export const resolvePaperSizing = (input: SizingInput): { ok: true; value: SizingResult } | { ok: false; error: string; reason: string } => {
    const { limits } = input;
    if (!finitePositive(input.entryPrice) || !finitePositive(input.stopLoss)) {
        return { ok: false, error: 'invalid_levels', reason: 'entry and stop must be finite positive prices' };
    }
    if (!finitePositive(input.equityUsd)) {
        return { ok: false, error: 'account_unavailable', reason: 'equity is not a finite positive number' };
    }
    const distance = Math.abs(input.entryPrice - input.stopLoss);
    if (!(distance > 0)) {
        return { ok: false, error: 'invalid_geometry', reason: 'stop must be away from entry' };
    }
    if (input.side === 'long' && input.stopLoss >= input.entryPrice) {
        return { ok: false, error: 'inverted_stop', reason: 'a long stop must be below entry' };
    }
    if (input.side === 'short' && input.stopLoss <= input.entryPrice) {
        return { ok: false, error: 'inverted_stop', reason: 'a short stop must be above entry' };
    }
    const leverage = typeof input.leverage === 'number' && Number.isFinite(input.leverage)
        ? Math.floor(input.leverage)
        : 1;
    if (!Number.isFinite(leverage) || leverage < 1 || leverage > limits.maxLeverage) {
        return {
            ok: false,
            error: 'leverage_exceeded',
            reason: `leverage ${leverage}x exceeds the ${limits.maxLeverage}x cap`,
        };
    }
    let qty: number;
    if (input.notionalUsd !== undefined) {
        if (!finitePositive(input.notionalUsd)) {
            return { ok: false, error: 'invalid_notional', reason: 'notional_usd must be a finite positive amount' };
        }
        qty = input.notionalUsd / input.entryPrice;
    } else if (input.riskPct !== undefined) {
        if (!finitePositive(input.riskPct)) {
            return { ok: false, error: 'invalid_risk', reason: 'risk_pct must be a finite positive percent' };
        }
        const riskBudget = input.equityUsd * (input.riskPct / 100);
        qty = riskBudget / distance;
    } else {
        return { ok: false, error: 'missing_size', reason: 'supply risk_pct or notional_usd — size is never invented' };
    }
    if (!finitePositive(qty)) {
        return { ok: false, error: 'invalid_size', reason: 'the computed quantity is not finite and positive' };
    }
    const notionalUsd = qty * input.entryPrice;
    const riskUsd = distance * qty;
    const marginUsd = notionalUsd / leverage;
    const maxRiskUsd = input.equityUsd * (limits.maxRiskPerTradePct / 100);
    if (riskUsd > maxRiskUsd * (1 + 1e-9)) {
        return {
            ok: false,
            error: 'risk_exceeded',
            reason: `risk $${round2(riskUsd)} exceeds the ${limits.maxRiskPerTradePct}% cap ($${round2(maxRiskUsd)})`,
        };
    }
    if (marginUsd > input.freeMarginUsd + 1e-9) {
        return {
            ok: false,
            error: 'margin_insufficient',
            reason: `isolated margin $${round2(marginUsd)} exceeds free margin $${round2(input.freeMarginUsd)}`,
        };
    }
    return { ok: true, value: { qty, notionalUsd, riskUsd, leverage, marginUsd } };
};

/** Every target must be on the profit side of the entry. No targets is fine. */
export const validateTakeProfits = (entry: number, side: PaperSide, tps: number[] | undefined): boolean => {
    if (tps === undefined) return true;
    if (!Array.isArray(tps) || tps.length === 0) return true;
    return tps.every(tp => finitePositive(tp) && (side === 'long' ? tp > entry : tp < entry));
};
