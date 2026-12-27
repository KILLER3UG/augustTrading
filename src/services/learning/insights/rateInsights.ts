/** The insights as the Learning page shows them, and the trader's thumbs up or down on one. */

import type { AttributedInsight } from '../../../types';
import { AIProvider } from '../../../types/enums';
import { flushInsightWrites, loadInsights, saveInsight } from './insightStore';

const MAX_TOP_INSIGHTS = 10;

/** Records whether an insight helped. Its quality is the share of helpful ratings, 0–100. Resolves once it is saved. */
export const rateInsight = async (id: string, wasHelpful: boolean): Promise<void> => {
    const insight = loadInsights().find(i => i.id === id);
    if (!insight) return;
    const timesHelpful = insight.timesHelpful + (wasHelpful ? 1 : 0);
    const timesNotHelpful = (insight.timesNotHelpful ?? 0) + (wasHelpful ? 0 : 1);
    saveInsight({
        ...insight,
        wasValidated: true,
        timesHelpful,
        timesNotHelpful,
        qualityScore: Math.round((timesHelpful / (timesHelpful + timesNotHelpful)) * 100),
    });
    await flushInsightWrites();
};

const providerName = ({ sourceProvider }: AttributedInsight): string =>
    typeof sourceProvider === 'string' ? sourceProvider : AIProvider[sourceProvider] || 'Unknown';

export interface InsightSummary {
    total: number;
    byProvider: Record<string, { count: number; avgQuality: number }>;
    /** Best first. */
    top: AttributedInsight[];
}

export const summarizeInsights = (): InsightSummary => {
    const insights = loadInsights();
    const qualities: Record<string, number[]> = {};
    for (const insight of insights) (qualities[providerName(insight)] ??= []).push(insight.qualityScore);
    return {
        total: insights.length,
        byProvider: Object.fromEntries(Object.entries(qualities).map(([provider, scores]) =>
            [provider, { count: scores.length, avgQuality: Math.round(scores.reduce((sum, q) => sum + q, 0) / scores.length) }])),
        top: [...insights].sort((a, b) => b.qualityScore - a.qualityScore).slice(0, MAX_TOP_INSIGHTS),
    };
};
