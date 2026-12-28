/** Which models a trade counts for, and whether it counts as a win for them. */

import { AIProvider, type LoggedTrade } from '../../../types';
import type { TradeAnalysis } from '../../../types/analysis';
import { isSimulatedTrade } from '../../tracking/paperExecution';

/** The providers that worked on a trade. Old trades have a field per provider. */
export const getTradeProviders = (trade: LoggedTrade): string[] => {
    if (trade.modelsUsed && Object.keys(trade.modelsUsed).length > 0) {
        return Object.keys(trade.modelsUsed);
    }
    const legacy: string[] = [];
    if (trade.geminiModelUsed) legacy.push(AIProvider.GEMINI);
    if (trade.deepseekModelUsed) legacy.push(AIProvider.DEEPSEEK);
    if (trade.zhipuModelUsed) legacy.push(AIProvider.ZHIPU);
    if (trade.groqModelUsed) legacy.push(AIProvider.GROQ);
    if (trade.groqNewModelUsed) legacy.push(AIProvider.GROQ_NEW);
    if (trade.groqAlt2ModelUsed) legacy.push(AIProvider.GROQ_ALT2);
    if (trade.openrouterModelUsed) legacy.push(AIProvider.OPENROUTER);
    return legacy;
};

/**
 * Whether this analyst was right. One who said the opposite of the final verdict wins when the trade lost. Every count
 * of wins must use this.
 */
export const creditedWinForAnalyst = (
    analysis: TradeAnalysis | undefined,
    isWin: boolean,
    providerId: string
): boolean => {
    const entry = analysis?.analystConsensus?.entries.find(
        e => e.thoughtsKey === providerId || e.providerId === providerId
    );
    const tradeDirection = analysis?.direction;
    if (entry?.direction && tradeDirection) {
        const agreed = String(entry.direction).toLowerCase() === String(tradeDirection).toLowerCase();
        return agreed ? isWin : !isWin;
    }
    return isWin;
};

/** Real trades with a result. A plan whose levels August turned around says nothing about the model. */
export const gradableTrades = (trades: LoggedTrade[]): LoggedTrade[] => trades.filter(t =>
    !isSimulatedTrade(t)
    && (t.outcome === 'WIN' || t.outcome === 'LOSS')
    && t.analysis?.levelsCorrected !== true
);
