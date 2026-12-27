import { TradeAnalysis } from '../types';
import { parseTradeAnalysis } from '../schemas/tradeAnalysis';
import { plannedRiskReward } from './riskReward';
import { clipNote } from './harnessMarks';
import { probabilityToConfidence } from './confidenceLadder';
import { parsePrice } from './parsePrice';
import { isRecord } from './isRecord';
export { parsePrice };

export { cleanPriceField } from './sanitizers';

/** Rows without header names read as a list of names and values. */

/** Turns what the AI model wrote into a valid analysis. It never fails: unreadable input gives safe defaults. */
export const sanitizeTradeAnalysis = (raw: unknown): TradeAnalysis => parseTradeAnalysis(raw);

/** The analysis as a trade plan in markdown, for when the model's own text is missing or unreadable. */

/**
 * The sections below the plan that August adds: setup quality, record, checks, similar trades and age of the data. A
 * section without data is left out.
 */

/** Turns a raw plan in JSON into readable lines. */
export const formatAnalysisForDisplay = (analysis: unknown): string => {
    if (!isRecord(analysis)) return '';
    const parts: string[] = [];
    if (analysis.coinName) parts.push(`**Coin:** ${analysis.coinName}`);
    if (analysis.direction) parts.push(`**Direction:** ${analysis.direction}`);
    const entries = Array.isArray(analysis.entryPoints)
        ? analysis.entryPoints.map((e: unknown) => isRecord(e) ? e.price : undefined).filter(Boolean).join(', ')
        : '';
    if (entries) parts.push(`**Entry:** ${entries}`);
    if (analysis.stopLoss) parts.push(`**Stop Loss:** ${analysis.stopLoss}`);
    const tps = Array.isArray(analysis.takeProfit)
        ? analysis.takeProfit.map((t: unknown) => isRecord(t) ? t.price : undefined).filter(Boolean).join(', ')
        : '';
    if (tps) parts.push(`**Take Profit:** ${tps}`);
    if (typeof analysis.probability === 'number' && !isNaN(analysis.probability)) {
        parts.push(`**Probability:** ${analysis.probability}%`);
    }
    if (analysis.confidence) parts.push(`**Confidence:** ${analysis.confidence}`);
    if (analysis.strategy) parts.push(`**Strategy:** ${analysis.strategy}`);
    const keyLevels = analysis.keyLevels;
    if (isRecord(keyLevels)) {
        const sup = Array.isArray(keyLevels.support) ? keyLevels.support.join(', ') : '';
        const res = Array.isArray(keyLevels.resistance) ? keyLevels.resistance.join(', ') : '';
        if (sup || res) parts.push(`**Key Levels:** Support ${sup || '—'} | Resistance ${res || '—'}`);
    }
    return parts.join('\n');
};

export const signalDirectionLabel = (direction?: string, confidence?: string): string => {
    if (confidence === 'Avoid' || direction === 'Neutral' || direction === 'Avoid') return 'No trade';
    if (direction === 'Long') return 'Buy';
    if (direction === 'Short') return 'Sell';
    return direction || 'Neutral';
};

export const explainNoTrade = (analysis: { direction?: string; confidence?: string; riskVeto?: string; validationWarnings?: string[] }): string => {
    if (analysis.confidence === 'Avoid') {
        const extra = (analysis.riskVeto || analysis.validationWarnings?.find(Boolean) || '').trim();
        return extra
            ? `Skip this setup. Avoid means do not enter — ${extra}`
            : 'Skip this setup. Avoid means there is no trade to take; autopilot will not watch for a win or loss.';
    }
    return 'Skip this setup. Neutral means no directional edge; autopilot will not watch for a win or loss.';
};

/** Percent of the margin that a move from the entry to a level makes. */
export const leveragedMovePercent = (
    entryPrice: string | undefined,
    levelPrice: string | undefined,
    leverage: number,
    kind: 'loss' | 'gain',
): string => {
    const entry = parsePrice(entryPrice || '');
    const level = parsePrice(levelPrice || '');
    if (!Number.isFinite(entry) || !Number.isFinite(level) || entry <= 0 || !(leverage > 0)) return '';
    const pct = (Math.abs(entry - level) / entry) * leverage * 100;
    const body = `${pct.toFixed(1)}%`;
    return kind === 'loss' ? `-${body}` : `+${body}`;
};

export const recalculateAnalysisMetrics = (analysis: TradeAnalysis, leverage: number): TradeAnalysis => {
    if (!analysis) return sanitizeTradeAnalysis(null);

    // A copy, not a new parse. Parsing would drop the fields that August added, such as the position size, and raise a
    // confidence that was lowered on purpose.
    const newAnalysis = JSON.parse(JSON.stringify(analysis)) as TradeAnalysis;
    // An old saved row may miss a list. Then there is nothing to work out, but it must not fail.
    if (!Array.isArray(newAnalysis.entryPoints)) newAnalysis.entryPoints = [];
    if (!Array.isArray(newAnalysis.takeProfit)) newAnalysis.takeProfit = [];

    const entryPriceStr = newAnalysis.entryPoints?.[0]?.price;
    const entryPrice = parsePrice(entryPriceStr);
    const isLong = newAnalysis.direction === 'Long';
    const isShort = newAnalysis.direction === 'Short';

    if (!isNaN(entryPrice) && entryPrice > 0 && (isLong || isShort)) {

        const slPriceStr = newAnalysis.stopLoss;
        const slPrice = parsePrice(slPriceStr);

        if (!isNaN(slPrice)) {
            // A stop on the wrong side of the entry gets a ratio of 0, so the check refuses the plan. The absolute
            // distance would look like a normal risk.
            const slOnCorrectSide = isLong ? slPrice < entryPrice : slPrice > entryPrice;
            if (!slOnCorrectSide) {
                newAnalysis.rrRatio = 0;
            }
            const slPct = leveragedMovePercent(entryPriceStr, slPriceStr, leverage, 'loss');
            if (slPct) newAnalysis.stopLossPercentage = slPct;
            // Kept without leverage. When the price can't be read later, the percentage is worked out from this one,
            // and leverage must not be applied twice.
            if (!isNaN(slPrice) && entryPrice > 0) {
                newAnalysis.originalStopLossPercentage =
                    `${((Math.abs(entryPrice - slPrice) / entryPrice) * 100).toFixed(1)}`;
            }
        } else if (newAnalysis.originalStopLossPercentage) {
            const numericSL = parseFloat(newAnalysis.originalStopLossPercentage);
            if (!isNaN(numericSL)) {
                const leveragedSL = numericSL * leverage;
                newAnalysis.stopLossPercentage = `-${Math.abs(leveragedSL).toFixed(1)}%`;
            }
        }

        const validTakeProfits: number[] = [];

        if (Array.isArray(newAnalysis.takeProfit)) {
            newAnalysis.takeProfit = newAnalysis.takeProfit.map((tp) => {
                const newTp = { ...tp };
                const tpPrice = parsePrice(newTp.price);

                if (!isNaN(tpPrice)) {
                    validTakeProfits.push(tpPrice);
                    const tpPct = leveragedMovePercent(entryPriceStr, newTp.price, leverage, 'gain');
                    if (tpPct) newTp.percentage = tpPct;
                    // Kept without leverage, as above.
                    if (entryPrice > 0) {
                        newTp.originalPercentage =
                            `${((Math.abs(tpPrice - entryPrice) / entryPrice) * 100).toFixed(1)}`;
                    }
                } else {
                    const originalTP = newTp.originalPercentage || newTp.percentage;
                    if (originalTP) {
                        if (!newTp.originalPercentage) {
                            newTp.originalPercentage = originalTP;
                        }
                        const numericTP = parseFloat(originalTP);
                        if (!isNaN(numericTP)) {
                            const leveragedTP = numericTP * leverage;
                            newTp.percentage = `+${Math.abs(leveragedTP).toFixed(1)}%`;
                        }
                    }
                }
                return newTp;
            });
        }

        // Stays 0 for a stop on the wrong side.
        if (!isNaN(slPrice) && validTakeProfits.length > 0 && newAnalysis.rrRatio !== 0) {
            const ratio = plannedRiskReward({
                entry: entryPrice,
                stopLoss: slPrice,
                takeProfits: validTakeProfits,
            });
            if (ratio > 0) newAnalysis.rrRatio = ratio;
        }
    }

    return newAnalysis;
};

const CHARS_PER_TOKEN = 4;

export const truncateTextToTokens = (text: string, maxTokens: number = 4000): string => {
    if (!text) return "";
    const maxChars = maxTokens * CHARS_PER_TOKEN;

    if (text.length <= maxChars) return text;

    console.warn(`Text exceeded ${maxTokens} tokens. Truncating to ${maxChars} chars...`);
    // The note says how much is missing. The app reads it back to show it.
    return text.slice(0, maxChars) + '\n' + clipNote({
        source: 'context memory', kept: maxChars, total: text.length,
    });
};

/** Lowers the probability to what the checks allow, and to what the risk/reward ratio allows. It never raises it. */
export const clampProbabilityToGate = (
    probability: number,
    confidenceCap: number, // 0 to 1.
    rrRatio?: number
): { probability: number; wasClamped: boolean; reason?: string } => {
    let clamped = probability;
    let wasClamped = false;
    let reason: string | undefined;

    // A value outside 0 to 100 would otherwise reach the screen.
    if (!Number.isFinite(clamped) || clamped < 0) {
        clamped = 0;
        wasClamped = true;
        reason = 'Clamped to 0% (negative probability)';
    } else if (clamped > 100) {
        clamped = 100;
        wasClamped = true;
        reason = 'Clamped to 100%';
    }

    const gateCapPercent = confidenceCap * 100;
    if (clamped > gateCapPercent) {
        clamped = gateCapPercent;
        wasClamped = true;
        reason = `Clamped to Gate cap (${gateCapPercent.toFixed(1)}%)`;
    }

    if (rrRatio !== undefined) {
        if (rrRatio < 1.2 && clamped > 54) {
            clamped = 54;
            wasClamped = true;
            reason = `Clamped to R:R<1.2 threshold (54%)`;
        } else if (rrRatio < 1.5 && clamped > 69) {
            clamped = 69;
            wasClamped = true;
            reason = `Clamped to R:R<1.5 threshold (69%)`;
        }
    }

    return { probability: Math.round(clamped * 10) / 10, wasClamped, reason };
};

/** "Avoid" is a decision and no level of confidence. */
type ConfidenceLabel = 'High' | 'Medium' | 'Low' | 'Avoid';

/** The word that fits a probability. */
const confidenceBand = (probability: number): ConfidenceLabel =>
    probabilityToConfidence(probability);

/** Lowers the confidence word until it fits the probability. It never raises it: a model that said "Low" stays at "Low". */
export const downgradeConfidenceForProbability = (
    probability: number,
    confidence: ConfidenceLabel,
): ConfidenceLabel => {
    if (confidence === 'Avoid') return 'Avoid';
    const RANK: Record<ConfidenceLabel, number> = { Low: 0, Medium: 1, High: 2, Avoid: -1 };
    const band = confidenceBand(probability);
    return RANK[band] < RANK[confidence] ? band : confidence;
};
