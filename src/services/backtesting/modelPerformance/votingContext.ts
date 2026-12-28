/** The record of each analyst as text for the model that decides. */

import type { AIProvider } from '../../../types';
import { wilsonInterval95 } from '../../signals/signalAccuracy';
import { mapFamilyToKey } from './keys';
import { losingStreak } from './recentTrades';
import { ensureProviderEntry } from './record';
import { loadPerformanceData } from './store';

const PRIOR_TRADES = 10;
const MIN_RANKED_TRADES = 5;
const STREAK_WARNING_LOSSES = 3;

const winsOf = (winRatePct: number, total: number): number =>
    total > 0 && Number.isFinite(winRatePct) ? Math.round((winRatePct / 100) * total) : 0;

/**
 * The win rate as if there were 10 more trades, half of them won. One loss then gives 45% instead of 0%, and only many
 * trades move it far from 50%.
 */
export const shrunkWinRate = (winRatePct: number, total: number): number => {
    const n = Math.max(0, Math.round(total));
    return ((winsOf(winRatePct, n) + PRIOR_TRADES / 2) / (n + PRIOR_TRADES)) * 100;
};

const INSUFFICIENT_DATA = `
**⚖️ WEIGHTED VOTING: INSUFFICIENT DATA**
Not enough historical trades to establish accuracy rankings.
Treat all analyst opinions with equal weight until more data is available.
`;

const recordOf = (provider: AIProvider) => {
    const { overallStats, byFamily } = ensureProviderEntry(loadPerformanceData(), provider);
    const { winRate, total } = overallStats;
    return {
        name: provider.toUpperCase(),
        winRate: shrunkWinRate(winRate, total),
        rawWinRate: winRate,
        total,
        interval: wilsonInterval95(winsOf(winRate, total), total),
        streak: losingStreak(provider),
        byFamily,
    };
};
type AnalystRecord = ReturnType<typeof recordOf>;

/** `ranked` has the best first. */
const rankingTable = (ranked: AnalystRecord[], unranked: AnalystRecord[]): string => {
    const lines = ranked.map((r, index) => {
        const streak = r.streak >= STREAK_WARNING_LOSSES ? ` COLD STREAK (${r.streak})` : '';
        return `${index + 1}. **${r.name}**: ${r.winRate.toFixed(1)}% adjusted (raw ${r.rawWinRate.toFixed(1)}% over ${r.total} trades)  ${streak}\n`;
    });
    if (unranked.length > 0) {
        lines.push(`Unranked (fewer than ${MIN_RANKED_TRADES} trades — weigh on argument only): ${unranked.map(r => `${r.name} (${r.total})`).join(', ')}\n`);
    }
    return lines.join('');
};

const spreadInstruction = (best: AnalystRecord, worst: AnalystRecord): string => {
    const spread = best.winRate - worst.winRate;
    // When the intervals overlap, the difference may be chance and is no reason to trust one less.
    const separated = !!best.interval && !!worst.interval && best.interval.low > worst.interval.high;
    if (spread > 20 && separated) {
        return `- **Strong differentiation detected**: Weight ${best.name}'s analysis significantly higher (${spread.toFixed(0)}% accuracy advantage).
- Be skeptical of ${worst.name}'s recommendations unless strongly corroborated.
`;
    }
    if (spread > 10 && separated) {
        return `- **Moderate differentiation**: Favor ${best.name}'s analysis when opinions conflict.
`;
    }
    return `- **Similar accuracy levels**: All analysts have comparable track records. Focus on argument quality.
`;
};

const streakWarnings = (ranked: AnalystRecord[]): string => {
    const losing = ranked.filter(r => r.streak >= STREAK_WARNING_LOSSES);
    if (losing.length === 0) return '';
    return `\n** COLD STREAK WARNINGS:**\n${losing
        .map(r => `- ${r.name} is on a ${r.streak}-loss streak. Apply extra scrutiny to their recommendations.\n`)
        .join('')}`;
};

const familySpecialist = (ranked: AnalystRecord[], family: string): string => {
    const key = mapFamilyToKey(family);
    if (!key) return '';
    const rateOf = (r: AnalystRecord): number => r.byFamily[key]?.winRate || 0;
    const best = ranked.reduce((top, r) => (rateOf(r) > rateOf(top) ? r : top));
    if (!(rateOf(best) > 0)) return '';
    return `\n**${family.toUpperCase()} SPECIALIST:** ${best.name} has the highest win rate (${rateOf(best).toFixed(1)}%) for this pattern family.\n`;
};

export const generateWeightedVotingContext = (enabledProviders: AIProvider[], currentFamily?: string): string => {
    if (enabledProviders.length === 0) return '';

    const records = enabledProviders.map(recordOf);
    // One without enough trades must not look like one that always loses.
    const ranked = records.filter(r => r.total >= MIN_RANKED_TRADES).sort((a, b) => b.winRate - a.winRate);
    const unranked = records.filter(r => r.total < MIN_RANKED_TRADES);
    if (ranked.length < 2) return INSUFFICIENT_DATA;

    return `
**⚖️ WEIGHTED VOTING BASED ON HISTORICAL ACCURACY**

${rankingTable(ranked, unranked)}

**MODERATOR INSTRUCTIONS:**
${spreadInstruction(ranked[0], ranked[ranked.length - 1])}${streakWarnings(ranked)}${currentFamily ? familySpecialist(ranked, currentFamily) : ''}`.trim();
};
