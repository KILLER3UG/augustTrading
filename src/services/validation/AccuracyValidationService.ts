/**
 * AccuracyValidationService
 * Central validation layer for enhancing trading analysis accuracy
 * 
 * Provides:
 * - Risk/Reward validation with ATR-based stops (`validateRiskReward`, read by
 *   `services/trade/proposalGate.ts`)
 * - The validation prompt injection and correlation-risk prompt the analysis
 *   prompt carries
 */

import { firstTargetDistance, plannedRiskRewardSigned } from '../../utils/riskReward';
import { MIN_RATIO_BY_CONFIDENCE } from './ValidationConstants';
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

