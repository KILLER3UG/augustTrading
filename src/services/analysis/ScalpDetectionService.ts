import type { TradeAnalysis } from '../../types';

export type TradeType = 'scalp' | 'swing';

const SCALP_WORDS = ['scalp', 'quick', 'fast', 'micro', '1m', '5m', 'momentum'];
const SWING_WORDS = ['swing', 'position', 'macro', 'daily', '4h', '1d', 'weekly'];
const SCALP_TIMEFRAMES = ['1m', '5m', '15m'];
const SWING_TIMEFRAMES = ['4h', '1d', 'daily', 'weekly'];

/** Points for a scalp against points for a swing: stop distance, how long the plan is valid, its wording and its patterns. */
const detectTradeType = (analysis: TradeAnalysis): TradeType => {
    let scalp = 0;
    let swing = 0;

    if (analysis.stopLossPercentage) {
        // Stored with a minus sign, such as "-1.5%".
        const stopPercent = Math.abs(parseFloat(analysis.stopLossPercentage.replace(/[^0-9.-]/g, '')));
        if (stopPercent <= 1) scalp += 3;
        else if (stopPercent > 2) swing += 2;
    }

    const validMinutes = analysis.validityDurationMinutes;
    if (validMinutes !== undefined) {
        if (validMinutes <= 30) scalp += 2;
        else if (validMinutes > 120) swing += 2;
    }

    const strategy = (analysis.strategy || '').toLowerCase();
    if (SCALP_WORDS.some(word => strategy.includes(word))) scalp += 2;
    if (SWING_WORDS.some(word => strategy.includes(word))) swing += 2;

    const timeframes = (analysis.detectedPatterns ?? []).map(pattern => pattern.timeframe.toLowerCase());
    if (timeframes.some(timeframe => SCALP_TIMEFRAMES.includes(timeframe))) scalp += 1;
    if (timeframes.some(timeframe => SWING_TIMEFRAMES.includes(timeframe))) swing += 1;

    return scalp > swing ? 'scalp' : 'swing';
};

/** Labels a trade as scalp or swing, unless it has a label. It sets nothing else: a validity time would make the plan expire. */
export const withDetectedTradeType = (analysis: TradeAnalysis): TradeAnalysis => {
    if (!analysis || analysis.tradeType) return analysis;
    return { ...analysis, tradeType: detectTradeType(analysis) };
};
