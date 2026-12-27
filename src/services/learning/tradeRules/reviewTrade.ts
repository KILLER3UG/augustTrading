/** Reviews one finished trade: how well it was taken, what could be known at entry, and the lesson it adds to. */

import { TradeOutcome } from '../../../types/enums';
import type { LoggedTrade, TradeResolutionRecord } from '../../../types/trade';
import { buildTradeResolutionRecord } from '../../tracking/journalTracking';
import { recordCandidateLesson, type CandidateLesson } from './candidateLessons';
import { splitByHindsight, type HindsightAudit } from './hindsight';
import { checkRulePromotionEligibility } from './promotionChecks';
import { classifyTradeQuadrant, plannedRr, priceIn, QUADRANT_LABELS, type ReviewQuadrant } from './quadrant';

export interface TradeReview {
    resolutionRecord: TradeResolutionRecord;
    quadrant: ReviewQuadrant;
    audit: HindsightAudit;
    candidateLesson: CandidateLesson;
    /** The lesson has enough trades for a rule. The review itself never makes one. */
    eligibleForRulePromotion: boolean;
}

/** Everything worth noting about the trade, one item per line. The words decide on which side of the entry an item falls. */
const observationsOf = (
    { analysis, marketRegime, outcome, postMortem, slOptimizationData }: LoggedTrade,
    record: TradeResolutionRecord,
    { strategy, confluence, rr }: { strategy: string; confluence: string; rr: string },
): string[] => {
    const entry = priceIn(analysis?.entryPoints?.[0]?.price);
    const stop = priceIn(analysis?.stopLoss);
    const conditions = analysis?.marketConditions;
    const wasStoppedThenWon = record.slHitThenReversedToTp === true
        || (slOptimizationData?.slWasTouched === true && outcome === TradeOutcome.WIN);
    return [
        `session plan: ${strategy} at entry`,
        `confluence at entry: ${confluence}`,
        `R:R at entry: ${rr}`,
        marketRegime && `regime at entry: ${marketRegime}`,
        entry !== undefined && entry > 0 && stop !== undefined
            && `level distance at entry: stop ${(Math.abs(entry - stop) / entry * 100).toFixed(2)}% from entry`,
        analysis?.sessionGuard?.summary && `session plan: ${analysis.sessionGuard.summary}`,
        analysis?.gate && `gate ${analysis.gate.status} at entry`,
        conditions?.atr && `ATR snapshot ${conditions.atr}`,
        conditions?.sessionVwap && `VWAP snapshot ${conditions.sessionVwap}`,
        record.maePercent !== undefined && `MAE ${record.maePercent}%`,
        record.mfePercent !== undefined && `MFE ${record.mfePercent}%`,
        `outcome: ${outcome}`,
        wasStoppedThenWon && 'sl hit then reversed to tp',
        record.timeToResolution && `time to resolution: ${record.timeToResolution}`,
        postMortem,
    ].filter(item => typeof item === 'string');
};

/** Reviews a trade and records its lesson. `tradeCount` is the number of trades in the journal. */
export const reviewTrade = (trade: LoggedTrade, tradeCount: number, username?: string): TradeReview => {
    const { analysis, marketRegime } = trade;
    // What the journal saved when the trade ended counts over what is worked out again here.
    const resolutionRecord: TradeResolutionRecord = { ...buildTradeResolutionRecord(trade), ...trade.resolutionRecord };
    const strategy = analysis?.strategy?.trim() || 'unspecified strategy';
    const confluence = (analysis?.detectedPatternFamily ?? analysis?.confidence ?? 'unknown confluence').trim();
    const rr = plannedRr(analysis)?.toFixed(2) ?? 'unknown';
    const pattern = analysis?.marketConditions?.pattern;
    resolutionRecord.contextAtEntry ??= [
        `strategy ${strategy}`,
        `confidence ${analysis?.confidence ?? 'unknown'}`,
        ...(pattern ? [`pattern ${pattern}`] : []),
        `${tradeCount} trades in journal`,
    ].join('; ');

    const quadrant = classifyTradeQuadrant(trade);
    const audit = splitByHindsight(observationsOf(trade, resolutionRecord, { strategy, confluence, rr }));
    const candidateLesson = recordCandidateLesson({
        patternKey: `${strategy}-${confluence}`,
        lesson: `${QUADRANT_LABELS[quadrant]} — ${strategy}`,
        when: `At entry: ${strategy} setup, regime ${marketRegime ?? 'unknown'}, confluence ${confluence}, planned R:R ${rr}`,
        action: 'tighten this setup when the entry conditions recur',
        direction: 'tighten',
        quadrant,
        knowableAtEntry: audit.knowableAtEntry,
        visibleOnlyAfterResolution: audit.visibleOnlyAfterResolution,
        trade,
        username,
    });
    return {
        resolutionRecord,
        quadrant,
        audit,
        candidateLesson,
        eligibleForRulePromotion: checkRulePromotionEligibility(candidateLesson).ok,
    };
};
