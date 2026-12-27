/** Builds the journal's rows: one for a plan the trader tracks, and one for a trade with a result. */

import type { CaptureJournalTags, LoggedTrade } from '../../types/trade';
import { MessageRole, TradeOutcome, type BenchmarkAlpha, type Message } from '../../types';
import type { SLOptimizationData } from '../backtesting/StopLossOptimizerService';
import { toLeveragedExcursionPct } from '../backtesting/outcomeEngine';
import { withDetectedTradeType } from '../analysis/ScalpDetectionService';
import { resolveTradeRegime } from '../learning/regimeLedger';
import { modelStatedSize } from '../trade/proposedTrade';
import { parsePrice } from '../../utils/analysisUtils';
import { computeRMultiple } from '../../utils/disciplineAnalytics';
import { getHarnessSettings } from '../../utils/harnessSettings';
import { netRiskReward, roundTripCostR, stopDistancePercent } from '../../utils/netRiskReward';
import { computeContractSize, hasSizingBasis } from '../../utils/ticketSize';
import { buildTradeResolutionRecord } from './journalTracking';

/** What is known about a result, from the trader or from the code that watched the price. */
export interface SettlementFeedback {
    pnlAmount?: number;
    /** Of the margin, so with leverage. */
    pnlPercent?: number;
    correctedStopLoss?: string;
    correctedTakeProfit?: string;
    selectedEntryIndices?: number[];
    slOptimizationData?: SLOptimizationData;
    journalTags?: CaptureJournalTags;
    benchmark?: BenchmarkAlpha;
    outcomeResolvedAt?: string;
    /** In percent of the price, without leverage. */
    excursions?: { maePercent: number; mfePercent: number };
    realizedR?: number;
    resolutionSource?: 'autopilot' | 'manual' | 'tracker';
    recoveredAfterSlTouch?: boolean;
    slHitThenReversedToTp?: boolean;
}

/** The settings a row records beside the plan. */
export interface JournalRowContext {
    leverage: number;
    moderatorProviderId: string;
    moderatorModel: string;
}

export const coinOf = (message: Message): string | undefined =>
    message.analysis?.coinName || message.text?.match(/\b([A-Z]{2,10}USDT?)\b/)?.[1];

/** A message rebuilt from its row, for a trade whose chat is not open. */
export const messageFromJournalRow = (row: LoggedTrade): Message => ({
    id: row.id,
    role: MessageRole.AI,
    text: '',
    createdAt: row.decidedAt ?? row.timestamp,
    ...(row.analysis ? { analysis: row.analysis } : {}),
    outcome: TradeOutcome.PENDING,
    ...(row.planId ? { planId: row.planId } : {}),
    ...(row.modelsUsed ? { modelsUsed: row.modelsUsed } : {}),
    ...(row.thoughtProcesses ? { thoughtProcesses: row.thoughtProcesses } : {}),
    ...(row.ocrModelUsed ? { ocrModelUsed: row.ocrModelUsed } : {}),
    ...(row.debateTurns ? { debateTurns: row.debateTurns } : {}),
    ...(row.patternMemoryGate ? { patternMemoryGate: row.patternMemoryGate } : {}),
    ...(row.userPriorCall ? { userPriorCall: row.userPriorCall } : {}),
});

/** August's own size, from the trader's equity and risk settings, beside the size the model mentioned. Without an equity
 *  there is only a reason and no number. */
const sizeFields = (analysis: NonNullable<Message['analysis']>, leverage: number): Partial<LoggedTrade> => {
    const settings = getHarnessSettings();
    const ticket = computeContractSize(analysis, settings.equityUsd, leverage, settings.riskPercent, [], settings.riskAmountUsd);
    const stated = modelStatedSize(analysis.historicalCorrelation);
    return {
        ...(hasSizingBasis(ticket) ? { suggestedRiskUsd: ticket.riskUsd, suggestedNotionalUsd: ticket.notionalUsd } : {}),
        suggestedSizeReason: ticket.reason,
        ...(stated.riskUsd !== undefined ? { modelStatedRiskUsd: stated.riskUsd } : {}),
        ...(stated.notionalUsd !== undefined ? { modelStatedNotionalUsd: stated.notionalUsd } : {}),
    };
};

const simulatedFields = ({ simulated, fillAssumptions }: NonNullable<Message['analysis']>): Partial<LoggedTrade> => (simulated === true
    ? { simulated: true, ...(fillAssumptions ? { fillAssumptions } : {}) }
    : {});

/** The fees in R, and the result after them. `realizedR` itself stays before fees, to match the price it was measured on.
 *  Slippage is not counted, and the row says so. */
const costFields = (entry: number, stop: number, realizedR: number | undefined): Partial<LoggedTrade> => {
    const stopDistancePct = stopDistancePercent(entry, stop);
    const cost = roundTripCostR({ stopDistancePct });
    const net = realizedR !== undefined ? netRiskReward({ grossR: realizedR, stopDistancePct }) : null;
    return {
        slippageModeled: false,
        ...(cost.known && cost.costR !== null ? { costR: cost.costR } : { costUnknown: cost.unknown ?? 'stop-distance' }),
        ...(net && net.known && net.netR !== null ? { netR: net.netR } : {}),
    };
};

/** The row of a plan the trader tracks. Its result is still open. */
export const buildPendingRow = (message: Message, context: JournalRowContext): LoggedTrade => {
    const analysis = message.analysis!;
    const { leverage, moderatorProviderId, moderatorModel } = context;
    const regime = resolveTradeRegime({
        coin: coinOf(message),
        timestamp: analysis.createdAt || message.createdAt || new Date().toISOString(),
        analysis,
    });
    return {
        id: message.id,
        source: 'manual',
        analysis: withDetectedTradeType(analysis),
        outcome: TradeOutcome.PENDING,
        timestamp: new Date().toISOString(),
        decidedAt: analysis.createdAt || message.createdAt || new Date().toISOString(),
        ...(message.planId ? { planId: message.planId } : {}),
        leverage,
        marketSnapshot: analysis.marketSnapshot,
        ...(regime.regime ? { marketRegime: regime.regime, marketRegimeSource: regime.source } : {}),
        ...sizeFields(analysis, leverage),
        modelsUsed: message.modelsUsed,
        thoughtProcesses: message.thoughtProcesses,
        ocrModelUsed: message.ocrModelUsed,
        moderatorProvider: moderatorProviderId,
        moderatorModel,
        debateTurns: message.debateTurns,
        patternMemoryGate: message.patternMemoryGate,
        sourceRunId: message.runStats?.runId,
        userPriorCall: message.userPriorCall,
        ...simulatedFields(analysis),
    };
};

/** The row of a won or lost trade. A value nobody measured stays out of the row, because a 0 would be a claim. */
export const buildSettledRow = (
    message: Message,
    outcome: TradeOutcome.WIN | TradeOutcome.LOSS,
    feedback: SettlementFeedback,
    { leverage, moderatorProviderId, moderatorModel }: JournalRowContext,
): LoggedTrade => {
    const analysis = message.analysis!;
    // Unknown stays undefined, and the row says how the regime was learned.
    const regime = resolveTradeRegime({
        coin: coinOf(message),
        timestamp: message.createdAt || new Date().toISOString(),
        analysis,
    });
    const mae = toLeveragedExcursionPct(feedback.excursions?.maePercent, leverage);
    const mfe = toLeveragedExcursionPct(feedback.excursions?.mfePercent, leverage);
    const measuredBy = feedback.resolutionSource === 'tracker' ? 'tracker' as const : 'autopilot' as const;
    const realizedR = typeof feedback.realizedR === 'number' && Number.isFinite(feedback.realizedR) ? feedback.realizedR : undefined;
    const entry = parsePrice(analysis.entryPoints?.[0]?.price || '') || 0;
    const stop = parsePrice(feedback.correctedStopLoss || analysis.stopLoss || '') || 0;

    const row: LoggedTrade = {
        id: message.id,
        source: 'manual',
        analysis: withDetectedTradeType(analysis),
        outcome,
        timestamp: new Date().toISOString(),
        // When the plan was made. `timestamp` is when the row was written.
        decidedAt: analysis.createdAt || message.createdAt || new Date().toISOString(),
        ...(message.planId ? { planId: message.planId } : {}),
        outcomeResolvedAt: feedback.outcomeResolvedAt ?? new Date().toISOString(),
        resolutionSource: feedback.resolutionSource ?? 'manual',
        leverage,
        investmentAmount: undefined,
        pnlAmount: feedback.pnlAmount,
        pnlPercent: feedback.pnlPercent,
        benchmark: feedback.benchmark,
        correctedStopLoss: feedback.correctedStopLoss,
        correctedTakeProfit: feedback.correctedTakeProfit,
        triggeredEntryIndices: feedback.selectedEntryIndices,
        marketSnapshot: analysis.marketSnapshot,
        marketRegime: regime.regime ?? undefined,
        ...(regime.regime ? { marketRegimeSource: regime.source } : {}),
        slOptimizationData: feedback.slOptimizationData,
        ...(mae !== undefined ? { maxAdverseExcursion: mae } : {}),
        ...(mfe !== undefined ? { maxFavorableExcursion: mfe } : {}),
        ...(mae !== undefined || mfe !== undefined ? { excursionSource: measuredBy } : {}),
        ...(realizedR !== undefined ? { realizedR, rSource: measuredBy } : {}),
        ...costFields(entry, stop, realizedR),
        ...sizeFields(analysis, leverage),
        modelsUsed: message.modelsUsed,
        thoughtProcesses: message.thoughtProcesses,
        ocrModelUsed: message.ocrModelUsed,
        moderatorProvider: moderatorProviderId,
        moderatorModel,
        debateTurns: message.debateTurns,
        patternMemoryGate: message.patternMemoryGate,
        sourceRunId: message.runStats?.runId,
        userPriorCall: message.userPriorCall,
        ...feedback.journalTags,
        // `pnlPercent` includes leverage, so the function divides it out again.
        rMultiple: computeRMultiple(analysis.entryPoints?.[0]?.price, analysis.stopLoss, feedback.pnlPercent, leverage),
        ...simulatedFields(analysis),
    };
    return {
        ...row,
        resolutionRecord: buildTradeResolutionRecord(row, {
            ...(entry > 0 ? { entry } : {}),
            ...(stop > 0 ? { stop } : {}),
            ...(feedback.recoveredAfterSlTouch !== undefined ? { recoveredAfterSlTouch: feedback.recoveredAfterSlTouch } : {}),
            ...(feedback.slHitThenReversedToTp !== undefined ? { slHitThenReversedToTp: feedback.slHitThenReversedToTp } : {}),
        }),
    };
};

/** The row of a plan whose entry price was never reached. */
export const buildEntryNotHitRow = (
    message: Message,
    correctedEntry: string | undefined,
    resolutionSource: 'autopilot' | 'manual',
    leverage: number,
): LoggedTrade => ({
    id: message.id,
    source: 'manual',
    analysis: withDetectedTradeType(message.analysis!),
    outcome: TradeOutcome.ENTRY_NOT_HIT,
    timestamp: new Date().toISOString(),
    decidedAt: message.analysis!.createdAt || message.createdAt || new Date().toISOString(),
    outcomeResolvedAt: new Date().toISOString(),
    ...(message.planId ? { planId: message.planId } : {}),
    resolutionSource,
    leverage,
    correctedEntry,
    modelsUsed: message.modelsUsed,
    patternMemoryGate: message.patternMemoryGate,
});
