/** Turns signals and logged trades into one short form, and says which mistake a loss shows. */

import { TradeOutcome } from '../../../types/enums';
import type { SignalMemoryRecipe } from '../../../types/signal';
import type { LoggedTrade } from '../../../types/trade';
import { signalEndedAt } from '../../signals/signalLedger';
import type { MistakeKind } from './types';

/** Older trades say little about the August of today. */
export const EVIDENCE_WINDOW_MS = 30 * 24 * 3600_000;

const RANGING = new Set(['range', 'ranging', 'compressed', 'compression', 'neutral']);

export interface SignalRowLike {
    signal: {
        id: string; coin: string; direction: string; emittedAt: number; expiresAt?: number; memoryRecipe?: SignalMemoryRecipe;
    };
    resolution?: {
        status: string; outcomeR: number; entryOpenR?: number; gapAdjusted?: boolean; at: number; exitAt?: number;
    };
}

export interface FinishedTrade {
    id: string;
    source: 'signal' | 'journal';
    coin: string;
    direction: string;
    /** The UTC day on which it ended, such as "2026-01-31". */
    sessionKey: string;
    at: number;
    /** Null for a logged trade. */
    outcomeR: number | null;
    won: boolean;
    /** Which set of notes the model had read. */
    recipeId?: SignalMemoryRecipe['id'];
    /** Below 0 when the entry was filled at a worse price than planned. */
    entryOpenR?: number;
    /** The price jumped over the stop. */
    gapAdjusted?: boolean;
    /** The stop was touched, and then the price reached the target. */
    stopSwept?: boolean;
    regimeAtEntry?: string;
    maeR?: number;
    /** Whether August had notes about the coin's market when the trade was made. Missing when it wasn't checked. */
    schemaPresentAtDecision?: boolean;
}

const fromSignal = ({ signal, resolution }: Required<SignalRowLike>, at: number): FinishedTrade => ({
    id: signal.id,
    source: 'signal',
    coin: signal.coin,
    direction: signal.direction,
    sessionKey: new Date(at).toISOString().slice(0, 10),
    at,
    outcomeR: resolution.outcomeR,
    won: resolution.status === 'won',
    recipeId: signal.memoryRecipe?.id,
    entryOpenR: resolution.entryOpenR,
    gapAdjusted: resolution.gapAdjusted,
});

const fromJournal = ({ id, analysis, outcome, resolutionRecord }: LoggedTrade, at: number): FinishedTrade => ({
    id,
    source: 'journal',
    coin: analysis?.coinName ?? '?',
    direction: analysis?.direction ?? '?',
    sessionKey: new Date(at).toISOString().slice(0, 10),
    at,
    outcomeR: null,
    won: outcome === TradeOutcome.WIN,
    stopSwept: resolutionRecord?.slHitThenReversedToTp,
    regimeAtEntry: resolutionRecord?.regimeAtEntry,
    maeR: resolutionRecord?.maeR,
});

/** The last 30 days, newest first. Simulated trades are left out, because they say little about the market. */
export const listFinishedTrades = (
    trades: LoggedTrade[],
    signals: SignalRowLike[],
    now: number = Date.now(),
    hadMarketNotes?: (coin: string, at: number) => boolean,
): FinishedTrade[] => {
    const cutoff = now - EVIDENCE_WINDOW_MS;
    const fromSignals = (signals ?? []).flatMap(row => {
        const at = signalEndedAt(row);
        if (!row.resolution || row.resolution.status === 'never_triggered' || at < cutoff) return [];
        return fromSignal(row as Required<SignalRowLike>, at);
    });
    const fromTrades = (trades ?? []).flatMap(trade => {
        const at = Date.parse(trade.outcomeResolvedAt ?? trade.timestamp ?? '');
        const isFinished = trade.outcome === TradeOutcome.WIN || trade.outcome === TradeOutcome.LOSS;
        if (trade.simulated === true || !isFinished || !(at >= cutoff)) return [];
        return { ...fromJournal(trade, at), schemaPresentAtDecision: hadMarketNotes?.(trade.analysis?.coinName ?? '', at) };
    });
    return [...fromSignals, ...fromTrades].sort((a, b) => b.at - a.at);
};

/** Only a loss shows a mistake, and only one that could be known at the entry. */
export const mistakesOf = (trade: FinishedTrade): MistakeKind[] => {
    if (trade.won || (trade.outcomeR !== null && trade.outcomeR >= 0)) return [];
    const { entryOpenR, maeR, regimeAtEntry = '' } = trade;
    const wasRanging = RANGING.has(regimeAtEntry.toLowerCase().trim());
    const found: Array<[MistakeKind, boolean]> = [
        ['entry-slippage', typeof entryOpenR === 'number' && entryOpenR <= -0.25],
        ['stop-gap', trade.gapAdjusted === true],
        ['stop-swept', trade.stopSwept === true],
        ['regime-trap', wasRanging && typeof maeR === 'number' && Math.abs(maeR) >= 0.9],
        ['schema-gap', trade.schemaPresentAtDecision === false],
    ];
    return found.filter(([, isTrue]) => isTrue).map(([kind]) => kind);
};
