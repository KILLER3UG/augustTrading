/** How the trader's past trades on one kind of setup ended. */

import type { LoggedTrade } from '../../../types';
import { baseOf } from '../../../utils/symbol';
import { filterTradesBySimulationMode, type SimulationStatsMode } from '../../tracking/paperExecution';
import { resultInR } from './resultInR';

export interface SetupRecord {
    sample: number;
    wins: number;
    losses: number;
    /** 0–1. */
    winRate: number;
    avgR: number | null;
    /** Of the newest trade. */
    lastOutcome: 'WIN' | 'LOSS' | null;
    lastDate: string | null;
    lastLesson: string | null;
}

export interface SetupFilter {
    coin?: string;
    direction?: string;
    family?: string;
    /** Paper trades are left out unless this asks for them. */
    simulationMode?: SimulationStatsMode;
}

export interface SetupConditions {
    /** All of `range:compressed`, or one part of it such as `range`. */
    regime?: string;
    /** A detector id of `scan_playbooks`. */
    playbook?: string;
    /** Paper trades are left out unless this asks for them. */
    simulationMode?: SimulationStatsMode;
}

const lowerText = (value: unknown): string | null =>
    (typeof value === 'string' && value.trim().toLowerCase()) || null;

/** The market state saved when the plan was made, `direction:volatility`. Null when none was saved. */
export const regimeOf = (trade: LoggedTrade): string | null => {
    const saved = lowerText(trade.analysis?.marketConditions?.timeframeAlignment);
    return saved?.includes(':') ? saved : null;
};

/** The playbook detector the plan came from. Null when none was saved. */
export const playbookOf = (trade: LoggedTrade): string | null => lowerText(trade.analysis?.playbookId);

const partsOf = (regime: string): string[] => regime.toLowerCase().split(':').map(s => s.trim()).filter(Boolean);

/** Whether the saved market state has every part of the wanted one. */
export const regimeMatches = (saved: string, wanted: string): boolean => {
    const have = partsOf(saved);
    const want = partsOf(wanted);
    return want.length > 0 && want.every(part => have.includes(part));
};

/** The trades won or lost on this kind of setup. Empty without a coin. */
export const tradesOnSetup = (trades: LoggedTrade[] | undefined, { coin, direction, family, simulationMode = 'real' }: SetupFilter): LoggedTrade[] => {
    if (!coin) return [];
    const wantedCoin = baseOf(coin);
    return filterTradesBySimulationMode(trades, simulationMode).filter(({ outcome, analysis }) =>
        (outcome === 'WIN' || outcome === 'LOSS')
        && baseOf(analysis?.coinName || '') === wantedCoin
        && ((direction !== 'Long' && direction !== 'Short') || analysis?.direction === direction)
        && (!family || (analysis?.detectedPatternFamily || '').toLowerCase().includes(family.toLowerCase())));
};

/** Adds up trades that were won or lost. Null when there are none. */
export const summarizeTrades = (trades: LoggedTrade[]): SetupRecord | null => {
    if (trades.length === 0) return null;
    const wins = trades.filter(t => t.outcome === 'WIN').length;
    const results = trades.map(resultInR).filter(r => r !== undefined);
    const newest = trades.reduce((a, b) => (b.timestamp || '') > (a.timestamp || '') ? b : a);
    return {
        sample: trades.length,
        wins,
        losses: trades.length - wins,
        winRate: wins / trades.length,
        avgR: results.length > 0 ? results.reduce((sum, r) => sum + r, 0) / results.length : null,
        lastOutcome: newest.outcome === 'WIN' ? 'WIN' : 'LOSS',
        lastDate: newest.timestamp || null,
        lastLesson: (newest.postMortem || '').match(/\*\*Key Lesson:\*\*\s*([^\n]+)/i)?.[1]?.trim() || null,
    };
};

/** The record on a setup. With a condition, a trade that did not save that detail is left out, never guessed. */
export const setupRecord = (
    filter: Pick<SetupFilter, 'coin' | 'direction' | 'family'>,
    trades: LoggedTrade[],
    { regime, playbook, simulationMode }: SetupConditions = {},
): SetupRecord | null =>
    summarizeTrades(tradesOnSetup(trades, { ...filter, simulationMode }).filter(trade => {
        const savedRegime = regimeOf(trade);
        return (!regime || (savedRegime !== null && regimeMatches(savedRegime, regime)))
            && (!playbook || playbookOf(trade) === playbook.toLowerCase());
    }));
