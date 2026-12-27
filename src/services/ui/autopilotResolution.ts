/**
 * Turns a check of past candles into the result the trader sees: win, loss or entry not hit, with the profit in percent
 * and a line of text. Nothing here is stored or logged.
 */
import { TradeOutcome, type LoggedTrade, type TradeAnalysis } from '../../types';
import { leveragedMovePercent, parsePrice } from '../../utils/analysisUtils';
import { trackSLOutcome, type SLOptimizationData } from '../backtesting/StopLossOptimizerService';
import { entryWindowEndsAt } from '../trade/tradePlanLevels';
import type { HistoricalOutcomeResult } from './AutoCaptureService';

export interface AutopilotResolution {
    outcome: TradeOutcome.WIN | TradeOutcome.LOSS | TradeOutcome.ENTRY_NOT_HIT;
    /** The plan ran out while the trade was still open. The trader has to decide, so it cannot be logged directly. */
    expiredOpen: boolean;
    /** With leverage. A loss is negative. */
    pnlPercent?: number;
    /** The price that decided the result. */
    hitLevel?: string;
    /** TP1, TP2, TP3 or SL. */
    hitTarget?: string;
    /** Price touched the stop before it reached the target, which makes a weaker win. */
    recoveredAfterSlTouch?: boolean;
    /** The line the trader reads. */
    detail: string;
    /** When the deciding candle was. `detectedAt` is only when August noticed, which can be days later. */
    hitAt?: string;
    detectedAt: string;
    timeToOutcome?: string;
    slOptimizationData?: SLOptimizationData;
    /** The worst and best move while the trade was open, in percent without leverage. */
    excursions?: { maePercent: number; mfePercent: number };
    /** The result as a multiple of the risk, measured from prices. */
    realizedR?: number;
}

/** A plan and the leverage of its chat. */
export interface AutopilotPlan {
    analysis: TradeAnalysis;
    leverage: number;
}

/** A stop this close to the entry counts as moved to breakeven. A wider margin would halve the profit of real stops. */
const BREAKEVEN_TOLERANCE = 0.0005;

const entryOf = (analysis: TradeAnalysis): number => parsePrice(analysis.entryPoints?.[0]?.price || '');

/** The size of the move to `exitPrice` in percent, with the plan's current leverage. Undefined without usable prices. */
const movePercent = ({ analysis, leverage }: AutopilotPlan, exitPrice: number): number | undefined => {
    if (!(exitPrice > 0)) return undefined;
    const percent = leveragedMovePercent(analysis.entryPoints?.[0]?.price, String(exitPrice), leverage, 'gain');
    return percent ? Math.round(Math.abs(parseFloat(percent)) * 10) / 10 : undefined;
};

/** Reads "+200.0%", "-100%" or "45". */
const parsePercent = (raw = ''): number | undefined => {
    const n = parseFloat(raw.replace(/[^0-9.-]/g, ''));
    return isNaN(n) ? undefined : n;
};

/** Half was closed at TP1, and the rest left at the entry price. */
const isBreakevenScaleOut = (analysis: TradeAnalysis, { slHit, tpHits }: HistoricalOutcomeResult): boolean => {
    if (!slHit || tpHits?.length !== 1 || tpHits[0].level !== 'TP1') return false;
    const entry = entryOf(analysis);
    return entry > 0 && Math.abs((slHit.price ?? 0) - entry) / entry < BREAKEVEN_TOLERANCE;
};

/** How well the stop was placed. Only the prices that were hit are known, so the range is an estimate. */
const stopReview = (analysis: TradeAnalysis, { priceAtHit, slHit, tpHits }: HistoricalOutcomeResult): SLOptimizationData | undefined => {
    const entry = entryOf(analysis);
    if (isNaN(entry)) return undefined;
    const hits = [priceAtHit, slHit?.price, ...(tpHits ?? []).map(tp => tp.price)].filter(p => p !== undefined);
    if (hits.length === 0) return undefined;
    try {
        return trackSLOutcome({ analysis } as LoggedTrade, {
            minPrice: Math.min(entry, ...hits),
            maxPrice: Math.max(entry, ...hits),
        });
    } catch {
        return undefined;
    }
};

const asText = (price: number | undefined): string | undefined => price === undefined ? undefined : String(price);

export const winResolution = (plan: AutopilotPlan, result: HistoricalOutcomeResult): AutopilotResolution => {
    const { analysis } = plan;
    const { priceAtHit, slHit, tpHits = [], timeToOutcome } = result;
    const hitTarget = result.hitTarget || 'TP1';
    const breakeven = isBreakevenScaleOut(analysis, result);
    const isPartial = !breakeven && tpHits.length > 1;
    // `priceAtHit` is the average exit when the trade closed in parts, so don't adjust the percentage for that again.
    const targetIndex = hitTarget === 'TP2' ? 1 : hitTarget === 'TP3' ? 2 : 0;
    const pnlPercent = movePercent(plan, priceAtHit ?? NaN)
        ?? parsePercent(analysis.takeProfit?.[targetIndex]?.percentage || analysis.takeProfit?.[0]?.percentage);
    // An average exit is not a price the chart ever showed, so the text names the target's own price as well.
    const targetPrice = tpHits.at(-1)?.price;
    const detail = [
        `${hitTarget} hit${targetPrice !== undefined ? ` @ ${targetPrice}` : ''}`,
        priceAtHit !== undefined && `exit @ ${priceAtHit}${breakeven || isPartial ? ' (blended)' : ''}`,
        slHit ? 'recovered after SL touch' : 'clean',
        breakeven && 'TP1 scale-out to breakeven',
        isPartial && 'TP1 partial scale-out, remainder to last TP',
        timeToOutcome && `${timeToOutcome} after analysis`,
    ].filter(Boolean).join(' · ');
    return {
        outcome: TradeOutcome.WIN,
        expiredOpen: false,
        pnlPercent,
        hitLevel: asText(targetPrice ?? priceAtHit),
        hitTarget,
        recoveredAfterSlTouch: !!slHit && !breakeven,
        detail,
        detectedAt: new Date().toISOString(),
        hitAt: result.hitCandleTime,
        timeToOutcome,
        slOptimizationData: stopReview(analysis, result),
        excursions: result.excursions,
        realizedR: result.realizedR,
    };
};

export const lossResolution = (plan: AutopilotPlan, result: HistoricalOutcomeResult): AutopilotResolution => {
    const { analysis } = plan;
    const { slHit, timeToOutcome } = result;
    const loss = movePercent(plan, slHit?.price ?? parsePrice(analysis.stopLoss || ''));
    return {
        outcome: TradeOutcome.LOSS,
        expiredOpen: false,
        pnlPercent: loss !== undefined ? -loss : parsePercent(analysis.stopLossPercentage),
        hitLevel: asText(slHit?.price ?? result.priceAtHit),
        hitTarget: 'SL',
        detail: `Stop loss hit${slHit?.price !== undefined ? ` @ ${slHit.price}` : ''}${timeToOutcome ? ` · ${timeToOutcome} after analysis` : ''}`,
        detectedAt: new Date().toISOString(),
        hitAt: result.hitCandleTime,
        timeToOutcome: timeToOutcome || slHit?.timeAfterAnalysis,
        slOptimizationData: stopReview(analysis, result),
        excursions: result.excursions,
        realizedR: result.realizedR,
    };
};

const expiredResolution = (expiredOpen: boolean, detail: string): AutopilotResolution =>
    ({ outcome: TradeOutcome.ENTRY_NOT_HIT, expiredOpen, detail, detectedAt: new Date().toISOString() });

/** True once the plan's own time limit has passed. A plan without a limit never expires, so an open trade stays watched. */
export const isPlanExpired = ({ createdAt, validityDurationMinutes }: TradeAnalysis): boolean =>
    !!createdAt && !!validityDurationMinutes
    && Date.now() > new Date(createdAt).getTime() + validityDurationMinutes * 60_000;

/** True once it is too late to enter. A plan without a limit gets 24 candles of its own timeframe. */
export const isEntryWindowClosed = (analysis: TradeAnalysis, registeredAt: string): boolean => {
    const endsAt = entryWindowEndsAt(analysis.createdAt || registeredAt, analysis.validityDurationMinutes, analysis.chartInterval);
    return endsAt !== null && Date.now() > endsAt;
};

/** The result of a check, or null while the plan has none yet. */
export const resolutionFor = (
    plan: AutopilotPlan & { registeredAt: string },
    result: HistoricalOutcomeResult,
): AutopilotResolution | null => {
    switch (result.outcome) {
        case 'TP_HIT': return winResolution(plan, result);
        case 'SL_HIT': return lossResolution(plan, result);
        case 'ENTRY_NOT_TRIGGERED': return isEntryWindowClosed(plan.analysis, plan.registeredAt)
            ? expiredResolution(false, 'Validity window expired without triggering the entry.')
            : null;
        case 'STILL_OPEN': return isPlanExpired(plan.analysis)
            ? expiredResolution(true, 'Setup expired while still open — review and decide manually.')
            : null;
        default: return null;
    }
};
