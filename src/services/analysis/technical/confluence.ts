/** How far the timeframes agree on a direction. */
import { clamp100 } from '../../../utils/math';
import type { ConfluenceResult, TechnicalIndicators } from './types';

export const calculateConfluenceScore = (
    indicators: { [timeframe: string]: TechnicalIndicators }
): ConfluenceResult => {
    const timeframes = Object.keys(indicators);
    const alignment: string[] = [];
    const conflicts: string[] = [];

    let bullishPoints = 0;
    let bearishPoints = 0;
    const maxPoints = timeframes.length * 6;
    // Which timeframes voted each way: agreement across several counts for more than within one.
    const tfBullish = new Set<string>();
    const tfBearish = new Set<string>();

    for (const tf of timeframes) {
        const ind = indicators[tf];
        if (!ind) continue;
        const bullBefore = bullishPoints;
        const bearBefore = bearishPoints;

        if (ind.rsi.rsi14 > 50 && ind.rsi.rsi14 < 70) {
            bullishPoints++;
            alignment.push(`${tf} RSI bullish (${ind.rsi.rsi14.toFixed(1)})`);
        } else if (ind.rsi.rsi14 < 50 && ind.rsi.rsi14 > 30) {
            bearishPoints++;
            alignment.push(`${tf} RSI bearish (${ind.rsi.rsi14.toFixed(1)})`);
        } else if (ind.rsi.rsi14 >= 70) {
            conflicts.push(`${tf} RSI overbought (${ind.rsi.rsi14.toFixed(1)})`);
        } else if (ind.rsi.rsi14 <= 30) {
            conflicts.push(`${tf} RSI oversold (${ind.rsi.rsi14.toFixed(1)})`);
        }

        if (ind.macd.histogram > 0 && ind.macd.trend === 'bullish') {
            bullishPoints++;
            alignment.push(`${tf} MACD bullish`);
        } else if (ind.macd.histogram < 0 && ind.macd.trend === 'bearish') {
            bearishPoints++;
            alignment.push(`${tf} MACD bearish`);
        }

        // The averages count double.
        const price = ind.currentPrice;
        const emaBullish = price > ind.ema.ema20 && price > ind.ema.ema50;
        const emaBearish = price < ind.ema.ema20 && price < ind.ema.ema50;

        if (emaBullish) {
            bullishPoints += 2;
            alignment.push(`${tf} Price above EMA20/50`);
        } else if (emaBearish) {
            bearishPoints += 2;
            alignment.push(`${tf} Price below EMA20/50`);
        } else {
            conflicts.push(`${tf} Mixed EMA signals`);
        }

        if (ind.stochastic.k > ind.stochastic.d && ind.stochastic.k < 80) {
            bullishPoints++;
            alignment.push(`${tf} Stoch bullish cross`);
        } else if (ind.stochastic.k < ind.stochastic.d && ind.stochastic.k > 20) {
            bearishPoints++;
            alignment.push(`${tf} Stoch bearish cross`);
        }

        // From 0-100 to 0-1.
        const percentB = ind.bollingerBands.percentB / 100;
        if (percentB > 0.5 && percentB < 0.9) {
            bullishPoints++;
            alignment.push(`${tf} BB upper half`);
        } else if (percentB < 0.5 && percentB > 0.1) {
            bearishPoints++;
            alignment.push(`${tf} BB lower half`);
        }

        if (bullishPoints > bullBefore) tfBullish.add(tf);
        if (bearishPoints > bearBefore) tfBearish.add(tf);
    }

    const totalPoints = bullishPoints + bearishPoints;
    let direction: 'bullish' | 'bearish' | 'neutral' = 'neutral';
    let score = 50;
    let agreeingTimeframes = 0;

    if (totalPoints > 0) {
        const bullishRatio = bullishPoints / totalPoints;
        if (bullishRatio > 0.6) {
            direction = 'bullish';
        } else if (bullishRatio < 0.4) {
            direction = 'bearish';
        } else {
            direction = 'neutral';
        }

        if (direction !== 'neutral') {
            // One signal on one timeframe agrees with itself perfectly, so purity alone would score 100.
            const purity = Math.abs(bullishRatio - 0.5) * 2;
            agreeingTimeframes = direction === 'bullish' ? tfBullish.size : tfBearish.size;
            const breadth = timeframes.length > 0 ? agreeingTimeframes / timeframes.length : 0;
            // Half of the possible points counts as full, because a clean trend rarely sets off every indicator.
            const coverage = maxPoints > 0 ? Math.min(1, (totalPoints / maxPoints) * 2) : 0;
            // The 0.3 keeps a single timeframe visible without letting it reach 'strong'.
            const composite = purity * (0.3 + 0.7 * breadth) * (0.5 + 0.5 * coverage);
            const magnitude = Math.round(composite * 50);
            score = direction === 'bullish' ? 50 + magnitude : 50 - magnitude;
        }
    }

    score = clamp100(score);

    // 'strong' always needs two timeframes. ProbabilityEngine raises its odds on that word.
    const strength: 'strong' | 'moderate' | 'weak' =
        (agreeingTimeframes >= 2 && (score >= 75 || score <= 25)) ? 'strong' :
            score >= 60 || score <= 40 ? 'moderate' : 'weak';

    return {
        score,
        direction,
        strength,
        alignment: alignment.slice(0, 8),
        conflicts: conflicts.slice(0, 4)
    };
};
