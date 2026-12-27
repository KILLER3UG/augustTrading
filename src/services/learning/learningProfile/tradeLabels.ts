/** Reads the coin, pattern, direction and market regime of a logged trade. Old trades miss fields, so each has fallbacks. */

import { LoggedTrade, TradeAnalysis } from '../../../types';

export const UNKNOWN = 'UNKNOWN';

/** Words that some analysis modes put where the pattern goes. They name no pattern. */
const NOT_A_PATTERN = ['pure ai pattern', 'pure ai analysis', 'custom', 'unknown family', 'unknown', 'n/a'];
export const isRealPattern = (pattern: string): boolean => Boolean(pattern) && !NOT_A_PATTERN.includes(pattern.toLowerCase());

const hasAny = (text: string, words: readonly string[]): boolean => words.some(word => text.includes(word));

/** The label of the first row with a word that is in the text. */
const firstMatch = (text: string, rows: readonly (readonly [string, readonly string[]])[]): string | undefined =>
    rows.find(([, words]) => hasAny(text, words))?.[0];

const withoutQuote = (symbol: unknown): string => String(symbol).toUpperCase().replace(/USDT?$/, '');

/** Some model answers name the coin in another field. */
type AnalysisWithOtherNames = TradeAnalysis & { coin?: unknown; asset?: unknown; symbol?: unknown; patternFamily?: unknown };

export const coinLabel = (trade: LoggedTrade): string => {
    const analysis = trade.analysis as AnalysisWithOtherNames | undefined;
    if (!analysis) return UNKNOWN;
    const named = analysis.coinName || analysis.coin || analysis.asset || analysis.symbol;
    if (named) return withoutQuote(named);
    const inEntry = (analysis.entryPoints?.[0]?.description || '').match(/\b([A-Z]{2,10})(USDT?|\/USDT?)?\b/i);
    if (inEntry) return inEntry[1].toUpperCase();
    const inStrategy = analysis.strategy?.match(/\b([A-Z]{2,10})(USDT?|\/USDT?)?\b/);
    return inStrategy ? inStrategy[1] : UNKNOWN;
};

const PATTERN_WORDS = [
    ['Breakout/Continuation', ['breakout', 'continuation']],
    ['Reversal', ['reversal', 'bounce']],
    ['Range/S&R', ['range', 'support', 'resistance']],
    ['Pullback/Retest', ['retest', 'pullback']],
] as const;

export const patternLabel = (trade: LoggedTrade): string => {
    const analysis = trade.analysis as AnalysisWithOtherNames | undefined;
    if (!analysis) return UNKNOWN;
    if (analysis.detectedPatternFamily) {
        const family = analysis.detectedPatternFamily.trim();
        // An empty name counts as a pattern here, so only the listed words are skipped.
        if (!NOT_A_PATTERN.includes(family.toLowerCase())) return family;
    }
    if (analysis.patternFamily) return String(analysis.patternFamily);
    const pattern = analysis.marketConditions?.pattern?.trim();
    if (pattern && pattern.toLowerCase() !== 'unknown') return pattern;
    return firstMatch((analysis.strategy || '').toLowerCase(), PATTERN_WORDS) ?? analysis.activeStrategies?.[0] ?? UNKNOWN;
};

const DIRECTION_WORDS = [
    ['Long', ['long', 'buy', 'bullish']],
    ['Short', ['short', 'sell', 'bearish']],
] as const;

export const directionLabel = (trade: LoggedTrade): string => {
    const analysis = trade.analysis;
    if (!analysis) return UNKNOWN;
    if (analysis.direction && analysis.direction !== 'Neutral') return analysis.direction;
    return firstMatch((analysis.strategy || '').toLowerCase(), DIRECTION_WORDS) ?? (analysis.direction || UNKNOWN);
};

const REGIME_WORDS = [
    ['TRENDING', ['trend', 'continuation', 'breakout']],
    ['RANGING', ['range', 'compression', 'consolidat']],
    ['REVERSAL', ['reversal', 'counter', 'bounce']],
    ['VOLATILE', ['volatil', 'chop']],
] as const;

export const regimeLabel = (trade: LoggedTrade): string => {
    const analysis = trade.analysis;
    if (!analysis) return UNKNOWN;
    if (trade.marketRegime) return trade.marketRegime.toUpperCase();
    const text = `${analysis.marketConditions?.pattern || ''} ${analysis.strategy || ''}`.toLowerCase();
    return firstMatch(text, REGIME_WORDS) ?? UNKNOWN;
};
