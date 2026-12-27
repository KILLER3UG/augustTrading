/** Scores each model's calls after the trade closes: a confident win counts most, a confident loss costs most. */

import { AIProvider } from '../../types';
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { devLog } from '../../utils/devLog';

interface SignalDecision {
    direction: 'Long' | 'Short' | 'Neutral';
    confidence: string;
    entryPrice: number;
}

export interface ReinforcementSignal {
    id: string;
    tradeId: string;
    provider: AIProvider;
    timestamp: string;
    decision: SignalDecision;
    outcome: 'WIN' | 'LOSS';
    /** From -1 to +1. */
    rewardScore: number;
    metricScores: {
        directionScore: number;
        /** The same number as `rewardScore`. */
        confidenceScore: number;
        /** Always 0: nothing measures the entry yet. */
        entryQuality: number;
    };
}

interface SignalStore {
    signals: ReinforcementSignal[];
    lastUpdated: string;
}

const STORAGE_KEY = 'rl_signals_data';
const MAX_SIGNALS = 1000;

const REWARD_BY_CONFIDENCE = {
    WIN: { high: 1, medium: 0.8, low: 0.5 },
    LOSS: { high: -1, medium: -0.6, low: -0.2 },
} as const;

/** Any other confidence counts as low. */
const rewardFor = (outcome: 'WIN' | 'LOSS', confidence: string): number => {
    const level = confidence.toLowerCase();
    return REWARD_BY_CONFIDENCE[outcome][level === 'high' || level === 'medium' ? level : 'low'];
};

const readStore = async (): Promise<SignalStore> =>
    await getPreferenceObject<SignalStore>(STORAGE_KEY) || { signals: [], lastUpdated: '' };

export const ReinforcementSignalService = {
    /** Saves one score for each trade and provider. A second call for the same pair does nothing. */
    async recordSignal(tradeId: string, provider: AIProvider, outcome: 'WIN' | 'LOSS', decision: SignalDecision): Promise<void> {
        try {
            const { signals } = await readStore();
            if (signals.some(s => s.tradeId === tradeId && s.provider === provider)) return;
            const rewardScore = rewardFor(outcome, decision.confidence);
            const now = new Date().toISOString();
            const signal: ReinforcementSignal = {
                id: crypto.randomUUID(),
                tradeId,
                provider,
                timestamp: now,
                decision,
                outcome,
                rewardScore,
                metricScores: { directionScore: outcome === 'WIN' ? 1 : -1, confidenceScore: rewardScore, entryQuality: 0 },
            };
            await setPreferenceObject(STORAGE_KEY, { signals: [...signals, signal].slice(-MAX_SIGNALS), lastUpdated: now });
            devLog(`[ReinforcementSignal] Recorded signal for ${provider}: Reward ${rewardScore}`);
        } catch (error) {
            console.error('[ReinforcementSignal] Failed to record signal', error);
        }
    },

    /** The newest scores of all providers. */
    async getAllSignals(limit: number = 20): Promise<ReinforcementSignal[]> {
        const { signals } = await readStore();
        return [...signals]
            .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
            .slice(0, limit);
    },
};
