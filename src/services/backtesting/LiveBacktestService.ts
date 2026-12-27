/** Finds earlier trades that are like the present setup and works out how they went. The result goes into the prompt. */

import { LoggedTrade, TradeAnalysis } from '../../types';
import { parsePrice } from '../../utils/analysisUtils';
import { nearestTargetPrice } from '../../utils/riskReward';
import { baseOf } from '../../utils/symbol';

// Types

interface BacktestMatch {
    tradeId: string;
    coin: string;
    direction: string;
    pattern: string;
    regime: string;
    outcome: 'WIN' | 'LOSS';
    /** Percent of the margin, with leverage. Null when it isn't known; don't show it as 0. */
    pnlPercent: number | null;
    timestamp: string;
    confidence: string;
}

interface RegimeBreakdown {
    regime: string;
    winRate: number;
    count: number;
    avgPnl: number;
}

// === TRADING SESSION TYPES ===
export type TradingSession = 'Asian' | 'London' | 'New York' | 'Overlap';

interface SessionBreakdown {
    session: TradingSession;
    winRate: number;
    count: number;
    avgPnl: number;
}

export interface LiveBacktestResult {
    matchedTrades: BacktestMatch[];
    totalMatches: number;
    winRate: number;
    avgWinPercent: number;
    avgLossPercent: number;
    expectedValue: number;            // (winRate × avgWin) - (lossRate × avgLoss)
    regimeBreakdown: RegimeBreakdown[];
    patternBreakdown: {
        pattern: string;
        winRate: number;
        count: number;
    }[];
    directionBreakdown: {
        direction: string;
        winRate: number;
        count: number;
    }[];
    warning?: string;                 // If EV is negative or insufficient data
    currentRegimeStats?: RegimeBreakdown;

    // === SESSION PERFORMANCE BREAKDOWN ===
    sessionBreakdown: SessionBreakdown[];
    bestSession?: TradingSession;
    worstSession?: TradingSession;
}

// Limits

const MIN_MATCHES_FOR_STATS = 3;

// Helpers

/**
 * Extract regime from trade (fallback to 'unknown' if not stored)
 */
const normalizeRegime = (regime: string): string => {
    const r = (regime || '').toLowerCase();
    if (r.includes('trend')) return 'trending';
    // "rang" and not "range", because "ranging" doesn't contain "range".
    if (r.includes('rang') || r.includes('consolidat')) return 'ranging';
    if (r === 'volatile' || r.includes('volat') || r.includes('chop')) return 'volatile';
    if (r === 'compression' || r.includes('compression')) return 'compression';
    return 'unknown';
};

const familyKey = (family: string): string | null => {
    const f = (family || '').toLowerCase();
    if (/\bfamily\s*omega\b/.test(f) || f.includes('omega')) return 'omega';
    if (/\bfamily\s*a\b/.test(f) || f.includes('exhaustion') || f.includes('trap')) return 'a';
    if (/\bfamily\s*b\b/.test(f) || f.includes('reversal')) return 'b';
    if (/\bfamily\s*c\b/.test(f) || f.includes('continuation')) return 'c';
    return null;
};

const extractRegime = (trade: LoggedTrade): string => {
    // The stored market state, in the four common names. Older rows have other ones.
    if (trade.marketRegime) return normalizeRegime(trade.marketRegime);

    // Fallback: try to extract from analysis text
    const pattern = trade.analysis?.marketConditions?.pattern?.toLowerCase() || '';
    return normalizeRegime(pattern);
};

/** The session by UTC hour: Asia 21–8, London 8–13, London and New York 13–17, New York 17–21. */
const getSessionFromTimestamp = (timestamp: string): TradingSession => {
    const hour = new Date(timestamp).getUTCHours();

    if (hour >= 0 && hour < 8) return 'Asian';
    if (hour >= 8 && hour < 13) return 'London';
    if (hour >= 13 && hour < 17) return 'Overlap';
    if (hour >= 17 && hour < 21) return 'New York';
    return 'Asian'; // 21:00-23:59 is late Asian
};

/**
 * Calculate similarity score between current analysis and historical trade
 */
const calculateSimilarity = (
    current: TradeAnalysis,
    historical: LoggedTrade,
    currentRegime?: string
): number => {
    let score = 0;
    // How many things match. The same coin alone doesn't make a trade similar.
    let matchedDimensions = 0;
    const historicalAnalysis = historical.analysis;

    if (!historicalAnalysis) return 0;

    // Same coin: +40 points
    if (current.coinName && historicalAnalysis.coinName) {
        if (current.coinName.toUpperCase() === historicalAnalysis.coinName.toUpperCase()) {
            score += 40;
            matchedDimensions++;
        } else {
            // The same coin with another quote currency also counts.
            const currentBase = baseOf(current.coinName);
            const historicalBase = baseOf(historicalAnalysis.coinName);
            if (currentBase === historicalBase) {
                score += 15;
                matchedDimensions++;
            }
        }
    }

    // Same direction: +30 points
    if (current.direction === historicalAnalysis.direction) {
        score += 30;
        matchedDimensions++;
    }

    // Same pattern family: +20 points
    if (current.detectedPatternFamily && historicalAnalysis.detectedPatternFamily) {
        const currentFamily = current.detectedPatternFamily.toLowerCase();
        const historicalFamily = historicalAnalysis.detectedPatternFamily.toLowerCase();

        if (currentFamily === historicalFamily) {
            score += 20;
            matchedDimensions++;
        } else {
            const cf = familyKey(currentFamily);
            const hf = familyKey(historicalFamily);
            if (cf && cf === hf) {
                score += 15;
                matchedDimensions++;
            }
        }
    }

    // Same regime: +10 points
    if (currentRegime) {
        const historicalRegime = extractRegime(historical);
        if (normalizeRegime(currentRegime) === normalizeRegime(historicalRegime) && normalizeRegime(currentRegime) !== 'unknown') {
            score += 10;
            matchedDimensions++;
        }
    }

    // At least two things must match.
    return matchedDimensions >= 2 ? score : 0;
};

/**
 * Profit in percent of the margin, with leverage. Null when it can't be worked out; the trade still counts for the win
 * rate.
 */
const calculatePnlPercent = (trade: LoggedTrade): number | null => {
    // The autopilot's value comes from the real exit.
    if (typeof trade.pnlPercent === 'number' && isFinite(trade.pnlPercent)) {
        return trade.pnlPercent;
    }

    if (trade.pnlAmount && trade.investmentAmount && trade.investmentAmount > 0) {
        return (trade.pnlAmount / trade.investmentAmount) * 100;
    }

    // From the levels: the move of the price times the leverage.
    const leverage = Number.isFinite(trade.leverage) && (trade.leverage ?? 0) > 0
        ? (trade.leverage as number)
        : 1;
    const analysis = trade.analysis;
    if (!analysis) return null;

    const entry = parsePrice(analysis.entryPoints?.[0]?.price || '') || 0;
    const sl = parsePrice(analysis.stopLoss || '') || 0;
    // The corrected exit if there is one, else the nearest target.
    const corrected = parsePrice(trade.correctedTakeProfit || '');
    const tp = Number.isFinite(corrected) && corrected > 0
        ? corrected
        : (nearestTargetPrice(entry, (analysis.takeProfit ?? []).map(t => parsePrice(t?.price ?? ''))) ?? 0);

    if (entry > 0) {
        const dirSign = analysis.direction === 'Long' ? 1 : -1;
        if (trade.outcome === 'WIN' && tp > 0) {
            return ((tp - entry) / entry) * 100 * dirSign * leverage;
        } else if (trade.outcome === 'LOSS' && sl > 0) {
            return ((sl - entry) / entry) * 100 * dirSign * leverage;
        }
    }

    return null;
};

/** The numbers for one group. The win rate counts all trades, the average only those with a known profit. */
const summarizeRows = (
    rows: { outcome: 'WIN' | 'LOSS'; pnl: number | null }[]
): { winRate: number; count: number; avgPnl: number } => {
    const wins = rows.filter(r => r.outcome === 'WIN');
    const pnls = rows.filter(r => r.pnl !== null).map(r => r.pnl as number);
    return {
        winRate: rows.length > 0 ? (wins.length / rows.length) * 100 : 0,
        count: rows.length,
        avgPnl: pnls.length > 0 ? pnls.reduce((sum, p) => sum + p, 0) / pnls.length : 0
    };
};

// For other files

/**
 * Finds similar trades. With `asOfMs` only trades written down before that time count. Such a trade may still have been
 * closed after it, so leave some distance.
 */
export const backtestSimilarSetups = (
    currentAnalysis: TradeAnalysis,
    tradeLog: LoggedTrade[],
    /** Free text is fine: it is matched through normalizeRegime. */
    currentRegime?: string,
    options?: { asOfMs?: number }
): LiveBacktestResult => {
    const asOfMs = options?.asOfMs;
    // Filter to completed trades (and, under a cutoff, trades logged by it)
    const completedTrades = tradeLog.filter(t =>
        (t.outcome === 'WIN' || t.outcome === 'LOSS')
        && (asOfMs === undefined || (Date.parse(t.timestamp) <= asOfMs))
    );

    // Score each trade by similarity
    const scoredTrades = completedTrades.map(trade => ({
        trade,
        similarity: calculateSimilarity(currentAnalysis, trade, currentRegime)
    }));

    // Filter to trades with minimum similarity
    const matchingTrades = scoredTrades
        .filter(s => s.similarity >= 30)
        .sort((a, b) => b.similarity - a.similarity);

    // Trades without a known profit count for the win rate only.
    const withPnl = matchingTrades.map(({ trade, similarity }) => ({
        trade,
        similarity,
        pnl: calculatePnlPercent(trade)
    }));
    const matches: BacktestMatch[] = withPnl.map(({ trade, pnl }) => ({
        tradeId: trade.id,
        coin: trade.analysis?.coinName || 'Unknown',
        direction: trade.analysis?.direction || 'Unknown',
        pattern: trade.analysis?.detectedPatternFamily || trade.analysis?.marketConditions?.pattern || 'Unknown',
        regime: extractRegime(trade),
        outcome: trade.outcome as 'WIN' | 'LOSS',
        // Null means not measured.
        pnlPercent: pnl,
        timestamp: trade.timestamp,
        confidence: trade.analysis?.confidence || 'Unknown'
    }));

    // Calculate statistics
    const totalMatches = matches.length;
    const wins = matches.filter(m => m.outcome === 'WIN');

    const winRate = totalMatches > 0 ? (wins.length / totalMatches) * 100 : 0;
    const winPnls = withPnl.filter(x => x.trade.outcome === 'WIN' && x.pnl !== null).map(x => x.pnl as number);
    const lossPnls = withPnl.filter(x => x.trade.outcome === 'LOSS' && x.pnl !== null).map(x => x.pnl as number);
    const avgWinPercent = winPnls.length > 0
        ? winPnls.reduce((sum, p) => sum + p, 0) / winPnls.length
        : 0;
    const avgLossPercent = lossPnls.length > 0
        ? Math.abs(lossPnls.reduce((sum, p) => sum + p, 0) / lossPnls.length)
        : 0;
    // How many matches had NO real PnL evidence — drives an honest warning.
    const missingPnlCount = withPnl.filter(x => x.pnl === null).length;

    // Expected Value
    const expectedValue = calculateExpectedValue(winRate / 100, avgWinPercent, avgLossPercent);

    // By market state, with known profits only.
    const regimeRows = withPnl.map(x => ({
        regime: extractRegime(x.trade),
        outcome: x.trade.outcome as 'WIN' | 'LOSS',
        pnl: x.pnl
    }));
    const regimes = [...new Set(regimeRows.map(r => r.regime))];
    const regimeBreakdown: RegimeBreakdown[] = regimes.map(regime => ({
        regime,
        ...summarizeRows(regimeRows.filter(r => r.regime === regime))
    }));

    // Pattern breakdown
    const patterns = [...new Set(matches.map(m => m.pattern))];
    const patternBreakdown = patterns.map(pattern => {
        const { winRate, count } = summarizeRows(
            matches.filter(m => m.pattern === pattern).map(m => ({ outcome: m.outcome, pnl: m.pnlPercent }))
        );
        return { pattern, winRate, count };
    });

    // Direction breakdown
    const directions = ['Long', 'Short'];
    const directionBreakdown = directions.map(direction => {
        const { winRate, count } = summarizeRows(
            matches.filter(m => m.direction === direction).map(m => ({ outcome: m.outcome, pnl: m.pnlPercent }))
        );
        return { direction, winRate, count };
    }).filter(d => d.count > 0);

    // The numbers for the present market state, in the same names.
    const currentRegimeStats = currentRegime
        ? regimeBreakdown.find(r => r.regime === normalizeRegime(currentRegime))
        : undefined;

    // === SESSION BREAKDOWN ===
    const allSessions: TradingSession[] = ['Asian', 'London', 'Overlap', 'New York'];
    const sessionBreakdown: SessionBreakdown[] = allSessions.map(session => ({
        session,
        ...summarizeRows(
            withPnl
                .filter(x => getSessionFromTimestamp(x.trade.timestamp) === session)
                .map(x => ({ outcome: x.trade.outcome as 'WIN' | 'LOSS', pnl: x.pnl }))
        )
    })).filter(s => s.count > 0);

    // Find best and worst sessions (minimum 2 trades for significance)
    const significantSessions = sessionBreakdown.filter(s => s.count >= 2);
    const bestSession = significantSessions.length > 0
        ? significantSessions.reduce((best, s) => s.winRate > best.winRate ? s : best).session
        : undefined;
    const worstSession = significantSessions.length > 0
        ? significantSessions.reduce((worst, s) => s.winRate < worst.winRate ? s : worst).session
        : undefined;

    // Warnings
    let warning: string | undefined;
    if (totalMatches < MIN_MATCHES_FOR_STATS) {
        warning = ` Insufficient historical data (${totalMatches} matches). Results may not be statistically significant.`;
    } else if (winPnls.length + lossPnls.length === 0) {
        warning = ` No recorded PnL magnitudes for the matched trades — win rate is real but avg win/loss/EV are not measurable.`;
    } else if (missingPnlCount > 0 && missingPnlCount >= totalMatches / 2) {
        warning = ` PnL magnitudes missing for ${missingPnlCount}/${totalMatches} matches — avg win/loss/EV are computed from the measurable subset only.`;
    } else if (expectedValue < 0) {
        warning = ` NEGATIVE EXPECTED VALUE (${expectedValue.toFixed(2)}%). This setup type has historically lost money.`;
    } else if (winRate < 40) {
        warning = ` Low historical win rate (${winRate.toFixed(1)}%). Consider reducing position size.`;
    }

    return {
        matchedTrades: matches.slice(0, 10), // Limit to 10 for UI
        totalMatches,
        winRate: Math.round(winRate * 10) / 10,
        avgWinPercent: Math.round(avgWinPercent * 100) / 100,
        avgLossPercent: Math.round(avgLossPercent * 100) / 100,
        expectedValue: Math.round(expectedValue * 100) / 100,
        regimeBreakdown,
        patternBreakdown,
        directionBreakdown,
        warning,
        currentRegimeStats,
        // Session breakdown
        sessionBreakdown,
        bestSession,
        worstSession
    };
};

/**
 * Calculate expected value
 */
const calculateExpectedValue = (
    winRate: number,      // As decimal (0-1)
    avgWin: number,       // Percentage
    avgLoss: number       // Percentage (positive number)
): number => {
    const lossRate = 1 - winRate;
    return (winRate * avgWin) - (lossRate * avgLoss);
};

/**
 * Generate summary for UI display
 */
