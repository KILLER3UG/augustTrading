/** What August learns from a trade with a result: model scores, confidence scores and the notebook. */

import { TradeOutcome, type AIProvider, type Message } from '../../types';
import type { LoggedTrade } from '../../types/trade';
import { parsePrice } from '../../utils/analysisUtils';
import { calculateConfluenceScore, trackConfluenceOutcome } from '../analysis/TimeframeConfluenceService';
import {
    creditedWinForAnalyst, getTradeProviders, recordProviderConfidenceCalibration, trackTradeOutcome,
} from '../backtesting/ModelPerformanceService';
import GlobalLearningService from '../learning/GlobalLearningService';
import { appendDiaryEntry } from '../learning/notebook/tradeDiary';
import { syncRecurringMistakes } from '../learning/notebook/tradeLessons';
import { offloadOnTradeResolution } from '../learning/memoryOffload';
import { reflectOnClosedTrade } from '../learning/tradeReflection/reflectOnTrade';
import * as chatStore from '../trade/chatStore';
import type { ConfidenceLevel } from '../validation/calibrationStore';
import { coinOf } from './journalRow';
import { isSimulatedTrade } from './paperExecution';

/** Writes a closed trade to the diary and the list of repeated mistakes. The memory clean-up and the training archive run
 *  on their own and may fail without harm. */
export const syncClosedTradeToNotebook = async (trade: LoggedTrade, allTrades: LoggedTrade[], username: string): Promise<void> => {
    await appendDiaryEntry(trade, username);
    await syncRecurringMistakes(allTrades, username);
    void offloadOnTradeResolution(trade, allTrades, username)
        .catch(e => console.warn('[MemoryOffload] resolution pass failed:', e instanceof Error ? e.message : e));
    void import('../learning/trainingData/trainingArchive')
        .then(m => m.upsertTrainingRecords([m.trainingRecordFromLoggedTrade(trade)], username)).catch(() => {});
};

/** Asks the model for a short review of the trade and then writes the notebook. The review comes first, because the
 *  notebook is written from it. `onReviewed` gets the row with the review. */
export const reviewClosedTrade = async (
    trade: LoggedTrade,
    allTrades: LoggedTrade[],
    username: string,
    injectedSkills: Message['injectedSkills'],
    onReviewed: (reviewed: LoggedTrade) => void,
): Promise<void> => {
    let settled = trade;
    try {
        const reflection = await reflectOnClosedTrade(trade, { username, ...(injectedSkills?.length ? { injectedSkills } : {}) });
        settled = reflection.trade;
        if (reflection.wrote) {
            onReviewed(settled);
        } else if (reflection.reason === 'failed' || reflection.reason === 'no-provider') {
            console.warn(`[TraderNotebook] settlement reflection skipped: ${reflection.reason}`);
        }
    } catch (err) {
        // The notebook below must still be written.
        console.warn('[TraderNotebook] settlement reflection failed:', err);
    }
    await syncClosedTradeToNotebook(settled, allTrades.map(t => t.id === settled.id ? settled : t), username);
};

/** Scores the confidence the model gave. A plan whose levels August had to turn around is left out, and so is a paper
 *  trade: neither says how well the model reads the market. */
export const recordConfidenceOutcome = async (
    message: Message,
    trade: LoggedTrade,
    regime: LoggedTrade['marketRegime'],
): Promise<void> => {
    const { analysis } = message;
    if (!analysis?.confidence || analysis.levelsCorrected || trade.simulated) return;
    const outcome = trade.outcome === TradeOutcome.WIN ? 'WIN' : 'LOSS';
    const coin = coinOf(message);
    const pattern = analysis.detectedPatternFamily || undefined;
    await GlobalLearningService.updateCalibration({
        timestamp: new Date().toISOString(),
        confidence: analysis.confidence as ConfidenceLevel,
        outcome,
        ...(coin || pattern
            ? {
                coin: coin?.toUpperCase(),
                pattern: typeof pattern === 'string' ? pattern : undefined,
                timeframe: chatStore.getActiveSession()?.interval || '4h',
                regime,
            }
            : {}),
        provider: Object.keys(message.modelsUsed || {})[0],
    });
    try {
        const direction = analysis.direction as 'Long' | 'Short' | 'Neutral' | undefined;
        if (direction && direction !== 'Neutral') {
            trackConfluenceOutcome(calculateConfluenceScore(analysis, direction).score, outcome);
        }
    } catch (e) {
        console.warn('[Confluence] Failed to track outcome:', e);
    }
};

/** Scores the models that made the plan. The same two exceptions apply. */
export const creditModels = (trade: LoggedTrade): void => {
    if (trade.outcome !== TradeOutcome.WIN && trade.outcome !== TradeOutcome.LOSS) return;
    const { analysis } = trade;
    if (!analysis || isSimulatedTrade(trade) || analysis.levelsCorrected === true) return;
    for (const provider of getTradeProviders(trade)) {
        const won = creditedWinForAnalyst(analysis, trade.outcome === TradeOutcome.WIN, provider);
        trackTradeOutcome(provider as AIProvider, won, analysis.detectedPatternFamily || '', trade.marketRegime || 'ranging', analysis.confidence || 'Medium', {
            direction: analysis.direction,
            entryPrice: parsePrice(analysis.entryPoints?.[0]?.price || '') || 0,
            // So that a trade logged twice counts once.
            id: trade.id,
        });
        recordProviderConfidenceCalibration(provider, analysis.confidence || 'Medium', won);
    }
};
