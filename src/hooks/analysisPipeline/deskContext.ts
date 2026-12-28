/** What the desk knows before it answers: lessons, past results on this setup, and notes. */

import type { HybridDataPacket } from '../../services/analysis/hybridPacket/types';
import { buildDecisionReflectionContext } from '../../services/learning/DecisionReflectionService';
import { TradeOutcome, type LoggedTrade } from '../../types';
import type { MemorySliceRecipeId } from './memoryContext';

/** Older market data is fetched again. It is really a bit older than its time says, because its parts are cached too. */
const REUSE_MARKET_DATA_MS = 60_000;

/** The market data on screen, when it is about this coin and fresh. The model asks its tools for the rest. */
export const reusableMarketData = (data: HybridDataPacket | null, symbol: string | null): HybridDataPacket | null => {
    if (!data || !symbol || data.symbol !== symbol) return null;
    return Date.now() - new Date(data.dataTimestamp).getTime() <= REUSE_MARKET_DATA_MS ? data : null;
};

/** With fewer closed trades, the accuracy of a provider says nothing. */
const MIN_CLOSED_TRADES = 3;

const providerAccuracy = async (trades: LoggedTrade[], providerIds: string[], pattern?: string): Promise<string> => {
    const closed = trades.filter(t => t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS).length;
    if (closed < MIN_CLOSED_TRADES) return '';
    try {
        // Loaded here to keep it out of the startup file.
        const { generateWeightedVotingContext } = await import('../../services/backtesting/ModelPerformanceService');
        return generateWeightedVotingContext(providerIds, pattern);
    } catch (error) {
        console.error('[AI Learning] Failed to generate weighted-voting context:', error);
        return '';
    }
};

const recentLessons = (trades: LoggedTrade[], symbol: string | null): string => {
    try {
        return buildDecisionReflectionContext(trades, symbol) ?? '';
    } catch {
        return '';
    }
};

const lastPostMortem = async (coin: string): Promise<string> => {
    const { diagnosisBriefBlock } = await import('../../services/tracking/diagnosisBrief');
    const base = coin.toUpperCase();
    return await diagnosisBriefBlock(/USDT?$/.test(base) ? base : `${base}USDT`) ?? '';
};

interface DeskContextInput {
    prompt: string;
    /** From the prompt or the screen. Don't look for it again here: another search once made "what" into WHATUSDT. */
    symbol: string | null;
    trades: LoggedTrade[];
    marketData: HybridDataPacket | null;
    messageId: string;
    /** Sets how much of the notebook fits. */
    contextWindowTokens?: number;
    memoryEnabled: boolean;
    /** `plan` reads everything, `scan` less. */
    task: MemorySliceRecipeId;
    providerIds: string[];
}

interface ContextBlock {
    name: string;
    text: string;
    /** Whether it counts as read, even with nothing to say. */
    read: boolean;
}

export const buildDeskContext = async (input: DeskContextInput) => {
    const { trades } = input;
    const { assemblePipelineMemoryContext, formatLossPrimingContext } = await import('./memoryContext');
    const memory = await assemblePipelineMemoryContext(
        input.prompt, trades, input.marketData, input.messageId, undefined, input.contextWindowTokens, input.memoryEnabled, input.task,
    );
    const { recipe, detectedLearningCoin: coin } = memory;
    const accuracy = recipe.includeLearningInjection
        ? await providerAccuracy(trades, input.providerIds, memory.pendingPattern || undefined)
        : '';
    const postMortemCoin = recipe.includeDiagnosisBrief ? coin : undefined;

    // The most useful first, because the desk cuts from the end when there is no room.
    const blocks: ContextBlock[] = [
        { name: 'reflections', text: recentLessons(trades, input.symbol), read: true },
        { name: 'loss-priming', text: formatLossPrimingContext(memory.lossPrimingRows), read: memory.lossPrimingRows.length > 0 },
        { name: 'diagnosis-brief', text: postMortemCoin ? await lastPostMortem(postMortemCoin) : '', read: Boolean(postMortemCoin) },
        ...(recipe.includeSimilarSetups ? [optional('similar-setups', memory.similarSetupsContext)] : []),
        ...(recipe.includeRegimeWeighting ? [optional('regime-weighting', memory.regimeWeightingContext)] : []),
        optional('notebook-slice', memory.memoryFilesContext),
        optional('provider-weighting', accuracy),
    ];
    const extraContext = blocks.map(block => block.text).filter(Boolean).join('\n\n');
    return {
        extraContext,
        /** Saved with the answer and its signals, so that results can be compared by what the model had read. */
        memoryRecipe: { id: recipe.id, chars: extraContext.length, blocks: blocks.filter(block => block.read).map(block => block.name) },
    };
};

const optional = (name: string, text: string): ContextBlock => ({ name, text, read: Boolean(text) });

export type DeskContext = Awaited<ReturnType<typeof buildDeskContext>>;
