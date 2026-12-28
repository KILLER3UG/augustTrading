/** Turns the model's words for pattern, market and confidence into the keys the records are counted under. */

import type { ConfidenceKey, FamilyKey, RegimeKey, TradeType } from './types';

/** Looks for whole words, because every name starts with "Family", which has an "a" of its own. */
export const mapFamilyToKey = (family: string): FamilyKey | null => {
    const f = family?.toLowerCase() || '';
    if (f.includes('omega') || f.includes('momentum')) return 'familyOmega';
    if (/\bfamily\s*a\b/.test(f) || f.includes('exhaustion') || f.includes('trap')) return 'familyA';
    if (/\bfamily\s*b\b/.test(f) || f.includes('reversal')) return 'familyB';
    if (/\bfamily\s*c\b/.test(f) || f.includes('continuation')) return 'familyC';
    return null;
};

/** Families A and B trade against the move, C and Omega with it. */
export const mapFamilyToTradeType = (family: string): TradeType => {
    const key = mapFamilyToKey(family);
    if (key === 'familyA' || key === 'familyB') return 'reversal';
    if (key) return 'continuation';
    const f = family?.toLowerCase() || '';
    if (f.includes('break')) return 'breakout';
    if (f.includes('range') || f.includes('ranging')) return 'range';
    return 'unknown';
};

/** Takes the names of TechnicalAnalysisService (strong_trend_up, volatile_chop, ...) and the keys themselves. */
export const mapRegimeToKey = (regime: string): RegimeKey => {
    const r = (regime || '').toLowerCase();
    if (r.includes('trend')) return 'trending';
    if (r === 'ranging' || r.includes('range') || r.includes('consolidat')) return 'ranging';
    if (r.includes('volatile') || r.includes('chop')) return 'volatile';
    if (r.includes('compression')) return 'compression';
    return 'ranging';
};

export const mapConfidenceToKey = (confidence: string): ConfidenceKey => {
    const c = confidence?.toLowerCase() || '';
    return c === 'high' || c === 'medium' ? c : 'low';
};
