/**
 * StopLossOptimizerService
 * Records how a closed trade's stop behaved (`trackSLOutcome`): whether the stop
 * was touched, whether a 150% stop would have survived, and whether the loss was
 * a "missed win" that a slightly wider stop would have kept alive to the target.
 */

import { LoggedTrade, TradeOutcome } from '../../types';
import { parsePrice } from '../../utils/analysisUtils';
import { nearestTargetPrice } from '../../utils/riskReward';

// ============================================================================
// TYPES
// ============================================================================

export interface SLOptimization {
    // Overall recommendation
    recommendedMultiplier: number;      // e.g., 1.3 = use 130% of standard SL distance
    currentDefault: number;             // What ATR multiplier is typically used (1.0)

    // Key metrics
    totalAnalyzed: number;
    missedWinCount: number;
    missedWinRate: number;              // % of losses that were missed wins
    avgMissedWinExtraDistance: number;  // How much wider SL was needed on average (%)

    extendedZoneBreachRate: number;     // How often trades hit 150% zone

    // Kelly Metrics
    kellyScoreOriginal: number;
    kellyScoreOptimized: number;
    optimalPositionSize: number;        // Recommended fractional Kelly size (e.g. 0.3 for 30% risk)

    // Context-specific recommendations
    byFamily: Record<string, { multiplier: number; sampleSize: number; missedWinRate: number }>;
    byCoin: Record<string, { multiplier: number; sampleSize: number; missedWinRate: number }>;
    byDirection: {
        long: { multiplier: number; sampleSize: number; missedWinRate: number };
        short: { multiplier: number; sampleSize: number; missedWinRate: number };
    };

    // Confidence in recommendation
    confidence: 'high' | 'medium' | 'low';  // Based on sample size

    // UI display helpers
    hasEnoughData?: boolean;                // Whether there's enough data for meaningful recommendations
    contextRecommendations?: { context: string; recommendedMultiplier: number }[];  // Context-specific recommendations

    // AI prompt injection
    promptInjection: string;
}

export interface SLOptimizationData {
    slWasTouched: boolean;             // Did price touch original SL?
    extendedZoneBreached: boolean;     // Exceeded 150% zone?
    missedWinDueToTightSL: boolean;    // Would have won with wider SL?
    maxAdverseExcursion: number;       // Max price movement against position (%)
    minSlDistanceNeeded?: number;      // If missed win, what SL % would have saved it
    atrMultiplierUsed: number;         // ATR multiplier of original SL
}

/**
 * Track SL outcome when a trade is logged
 * Call this when recording trade outcome with price data
 */
export const trackSLOutcome = (
    trade: LoggedTrade,
    priceData: {
        minPrice: number;   // Lowest price during trade (for longs)
        maxPrice: number;   // Highest price during trade (for shorts)
    }
): SLOptimizationData | undefined => {
    if (!trade.analysis?.entryPoints?.[0]?.price || !trade.analysis?.stopLoss) {
        return undefined;
    }

    const entry = parsePrice(trade.analysis.entryPoints[0].price || '');
    const stopLoss = parsePrice(trade.analysis.stopLoss || '');
    const direction = trade.analysis.direction;

    if (!entry || !stopLoss) return undefined;

    const slDistance = Math.abs(entry - stopLoss);
    const extendedSL = direction === 'Long'
        ? entry - (slDistance * 1.5)
        : entry + (slDistance * 1.5);

    // Calculate max adverse excursion
    const adversePrice = direction === 'Long' ? priceData.minPrice : priceData.maxPrice;
    const maxAdverseExcursion = Math.abs((adversePrice - entry) / entry) * 100;

    // Determine if SL was touched
    const slWasTouched = direction === 'Long'
        ? priceData.minPrice <= stopLoss
        : priceData.maxPrice >= stopLoss;

    // Determine if extended zone was breached
    const extendedZoneBreached = direction === 'Long'
        ? priceData.minPrice <= extendedSL
        : priceData.maxPrice >= extendedSL;

    // Determine if this was a missed win. The first target the trader would
    // have taken is the NEAREST one; array order can put it second.
    const takeProfit1 = nearestTargetPrice(
        entry,
        (trade.analysis.takeProfit ?? []).map(tp => parsePrice(tp?.price ?? '')),
    );
    let hitTP = false;
    if (takeProfit1 !== null) {
        hitTP = direction === 'Long'
            ? priceData.maxPrice >= takeProfit1
            : priceData.minPrice <= takeProfit1;
    }

    const missedWinDueToTightSL = slWasTouched && !extendedZoneBreached && hitTP &&
        trade.outcome === TradeOutcome.LOSS;

    // Calculate minimum SL distance needed if missed win
    let minSlDistanceNeeded: number | undefined;
    if (missedWinDueToTightSL) {
        const worstPoint = direction === 'Long' ? priceData.minPrice : priceData.maxPrice;
        const neededDistance = Math.abs(worstPoint - entry);
        minSlDistanceNeeded = (neededDistance / entry) * 100 * 1.1; // Add 10% buffer
    }

    return {
        slWasTouched,
        extendedZoneBreached,
        missedWinDueToTightSL,
        maxAdverseExcursion,
        minSlDistanceNeeded,
        atrMultiplierUsed: 1.0 // Default, can be enhanced to track actual multiplier
    };
};
