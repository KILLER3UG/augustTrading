/** Finds the past trades that look most like a new setup. */

import type { LoggedTrade } from '../../../types';
import { familiesRelate } from '../../../utils/patternMatch';
import { baseOf } from '../../../utils/symbol';

type Regime = 'trending' | 'ranging' | 'volatile' | 'compression';

export interface Setup {
    coin?: string;
    direction?: 'Long' | 'Short' | 'Neutral';
    pattern?: string;
    /** `Family A`, `B`, `C` or `Omega`. */
    family?: string;
    regime?: Regime;
}

interface SimilarTrade {
    coin: string;
    direction: 'Long' | 'Short' | 'Neutral';
    outcome: LoggedTrade['outcome'];
    /** 0–100. Lower for an old trade. */
    similarity: number;
    lesson: string;
}

const POINTS = { coin: 30, family: 25, pattern: 20, regime: 20, direction: 15, recent: 10 };
const RELATED_REGIME: Record<Regime, Regime> = {
    trending: 'volatile',
    volatile: 'trending',
    ranging: 'compression',
    compression: 'ranging',
};
const MIN_SIMILARITY = 20;
const MAX_TRADES = 3;
const DAY_MS = 86_400_000;
/** Of the age weight `e^(-days / 120)`. */
const AGE_WEIGHT_DAYS = 120;

const sameText = (a: string | undefined, b: string | undefined): boolean =>
    !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** How alike a setup and a past trade are, 0–100. Something that either of them does not say earns no points. */
export const similarityOf = (setup: Setup, { analysis, marketRegime, timestamp }: LoggedTrade): number => {
    let score = 0;
    if (setup.coin && analysis?.coinName && baseOf(setup.coin) === baseOf(analysis.coinName)) score += POINTS.coin;
    if (setup.family && analysis?.detectedPatternFamily && familiesRelate(setup.family, analysis.detectedPatternFamily)) {
        score += POINTS.family;
    }
    const pattern = analysis?.marketConditions?.pattern;
    if (sameText(setup.pattern, pattern)) score += POINTS.pattern;
    else if (setup.pattern && pattern && familiesRelate(setup.pattern, pattern)) score += POINTS.pattern * 0.5;

    if (setup.regime && setup.regime === marketRegime) score += POINTS.regime;
    else if (setup.regime && RELATED_REGIME[setup.regime] === marketRegime) score += POINTS.regime * 0.4;

    if (setup.direction !== 'Neutral' && sameText(setup.direction, analysis?.direction)) score += POINTS.direction;

    const days = (Date.now() - new Date(timestamp).getTime()) / DAY_MS;
    if (days <= 30) score += POINTS.recent;
    else if (days <= 60) score += POINTS.recent * 0.5;
    return Math.min(100, score);
};

const LESSON_MARKERS = [
    /key lesson[:\s]+([^.]+\.)/i,
    /lesson[:\s]+([^.]+\.)/i,
    /takeaway[:\s]+([^.]+\.)/i,
    /next time[:\s,]+([^.]+\.)/i,
    /should have[:\s]+([^.]+\.)/i,
    /mistake was[:\s]+([^.]+\.)/i,
];

/** The lesson named in a trade review, or else its first sentence of some length. */
const lessonIn = (review: string | undefined): string => {
    if (!review || review.length < 20) return 'No lesson available';
    const named = LESSON_MARKERS.map(marker => review.match(marker)?.[1]).find(Boolean);
    const sentence = named ?? review.split(/[.!?]+/).find(s => s.trim().length > 20);
    return sentence?.trim().slice(0, 150) || 'Review full post-mortem for insights';
};

/** From 1 for a new trade towards 0 for an old one. */
const ageWeight = (timestamp: string, now: number): number => {
    const time = Date.parse(timestamp);
    return Number.isFinite(time) ? Math.exp(-Math.max(0, now - time) / DAY_MS / AGE_WEIGHT_DAYS) : 1;
};

/**
 * The closed trades most like this setup, best first. Give `asOf` (ms) when replaying the past: later trades are left out.
 * Age lowers the number that is shown, not the order.
 */
export const findSimilarTrades = (setup: Setup, trades: LoggedTrade[], asOf?: number): SimilarTrade[] =>
    trades
        .filter(t => t.outcome && t.outcome !== 'PENDING' && t.analysis && (asOf === undefined || Date.parse(t.timestamp) <= asOf))
        .map(trade => ({ trade, similarity: similarityOf(setup, trade) }))
        .filter(({ similarity }) => similarity > MIN_SIMILARITY)
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, MAX_TRADES)
        .map(({ trade: { analysis, outcome, postMortem, timestamp }, similarity }) => ({
            coin: analysis?.coinName || 'Unknown',
            direction: analysis?.direction === 'Long' || analysis?.direction === 'Short' ? analysis.direction : 'Neutral',
            outcome,
            similarity: Math.round(similarity * ageWeight(timestamp, asOf ?? Date.now())),
            lesson: lessonIn(postMortem),
        }));
