/** Whether a model's confidence words fit its results. */

import type { LoggedTrade } from '../../../types';
import { creditedWinForAnalyst, getTradeProviders, gradableTrades } from './credit';
import { cacheCalibrationData, loadCalibrationData, saveCalibrationData } from './store';
import type { ConfidenceBuckets, ConfidenceCalibrationData, ConfidenceKey } from './types';

/** The chance of winning that each word stands for. Same numbers in learning/periodReviews/modelGrades.ts. */
const STATED_CHANCE: Record<ConfidenceKey, number> = { high: 0.7, medium: 0.55, low: 0.4 };

const emptyBuckets = (): ConfidenceBuckets => ({
    high: { wins: 0, total: 0 },
    medium: { wins: 0, total: 0 },
    low: { wins: 0, total: 0 },
});

/** Ignores any word that is not high, medium or low. */
const countResult = (
    providers: ConfidenceCalibrationData['providers'],
    provider: string,
    confidence: string,
    isWin: boolean
): boolean => {
    const key = confidence.toLowerCase();
    if (key !== 'high' && key !== 'medium' && key !== 'low') return false;
    const buckets = providers[provider] || emptyBuckets();
    const { wins, total } = buckets[key];
    buckets[key] = { wins: wins + (isWin ? 1 : 0), total: total + 1 };
    providers[provider] = buckets;
    return true;
};

/** One result: the confidence word of the model and whether it was right. */
export const recordProviderConfidenceCalibration = (provider: string, confidence: string, isWin: boolean): void => {
    const data = loadCalibrationData();
    if (!countResult(data.providers, provider, confidence, isWin)) return;
    data.lastUpdated = new Date().toISOString();
    saveCalibrationData(data);
};

/** Count everything again from the trade log, because a trade can be changed or deleted later. */
export const syncConfidenceCalibrationFromTradeLog = (trades: LoggedTrade[]): void => {
    const rebuilt: ConfidenceCalibrationData['providers'] = {};
    for (const trade of gradableTrades(trades)) {
        // Without an analysis there is no confidence word to judge.
        if (!trade.analysis) continue;
        for (const provider of getTradeProviders(trade)) {
            const isWin = creditedWinForAnalyst(trade.analysis, trade.outcome === 'WIN', provider);
            countResult(rebuilt, provider, trade.analysis.confidence || 'Medium', isWin);
        }
    }

    const existing = loadCalibrationData();
    const merged = { providers: { ...existing.providers, ...rebuilt }, lastUpdated: new Date().toISOString() };
    const changed = JSON.stringify(existing.providers) !== JSON.stringify(merged.providers);
    if (changed) saveCalibrationData(merged);
    else cacheCalibrationData(merged);
};

export interface ProviderCalibrationSummary {
    provider: string;
    /** The mean of (stated chance − result)². Lower is better, and 0.25 is guessing. */
    brierScore: number | null;
    samples: number;
    /** In percent points, for "High": the stated chance minus the real win rate. Positive means too confident. */
    highGap: number | null;
    verdict: 'calibrated' | 'overconfident' | 'underconfident' | 'insufficient-data';
}

const summarize = (provider: string, buckets: ConfidenceBuckets): ProviderCalibrationSummary => {
    let squaredErrors = 0;
    let samples = 0;
    for (const key of ['high', 'medium', 'low'] as const) {
        const bucket = buckets[key];
        if (!bucket || bucket.total === 0) continue;
        const chance = STATED_CHANCE[key];
        squaredErrors += bucket.wins * (1 - chance) ** 2 + (bucket.total - bucket.wins) * chance ** 2;
        samples += bucket.total;
    }

    const { high } = buckets;
    const highGap = high.total > 0
        ? Math.round((STATED_CHANCE.high * 100 - (high.wins / high.total) * 100) * 10) / 10
        : null;

    let verdict: ProviderCalibrationSummary['verdict'] = 'insufficient-data';
    if (samples >= 5 && highGap !== null && high.total >= 3) {
        if (highGap > 12) verdict = 'overconfident';
        else if (highGap < -12) verdict = 'underconfident';
        else verdict = 'calibrated';
    }
    return {
        provider,
        brierScore: samples > 0 ? Math.round((squaredErrors / samples) * 10000) / 10000 : null,
        samples,
        highGap,
        verdict,
    };
};

export const getCalibrationSummaries = (): ProviderCalibrationSummary[] =>
    Object.entries(loadCalibrationData().providers).map(([provider, buckets]) => summarize(provider, buckets));
