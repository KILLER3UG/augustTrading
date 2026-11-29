/**
 * AccuracyValidationService
 * Central validation layer for enhancing trading analysis accuracy
 * 
 * Provides validation functions for:
 * - Multi-timeframe confluence
 * - Risk/Reward validation with ATR-based stops
 * - Volume confirmation
 * - Market regime awareness
 * - Devil's Advocate analysis
 * - Candle confirmation
 * 
 * ENHANCED VERSION - Includes:
 * - Point-based confidence cascade (cumulative penalties)
 * - Named constants for all thresholds
 */

import { TechnicalIndicators, ConfluenceResult, RegimeAnalysis, AdvancedVolumeAnalysis } from '../analysis/TechnicalAnalysisService';
import { clamp100 } from '../../utils/math';
import { firstTargetDistance, plannedRiskRewardSigned } from '../../utils/riskReward';
import { MIN_RATIO_BY_CONFIDENCE } from './ValidationConstants';
import { HybridDataPacket } from '../analysis/HybridIntelligenceService';
import { generateCorrelationRiskPrompt } from '../analysis/CorrelationRiskService';
import {
    CONFIDENCE_BASE_SCORE,
    CONFIDENCE_THRESHOLDS
} from '../../constants/calibrationConstants';

// ============================================================================
// TYPES
// ============================================================================

export type ConfidenceLevel = 'High' | 'Medium' | 'Low' | 'Avoid';
export type TradeDirection = 'Long' | 'Short';

export interface ValidationResult {
    isValid: boolean;
    warnings: string[];
    errors: string[];
    adjustedConfidence?: ConfidenceLevel;
    validationScore: number; // 0-100
    /** Point deductions applied (for transparency in debugging) */
    penalties?: { reason: string; points: number }[];
}

export interface RiskRewardValidation {
    isValid: boolean;
    ratio: number;
    minRequired: number;
    stopLossPercent: number;
    atrBasedStopSuggestion: number;
    warnings: string[];
    /** False when `direction` was supplied and the SL/TP ordering violates it
     *  (e.g. a Long with the stop ABOVE entry). Undefined when the caller
     *  omitted `direction` (legacy shape, no side check possible). */
    orderingValid?: boolean;
    /** Human-readable repairs/diagnoses from utils/levelOrder when inverted. */
    orderingFixes?: string[];
}

export interface DevilsAdvocateResult {
    bearCaseReasons: string[];
    tradeFailureScenarios: string[];
    liquidityTrapWarning: boolean;
    fatigueIndicators: string[];
    overallRiskScore: number; // 0-100, higher = riskier
}

export interface CandleConfirmationResult {
    isConfirmed: boolean;
    warning: string | null;
    suggestedAction: string;
}

// ============================================================================
// CONFIDENCE SCORE HELPERS (Point-based cascade system)
// ============================================================================

/**
 * Converts a confidence score (0-100) to a confidence level.
 * Uses thresholds from calibrationConstants.
 */
export const confidenceScoreToLevel = (score: number): ConfidenceLevel => {
    if (score >= CONFIDENCE_THRESHOLDS.HIGH) return 'High';
    if (score >= CONFIDENCE_THRESHOLDS.MEDIUM) return 'Medium';
    if (score >= CONFIDENCE_THRESHOLDS.LOW) return 'Low';
    return 'Avoid';
};

/**
 * Converts a confidence level to its base score.
 */
export const confidenceLevelToScore = (level: ConfidenceLevel): number => {
    switch (level) {
        case 'High': return CONFIDENCE_BASE_SCORE;
        case 'Medium': return CONFIDENCE_THRESHOLDS.HIGH - 1; // 79
        case 'Low': return CONFIDENCE_THRESHOLDS.MEDIUM - 1;  // 54
        case 'Avoid': return CONFIDENCE_THRESHOLDS.LOW - 1;   // 29
    }
};

// ============================================================================
// MULTI-TIMEFRAME CONFLUENCE VALIDATION
// ============================================================================


/**
 * Validates that multiple timeframes agree on the trade direction
 * Requires at least 2 timeframes to agree for High confidence
 * Requires at least 3 for trades with large position sizes
 */
export const validateMultiTimeframeConfluence = (
    confluence: ConfluenceResult,
    proposedDirection: TradeDirection,
    proposedConfidence: ConfidenceLevel
): ValidationResult => {
    const warnings: string[] = [];
    const errors: string[] = [];
    let adjustedConfidence = proposedConfidence;

    // Check if confluence agrees with proposed direction
    const confluenceDirection = confluence.direction;
    const expectedDirection = proposedDirection === 'Long' ? 'bullish' : 'bearish';

    if (confluenceDirection !== expectedDirection && confluenceDirection !== 'neutral') {
        const stronglyOpposite = proposedDirection === 'Long'
            ? confluence.score <= 25
            : confluence.score >= 75;
        errors.push(` CONFLUENCE CONFLICT: MTF confluence is ${confluenceDirection.toUpperCase()} but trade is ${proposedDirection}`);
        if (stronglyOpposite) {
            // A strongly opposite multi-timeframe read is a genuine hard
            // blocker. A normal disagreement is uncertainty, not proof that
            // no trade can work, so it should remain a graded downgrade.
            adjustedConfidence = 'Avoid';
            warnings.push(` HARD BLOCK: MTF confluence strongly opposes ${proposedDirection} (score ${confluence.score}).`);
        } else {
            adjustedConfidence = proposedConfidence === 'High' ? 'Medium' : 'Low';
            warnings.push(` MTF disagreement: ${confluenceDirection} opposes ${proposedDirection}; downgraded to ${adjustedConfidence}, not Avoid.`);
        }
    }

    // Check confluence score requirements based on confidence
    if (proposedConfidence === 'High' && adjustedConfidence !== 'Avoid') {
        if (confluence.score < 65 && proposedDirection === 'Long') {
            warnings.push(`High confidence requires MTF score ≥65 for Long trades (current: ${confluence.score})`);
            adjustedConfidence = 'Medium';
        }
        if (confluence.score > 35 && proposedDirection === 'Short') {
            warnings.push(`High confidence requires MTF score ≤35 for Short trades (current: ${confluence.score})`);
            adjustedConfidence = 'Medium';
        }
    }

    // Check for conflicts
    if (confluence.conflicts.length >= 3) {
        warnings.push(`Multiple conflicting signals detected (${confluence.conflicts.length}). Consider waiting for clarity.`);
        if (adjustedConfidence === 'High') {
            adjustedConfidence = 'Medium';
        }
    }

    // Validate strength
    if (confluence.strength === 'weak' && proposedConfidence !== 'Low' && proposedConfidence !== 'Avoid') {
        warnings.push('Weak MTF confluence detected. Consider reducing position size.');
    }

    const validationScore = Math.abs(confluence.score - 50) * 2; // 0-100 based on distance from neutral

    return {
        isValid: errors.length === 0,
        warnings,
        errors,
        adjustedConfidence,
        validationScore
    };
};

// ============================================================================
// RISK/REWARD VALIDATION
// ============================================================================

/**
 * Validates Risk/Reward ratio with ATR-based stop loss checks
 * - High confidence: Requires R:R >= 2.0
 * - Medium confidence: Requires R:R >= 1.5
 * - Low confidence: Requires R:R >= 1.2
 * - Also validates that stop loss is at least 1x ATR from entry
 *
 * DIRECTION-AWARE (Tier-0 #7): when `direction` is supplied, risk and reward
 * are SIGNED distances — a Long with the stop ABOVE entry (or a target below
 * it) no longer masks itself behind `Math.abs` with a healthy-looking ratio;
 * it fails validation. The optional parameter keeps legacy direction-less
 * callers compiling; those retain the old absolute-value behavior (the
 * sanitizer has already repaired ordering upstream by then).
 *
 * THE RATIO IS THE CANONICAL ONE (audit finding F-11). This function used to
 * measure against `takeProfits[0]` — the model's FIRST target, by array
 * order — while the card and the journal quoted the take-profit NEAREST the
 * entry. A model that listed its targets farthest-first was therefore graded
 * against the farthest one, and the trader read a different number on the
 * card than the gate had scored. The arithmetic now lives in ONE place,
 * `utils/riskReward.plannedRiskRewardSigned`, and for a plan that is not
 * inverted the ratio it returns is the same number, to the last digit, that
 * `plannedRiskReward` puts on the card.
 */
export const validateRiskReward = (
    entryPrice: number,
    stopLoss: number,
    takeProfits: number | number[],
    atr: number,
    proposedConfidence: ConfidenceLevel,
    direction?: TradeDirection
): RiskRewardValidation => {
    const warnings: string[] = [];

    // A single target (the legacy call shape) and a whole ladder ask the same
    // question: which target is the ratio measured against? The canonical
    // answer is the one NEAREST the entry.
    const targets = (Array.isArray(takeProfits) ? takeProfits : [takeProfits])
        .filter((tp): tp is number => Number.isFinite(tp) && tp > 0);

    // A tradeable direction signs the distances. `TradeDirection` is typed
    // 'Long' | 'Short', but the gate casts a plan's own direction into it and
    // that can be 'Neutral' at runtime — a plan with no side has no signed
    // R:R, so it falls through to the absolute-value path below.
    const tradeable = direction === 'Long' || direction === 'Short';
    const planned = tradeable
        ? plannedRiskRewardSigned({ entry: entryPrice, stopLoss, takeProfits: targets, direction })
        : null;

    // Magnitudes for the distance checks below (ATR tightness, percent width).
    const riskMagnitude = Math.abs(entryPrice - stopLoss);
    // The legacy absolute-value path: no stated direction to sign with, so the
    // ratio is the magnitude ratio over the nearest target.
    const legacyReward = firstTargetDistance(entryPrice, targets) ?? 0;
    const ratio = planned
        ? planned.ratio
        : (riskMagnitude > 0 && legacyReward > 0
            ? Math.round((legacyReward / riskMagnitude) * 100) / 100
            : 0);

    // Calculate stop loss as percentage
    const stopLossPercent = (riskMagnitude / entryPrice) * 100;

    // ATR-based stop suggestion (1.5x ATR is commonly used)
    const atrBasedStopSuggestion = atr * 1.5;

    // Minimum R:R requirements by confidence
    const minRequired = MIN_RATIO_BY_CONFIDENCE[proposedConfidence];

    // Validate R:R
    let isValid = ratio >= minRequired;

    if (planned?.inverted) {
        // Inverted plan: no measurable risk/reward exists in the stated
        // direction — hard invalid regardless of any ratio.
        isValid = false;
        warnings.push(` INVERTED PLAN (${direction}): ${planned.fixes.join('; ')}`);
    } else if (ratio < minRequired) {
        warnings.push(`R:R ratio (${ratio.toFixed(2)}) below required minimum (${minRequired}) for ${proposedConfidence} confidence`);
    }

    // Validate stop loss is not too tight (should be at least 1x ATR).
    // Both ATR bands need an ATR: with no volatility reading the tight check
    // can never fire (`x < 0` is false) while the wide one fires on EVERY plan
    // and prints "Infinityx ATR" — a warning that is not a measurement. E-57
    // §5 wires this function into the live gate, which is where an absent ATR
    // first becomes reachable.
    if (atr > 0) {
        if (riskMagnitude > 0 && riskMagnitude < atr) {
            warnings.push(` TIGHT STOP: Stop loss (${riskMagnitude.toFixed(2)}) is tighter than 1x ATR (${atr.toFixed(2)}). High chance of being stopped out by noise.`);
            isValid = false;
        }

        // Warn if stop is excessively wide (more than 3x ATR)
        if (riskMagnitude > atr * 3) {
            warnings.push(`Wide stop loss (${(riskMagnitude / atr).toFixed(1)}x ATR). Consider reducing position size.`);
        }
    }

    // Check if stop respects common structure
    if (stopLossPercent > 5) {
        warnings.push(`Stop loss is ${stopLossPercent.toFixed(1)}% from entry - ensure this aligns with key structure levels.`);
    }

    return {
        isValid,
        ratio,
        minRequired,
        stopLossPercent,
        atrBasedStopSuggestion,
        warnings,
        ...(planned
            ? { orderingValid: planned.orderingValid }
            : (direction ? { orderingValid: true } : {})),
        ...(planned?.inverted ? { orderingFixes: planned.fixes } : {}),
    };
};

// ============================================================================
// VOLUME CONFIRMATION
// ============================================================================

/**
 * Validates that volume supports the proposed trade direction
 * - Requires volume to be 'normal' or 'high' for trend trades
 * - Checks OBV divergence for reversal warnings
 * - Validates CVD alignment with direction
 */
export const validateVolumeConfirmation = (
    advancedVolume: AdvancedVolumeAnalysis,
    proposedDirection: TradeDirection,
    proposedConfidence: ConfidenceLevel
): ValidationResult => {
    const warnings: string[] = [];
    const errors: string[] = [];
    let adjustedConfidence = proposedConfidence;

    // Check volume trend
    if (advancedVolume.trend === 'low') {
        warnings.push('Low volume detected. Breakouts on low volume often fail (Family A trap pattern).');
        if (proposedConfidence === 'High') {
            adjustedConfidence = 'Medium';
        }
    }

    // Check OBV divergence
    const expectedDivergence = proposedDirection === 'Long' ? 'bullish' : 'bearish';
    const oppositeDivergence = proposedDirection === 'Long' ? 'bearish' : 'bullish';

    if (advancedVolume.obvDivergence === oppositeDivergence) {
        errors.push(` DIVERGENCE ALERT: OBV shows ${advancedVolume.obvDivergence} divergence - contradicts ${proposedDirection} trade`);
        adjustedConfidence = 'Low';
    } else if (advancedVolume.obvDivergence === expectedDivergence) {
        // Positive confirmation
        warnings.push(` OBV ${expectedDivergence} divergence supports ${proposedDirection} direction`);
    }

    // Check CVD alignment
    const expectedCVD = proposedDirection === 'Long' ? 'buyers_control' : 'sellers_control';
    const oppositeCVD = proposedDirection === 'Long' ? 'sellers_control' : 'buyers_control';

    if (advancedVolume.cvdTrend === oppositeCVD) {
        warnings.push(`CVD shows ${advancedVolume.cvdTrend.replace('_', ' ')} - opposite to ${proposedDirection} bias`);
        if (proposedConfidence === 'High') {
            adjustedConfidence = 'Medium';
        }
    }

    // Check volume-weighted bias
    const expectedBias = proposedDirection === 'Long' ? 'bullish' : 'bearish';
    if (advancedVolume.volumeWeightedBias !== expectedBias && advancedVolume.volumeWeightedBias !== 'neutral') {
        warnings.push(`Volume-weighted bias is ${advancedVolume.volumeWeightedBias}, not ${expectedBias}`);
    }

    // Calculate validation score
    let score = 50;
    if (advancedVolume.trend === 'high') score += 15;
    if (advancedVolume.trend === 'low') score -= 20;
    if (advancedVolume.obvDivergence === expectedDivergence) score += 15;
    if (advancedVolume.obvDivergence === oppositeDivergence) score -= 25;
    if (advancedVolume.cvdTrend === expectedCVD) score += 10;
    if (advancedVolume.cvdTrend === oppositeCVD) score -= 15;

    return {
        isValid: errors.length === 0,
        warnings,
        errors,
        adjustedConfidence,
        validationScore: clamp100(score)
    };
};

// ============================================================================
// MARKET REGIME AWARENESS
// ============================================================================

/**
 * Validates that the proposed trade aligns with market regime
 * - Avoid counter-trend trades in strong trends
 * - Avoid breakout trades in ranging markets
 * - Suggest appropriate strategy based on regime
 */
export const validateMarketRegime = (
    regime: RegimeAnalysis,
    proposedDirection: TradeDirection,
    tradeType: 'continuation' | 'reversal' | 'breakout' | 'range'
): ValidationResult => {
    const warnings: string[] = [];
    const errors: string[] = [];
    let validationScore = 50;

    // Check for counter-trend trades in strong trends
    if (regime.regime === 'strong_trend_up' && proposedDirection === 'Short') {
        errors.push(` COUNTER-TREND WARNING: Shorting in a STRONG UPTREND (ADX: ${regime.adx ?? 'unavailable'}). High failure rate.`);
        validationScore -= 30;
    }

    if (regime.regime === 'strong_trend_down' && proposedDirection === 'Long') {
        errors.push(` COUNTER-TREND WARNING: Going Long in a STRONG DOWNTREND (ADX: ${regime.adx}). High failure rate.`);
        validationScore -= 30;
    }

    // Check for breakout trades in ranging markets
    if (regime.regime === 'ranging' && tradeType === 'breakout') {
        warnings.push(`Breakout trade in ranging market (ADX: ${regime.adx ?? 'unavailable'}). Wait for range resolution or use mean-reversion strategy.`);
        validationScore -= 15;
    }

    // Check for range trades in trending markets
    if ((regime.regime === 'strong_trend_up' || regime.regime === 'strong_trend_down') && tradeType === 'range') {
        warnings.push('Range trading strategy in trending market. Consider trend-following approach instead.');
        validationScore -= 10;
    }

    // Volatile chop warning
    if (regime.regime === 'volatile_chop') {
        warnings.push(' VOLATILE CHOP detected. Reduce position size and use wider stops.');
        validationScore -= 20;
    }

    // Compression phase
    if (regime.regime === 'compression') {
        warnings.push(' Market in COMPRESSION. Breakout imminent - wait for direction confirmation or risk false breakout.');
    }

    // Add regime recommendation
    if (regime.tradingBias === 'avoid') {
        errors.push(`Market regime suggests AVOIDING trades: ${regime.recommendation}`);
        validationScore -= 25;
    }

    // Boost score for aligned trades
    if (regime.tradingBias === 'trend_following' && tradeType === 'continuation') {
        validationScore += 20;
    }
    if (regime.tradingBias === 'mean_reversion' && tradeType === 'range') {
        validationScore += 20;
    }

    return {
        isValid: errors.length === 0,
        warnings,
        errors,
        validationScore: clamp100(validationScore)
    };
};

// ============================================================================
// DEVIL'S ADVOCATE ANALYSIS
// ============================================================================

/**
 * Generates a "Devil's Advocate" analysis - finds reasons NOT to take the trade
 * This helps identify blind spots and potential failure scenarios
 */
export const generateDevilsAdvocateAnalysis = (
    data: HybridDataPacket,
    proposedDirection: TradeDirection,
    proposedEntry: number,
    proposedStopLoss: number
): DevilsAdvocateResult => {
    const bearCaseReasons: string[] = [];
    const tradeFailureScenarios: string[] = [];
    const fatigueIndicators: string[] = [];
    let overallRiskScore = 0;
    let liquidityTrapWarning = false;

    const indicators1h = data.indicators['1h'];
    const indicators4h = data.indicators['4h'];

    // 1. Check RSI extremes
    if (proposedDirection === 'Long' && indicators4h.rsi.rsi14 > 70) {
        bearCaseReasons.push(`RSI(14) at ${indicators4h.rsi.rsi14} on 4H - overbought territory, limited upside`);
        overallRiskScore += 15;
    }
    if (proposedDirection === 'Short' && indicators4h.rsi.rsi14 < 30) {
        bearCaseReasons.push(`RSI(14) at ${indicators4h.rsi.rsi14} on 4H - oversold territory, bounce likely`);
        overallRiskScore += 15;
    }

    // 2. Check MACD momentum fading
    if (proposedDirection === 'Long' && indicators1h.macd.histogram < indicators4h.macd.histogram * 0.8) {
        bearCaseReasons.push('MACD momentum is fading on lower timeframe - continuation may stall');
        overallRiskScore += 10;
    }

    // 3. Check for potential liquidity traps
    const priceFromHigh = ((data.marketData.price24hHigh - data.marketData.currentPrice) / data.marketData.currentPrice) * 100;
    const priceFromLow = ((data.marketData.currentPrice - data.marketData.price24hLow) / data.marketData.currentPrice) * 100;

    if (proposedDirection === 'Long' && priceFromHigh < 1) {
        liquidityTrapWarning = true;
        bearCaseReasons.push(`Price within 1% of 24H high ($${data.marketData.price24hHigh}) - potential liquidity grab zone`);
        tradeFailureScenarios.push('Stop hunt above 24H high followed by reversal');
        overallRiskScore += 20;
    }
    if (proposedDirection === 'Short' && priceFromLow < 1) {
        liquidityTrapWarning = true;
        bearCaseReasons.push(`Price within 1% of 24H low ($${data.marketData.price24hLow}) - potential liquidity grab zone`);
        tradeFailureScenarios.push('Stop hunt below 24H low followed by bounce');
        overallRiskScore += 20;
    }

    // 4. Check funding rate for crowded trades (null = fetch outage — an
    // unknown rate cannot signal crowding, and reading it as 0 would be a lie)
    if (proposedDirection === 'Long' && data.fundingRate !== null && data.fundingRate > 0.001) {
        bearCaseReasons.push(`High positive funding (${(data.fundingRate * 100).toFixed(3)}%) - longs are crowded, funding squeeze risk`);
        overallRiskScore += 10;
    }
    if (proposedDirection === 'Short' && data.fundingRate !== null && data.fundingRate < -0.001) {
        bearCaseReasons.push(`High negative funding (${(data.fundingRate * 100).toFixed(3)}%) - shorts are crowded, squeeze risk`);
        overallRiskScore += 10;
    }

    // 5. Check derivatives sentiment for contrary positioning
    if (proposedDirection === 'Long' && data.derivatives.longShortRatio.sentiment === 'extreme_long') {
        bearCaseReasons.push('Extreme long positioning - contrarian signal suggests short squeeze is less likely');
        overallRiskScore += 10;
    }
    if (proposedDirection === 'Short' && data.derivatives.longShortRatio.sentiment === 'extreme_short') {
        bearCaseReasons.push('Extreme short positioning - squeeze risk is elevated');
        overallRiskScore += 10;
    }

    // 6. Check volume profile position
    if (data.advancedVolume.volumeProfile.priceVsPOC === 'at') {
        bearCaseReasons.push('Price at Volume POC - high friction zone, breakout may fail');
        overallRiskScore += 5;
    }

    // 7. Check for fatigue indicators
    if (data.momentum['4h'].momentum.includes('decelerating')) {
        fatigueIndicators.push(`4H momentum is ${data.momentum['4h'].momentum.replace('_', ' ')}`);
        overallRiskScore += 10;
    }

    if (indicators4h.bollingerBands.percentB > 95 && proposedDirection === 'Long') {
        fatigueIndicators.push('Price at upper Bollinger Band (>95% B) - extension fatigue');
        overallRiskScore += 10;
    }
    if (indicators4h.bollingerBands.percentB < 5 && proposedDirection === 'Short') {
        fatigueIndicators.push('Price at lower Bollinger Band (<5% B) - extension fatigue');
        overallRiskScore += 10;
    }

    // 8. Check Ichimoku for resistance/support
    if (proposedDirection === 'Long' && data.ichimoku['4h'].priceVsCloud === 'below') {
        bearCaseReasons.push('Price below Ichimoku cloud - cloud acts as resistance');
        tradeFailureScenarios.push('Rejection at cloud bottom');
        overallRiskScore += 15;
    }
    if (proposedDirection === 'Short' && data.ichimoku['4h'].priceVsCloud === 'above') {
        bearCaseReasons.push('Price above Ichimoku cloud - cloud acts as support');
        tradeFailureScenarios.push('Bounce from cloud top');
        overallRiskScore += 15;
    }

    // 9. Session timing risk
    if (data.session.volatilityExpectation === 'low' &&
        (data.session.sessionName === 'Asia_Early' || data.session.sessionName === 'Asia_Late')) {
        fatigueIndicators.push('Low volatility Asian session - breakouts less reliable');
        overallRiskScore += 5;
    }

    // Generate failure scenarios based on analysis
    if (liquidityTrapWarning) {
        tradeFailureScenarios.push('Liquidity sweep triggers stop loss before reversal in intended direction');
    }
    tradeFailureScenarios.push(`Invalidation at $${proposedStopLoss} followed by continuation in intended direction (being right direction, wrong entry)`);
    tradeFailureScenarios.push('News event causes flash move against position during low liquidity');

    // Cap risk score at 100
    overallRiskScore = Math.min(100, overallRiskScore);

    return {
        bearCaseReasons,
        tradeFailureScenarios,
        liquidityTrapWarning,
        fatigueIndicators,
        overallRiskScore
    };
};

// ============================================================================
// CANDLE CONFIRMATION
// ============================================================================

/**
 * Checks how far the current candle has developed
 * Warns against entering trades on unclosed candles
 */
export const checkCandleConfirmation = (
    _dataTimestamp: string,
    timeframe: '5m' | '15m' | '1h' | '4h'
): CandleConfirmationResult => {
    const now = new Date();

    // Timeframe durations in minutes
    const timeframeDurations: Record<string, number> = {
        '5m': 5,
        '15m': 15,
        '1h': 60,
        '4h': 240
    };

    const duration = timeframeDurations[timeframe];

    // Position INSIDE the current candle, from wall-clock alignment with the
    // interval boundary (exchange candles bucket on UTC epoch multiples — 4h
    // bars open 00:00/04:00/08:00… UTC). The old math derived the position
    // from `dataTimestamp`, which the packet sets to its FETCH time
    // (HybridIntelligenceService: `dataTimestamp: new Date().toISOString()`),
    // so the check actually measured "how old is my data packet": a fresh
    // packet always read "candle just opened" and capped every High verdict
    // to Medium, while stale data escaped the cap. The packet stamp stays in
    // the signature (callers pass it) but no longer feeds the math.
    const durationMs = duration * 60_000;
    const elapsedMs = now.getTime() % durationMs;
    const minutesRemaining = (durationMs - elapsedMs) / 60_000;

    // Warn if less than 20% of candle remaining (high risk of wick manipulation)
    const percentRemaining = (minutesRemaining / duration) * 100;

    if (percentRemaining > 80) {
        return {
            isConfirmed: false,
            warning: ` ${timeframe} candle just opened (~${Math.round(percentRemaining)}% remaining). Wait for more price action before confirming entry.`,
            suggestedAction: 'Wait for at least 50% of candle to form'
        };
    }

    if (percentRemaining > 20 && percentRemaining <= 80) {
        return {
            isConfirmed: true,
            warning: null,
            suggestedAction: 'Candle development sufficient for analysis'
        };
    }

    // Less than 20% remaining - warn about last-minute wicks
    return {
        isConfirmed: true,
        warning: `${timeframe} candle closing soon (~${Math.round(minutesRemaining)} min). Entry after close recommended to avoid fake wicks.`,
        suggestedAction: 'Consider waiting for candle close confirmation'
    };
};

// ============================================================================
// PROMPT GENERATION
// ============================================================================

/**
 * Generates a prompt injection for AI context with all validation rules
 */
export const generateValidationPromptInjection = (): string => {
    return `
 **ACCURACY VALIDATION PROTOCOL (MANDATORY)**

Before finalizing any trade recommendation, you MUST validate against these criteria:

**1. MULTI-TIMEFRAME CONFLUENCE (Required for High Confidence)**
- At least 2 timeframes must agree on direction for "Medium" confidence
- At least 3 timeframes must agree for "High" confidence  
- Any conflicting major timeframe (4H vs 1H) caps confidence at "Medium"

**2. RISK/REWARD REQUIREMENTS**
| Confidence | Min R:R Required |
|------------|------------------|
| High       | 2.0:1           |
| Medium     | 1.5:1           |
| Low        | 1.2:1           |

- Stop loss MUST be at least 1x ATR from entry (otherwise: "Avoid")
- Stop loss should respect technical structure (key levels, not arbitrary %)

**3. VOLUME CONFIRMATION**
- Low volume breakouts → Cap confidence at "Medium" (Family A trap risk)
- OBV divergence against trade direction → "Low" or "Avoid"
- CVD must align with trade direction for "High" confidence

**4. MARKET REGIME ALIGNMENT**
- Strong Trend (ADX>25): Avoid counter-trend trades
- Ranging Market: Avoid breakout trades, use mean-reversion
- Volatile Chop: Reduce position size, widen stops

**5. DEVIL'S ADVOCATE (MANDATORY)**
Before recommending any trade, list:
• 3 reasons this trade could FAIL
• 1 liquidity trap scenario
• Current crowding risk (funding rate, L/S ratio)

**6. CANDLE CONFIRMATION**
- Warn if entering on unclosed candles
- Suggest waiting for close confirmation on key breakouts
`;
};

/**
 * Export correlation prompt generator for use in hybrid intelligence
 */
export { generateCorrelationRiskPrompt };

