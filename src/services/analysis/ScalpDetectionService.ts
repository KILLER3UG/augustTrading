/**
 * ScalpDetectionService - Auto-detection of scalp vs swing trades
 * 
 * Features:
 * - Auto-detects trade type based on SL%, strategy keywords, and validity window
 * - Segments performance statistics by trade type
 */

import { TradeAnalysis, LoggedTrade, TradeOutcome } from '../../types';

// ============================================================================
// TYPES
// ============================================================================

export type TradeType = 'scalp' | 'swing';

export interface ScalpDetectionResult {
    detectedType: TradeType;
    confidence: 'high' | 'medium' | 'low';
    reasons: string[];
    suggestedValidityMinutes: number;
}

// ============================================================================
// DETECTION THRESHOLDS
// ============================================================================

const SCALP_THRESHOLDS = {
    // SL percentage threshold - below this is considered scalp
    maxSlPercentage: 1.0,

    // Validity window threshold - below this is considered scalp
    maxValidityMinutes: 30,

    // Strategy keywords that indicate scalp
    scalpKeywords: ['scalp', 'quick', 'fast', 'micro', '1m', '5m', 'momentum'],

    // Strategy keywords that indicate swing
    swingKeywords: ['swing', 'position', 'macro', 'daily', '4h', '1d', 'weekly']
};

// ============================================================================
// DETECTION FUNCTIONS
// ============================================================================

/**
 * Auto-detects whether a trade is a scalp or swing based on multiple factors.
 * Returns detection result with confidence and reasons.
 */
export const detectTradeType = (analysis: TradeAnalysis): ScalpDetectionResult => {
    const reasons: string[] = [];
    let scalpScore = 0;
    let swingScore = 0;

    // Factor 1: SL Percentage. stopLossPercentage is stored signed ("-1.5%"
    // — a loss); abs() it or every trade scores scalp (negative ≤ 1.0 is
    // always true) and the swing branch below becomes unreachable.
    if (analysis.stopLossPercentage) {
        const slPercent = Math.abs(parseFloat(analysis.stopLossPercentage.replace(/[^0-9.-]/g, '')));
        if (!isNaN(slPercent)) {
            if (slPercent <= SCALP_THRESHOLDS.maxSlPercentage) {
                scalpScore += 3;
                reasons.push(`Tight SL (${slPercent}% ≤ ${SCALP_THRESHOLDS.maxSlPercentage}%)`);
            } else if (slPercent > 2.0) {
                swingScore += 2;
                reasons.push(`Wide SL (${slPercent}% > 2%)`);
            }
        }
    }

    // Factor 2: Validity Duration
    if (analysis.validityDurationMinutes !== undefined) {
        if (analysis.validityDurationMinutes <= SCALP_THRESHOLDS.maxValidityMinutes) {
            scalpScore += 2;
            reasons.push(`Short validity (${analysis.validityDurationMinutes}min)`);
        } else if (analysis.validityDurationMinutes > 120) {
            swingScore += 2;
            reasons.push(`Long validity (${analysis.validityDurationMinutes}min)`);
        }
    }

    // Factor 3: Strategy Keywords
    const strategyLower = (analysis.strategy || '').toLowerCase();

    for (const keyword of SCALP_THRESHOLDS.scalpKeywords) {
        if (strategyLower.includes(keyword)) {
            scalpScore += 2;
            reasons.push(`Strategy contains "${keyword}"`);
            break;
        }
    }

    for (const keyword of SCALP_THRESHOLDS.swingKeywords) {
        if (strategyLower.includes(keyword)) {
            swingScore += 2;
            reasons.push(`Strategy contains "${keyword}"`);
            break;
        }
    }

    // Factor 4: Pattern timeframe (if available)
    if (analysis.detectedPatterns && analysis.detectedPatterns.length > 0) {
        const timeframes = analysis.detectedPatterns.map(p => p.timeframe.toLowerCase());
        if (timeframes.some(tf => ['1m', '5m', '15m'].includes(tf))) {
            scalpScore += 1;
            reasons.push('Pattern on short timeframe');
        }
        if (timeframes.some(tf => ['4h', '1d', 'daily', 'weekly'].includes(tf))) {
            swingScore += 1;
            reasons.push('Pattern on higher timeframe');
        }
    }

    // Determine result
    const detectedType: TradeType = scalpScore > swingScore ? 'scalp' : 'swing';
    const scoreDiff = Math.abs(scalpScore - swingScore);
    const confidence: 'high' | 'medium' | 'low' =
        scoreDiff >= 3 ? 'high' :
            scoreDiff >= 1 ? 'medium' : 'low';

    // Suggested validity based on type
    const suggestedValidityMinutes = detectedType === 'scalp' ? 20 : 330;

    return {
        detectedType,
        confidence,
        reasons,
        suggestedValidityMinutes
    };
};


// ============================================================================
// STATISTICS FUNCTIONS
// ============================================================================

/**
 * Calculates performance statistics segmented by trade type.
 */
export const getTradeTypeStats = (trades: LoggedTrade[]): {
    scalp: { wins: number; losses: number; winRate: number; avgPnL: number };
    swing: { wins: number; losses: number; winRate: number; avgPnL: number };
} => {
    const scalpTrades = trades.filter(t =>
        t.tradeType === 'scalp' || t.analysis.tradeType === 'scalp'
    );
    const swingTrades = trades.filter(t =>
        t.tradeType === 'swing' || t.analysis.tradeType === 'swing' ||
        (!t.tradeType && !t.analysis.tradeType) // Default to swing for legacy trades
    );

    const calcStats = (tradeList: LoggedTrade[]) => {
        const wins = tradeList.filter(t => t.outcome === TradeOutcome.WIN).length;
        const losses = tradeList.filter(t => t.outcome === TradeOutcome.LOSS).length;
        const total = wins + losses;
        const winRate = total > 0 ? (wins / total) * 100 : 0;

        const pnlSum = tradeList.reduce((sum, t) => sum + (t.pnlAmount || 0), 0);
        const avgPnL = total > 0 ? pnlSum / total : 0;

        return { wins, losses, winRate, avgPnL };
    };

    return {
        scalp: calcStats(scalpTrades),
        swing: calcStats(swingTrades)
    };
};

/**
 * Label only — the version the pipeline is allowed to call.
 *
 * `applyTradeTypeToAnalysis` below also fills a missing
 * `validityDurationMinutes`, and that field is what
 * `OutcomeAutopilotService` expires a setup from. Running it over every verdict
 * would hand an expiry window to runs that never had one, i.e. quietly widen
 * autopilot while looking like a journal label. The filter needs the label, so
 * this writes the label and nothing else — and it leaves a type that is already
 * stated (manual or otherwise) alone.
 */
export const withDetectedTradeType = (analysis: TradeAnalysis): TradeAnalysis => {
    if (!analysis || analysis.tradeType) return analysis;
    return { ...analysis, tradeType: detectTradeType(analysis).detectedType };
};

/**
 * Applies auto-detected trade type to an analysis if not already set.
 * Respects manual overrides.
 */
export const applyTradeTypeToAnalysis = (analysis: TradeAnalysis): TradeAnalysis => {
    // Skip if manually overridden
    if (analysis.tradeTypeManualOverride && analysis.tradeType) {
        return analysis;
    }

    const detection = detectTradeType(analysis);

    return {
        ...analysis,
        tradeType: detection.detectedType,
        // Update validity if not already set
        validityDurationMinutes: analysis.validityDurationMinutes ?? detection.suggestedValidityMinutes
    };
};
