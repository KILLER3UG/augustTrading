/** The market picture that agent rooms and direct messages add to a prompt. */
import { CORRELATION_AWARENESS_PROMPT, INVALIDATION_THESIS_PROMPT } from '../../../constants/prompts';
import { devLog } from '../../../utils/devLog';
import { generateValidationPromptInjection } from '../../validation/AccuracyValidationService';
import { calculateCorrelationRisk, generateCorrelationRiskPrompt } from '../CorrelationRiskService';
import { extractSymbolFromPrompt } from '../MarketDataService';
import { fetchHybridData } from './fetchHybridData';
import { formatHybridPacket } from './packetText';

const RULE = '═'.repeat(63);

/** Null when the message names no coin or the market data could not be read. */
export const fetchMarketPrompt = async (message: string): Promise<string | null> => {
    const symbol = extractSymbolFromPrompt(message);
    if (!symbol) {
        devLog('[HybridPacket] No symbol in the message');
        return null;
    }

    try {
        const [packet, correlationRisk] = await Promise.all([
            fetchHybridData(symbol),
            calculateCorrelationRisk(symbol).catch(err => {
                console.warn('[HybridPacket] Correlation risk could not be read:', err);
                return null;
            }),
        ]);
        // Empty when there is no risk to report. The general advice fills in then too.
        const correlationRiskText = correlationRisk && generateCorrelationRiskPrompt(correlationRisk);
        return [
            formatHybridPacket(packet),
            generateValidationPromptInjection().trim(),
            `${RULE}\n ACCURACY ENHANCEMENT PROTOCOLS\n${RULE}`,
            (correlationRiskText || CORRELATION_AWARENESS_PROMPT).trim(),
            INVALIDATION_THESIS_PROMPT.trim(),
            RULE,
        ].join('\n\n');
    } catch (error) {
        console.error(`[HybridPacket] Could not read the market for ${symbol}:`, error);
        return null;
    }
};
