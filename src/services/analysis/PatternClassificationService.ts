import type { TradeAnalysis } from '../../types';
import type { HybridDataPacket } from './hybridPacket/types';

/**
 * A: reversal from an extreme. B: change of structure. C: trend continues after a pullback. Omega: breakout with volume.
 */
type PatternFamily = 'Family A' | 'Family B' | 'Family C' | 'Family Omega' | 'Unclassified';

export interface ClassificationResult {
    family: PatternFamily;
    /** 0 to 1. */
    confidence: number;
    scores: {
        familyA: number;
        familyB: number;
        familyC: number;
        familyOmega: number;
    };
    reasoning: string[];
}

/** The part of the packet that is ready before the pattern family is known. */
export type ClassifierInput = Pick<HybridDataPacket, 'indicators' | 'regime' | 'advancedVolume' | 'momentum'>;

const MIN_SCORE = 30;
/** A score that counts as fully confident. */
const FULL_SCORE = 80;

/** Scores each pattern family from the 1h figures and picks the highest, so that the AI model doesn't name one by guess. */
export const classifyPattern = (data: ClassifierInput, analysis?: TradeAnalysis): ClassificationResult => {
    const scores = { familyA: 0, familyB: 0, familyC: 0, familyOmega: 0 };
    const reasoning: string[] = [];

    const hourly = data.indicators['1h'];
    const momentum = data.momentum['1h'];
    const rsi = hourly?.rsi?.rsi14 || 50;
    const volumeRatio = data.advancedVolume.relativeVolume;
    const regime = data.regime.regime;
    const isTrend = regime.includes('trend');

    const isRsiExtreme = rsi > 70 || rsi < 30;
    if (isRsiExtreme) {
        scores.familyA += 30;
        reasoning.push(`RSI Extreme (${rsi.toFixed(0)}) favors Family A`);
    }
    if (momentum.rsiDivergence !== 'none') {
        scores.familyA += 40;
        reasoning.push(`RSI Divergence (${momentum.rsiDivergence}) strongly favors Family A`);
    }
    if (volumeRatio > 1.5 && isRsiExtreme) {
        scores.familyA += 15;
        reasoning.push('Climactic volume at extreme favors Family A');
    }

    if (isTrend) {
        scores.familyC += 25;
        if (analysis?.direction && regime.includes(analysis.direction === 'Long' ? 'up' : 'down')) {
            scores.familyC += 35;
            reasoning.push('Trade aligns with strong regime trend favors Family C');
        }
        if (rsi > 40 && rsi < 60) {
            scores.familyC += 25;
            reasoning.push('Healthy RSI pullback in trend favors Family C');
        }
    }

    if (volumeRatio > 2) {
        scores.familyOmega += 40;
        reasoning.push(`Massive volume (${volumeRatio.toFixed(1)}x) favors Omega Breakout`);
    }
    if (regime === 'compression') scores.familyOmega += 10;
    if (Math.abs(momentum.roc5 || 0) > 2) scores.familyOmega += 20;

    if (regime === 'ranging' || regime === 'volatile_chop') scores.familyB += 40;
    // Momentum, not the swing breaks from `candlePatterns/swingPatterns`, which the model sees too. Below 20% of the 1h ATR
    // the histogram is noise.
    const histogram = Math.abs(hourly?.macd?.histogram || 0);
    if (!regime.includes('strong') && histogram > Math.max((hourly?.atr || 0) * 0.2, 1e-9)) scores.familyB += 30;

    // With equal scores the first one wins.
    const ranked: Array<[PatternFamily, number]> = [
        ['Family A', scores.familyA],
        ['Family C', scores.familyC],
        ['Family Omega', scores.familyOmega],
        ['Family B', scores.familyB],
    ];
    const [family, score] = ranked.reduce((best, next) => (next[1] > best[1] ? next : best));
    if (score < MIN_SCORE) return { family: 'Unclassified', confidence: 0, scores, reasoning };
    return { family, confidence: Math.round(Math.min(1, score / FULL_SCORE) * 100) / 100, scores, reasoning };
};
