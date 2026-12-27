/** The trader's own past trades that look like the setup at hand, and the prompt block that shows them. */

import { LoggedTrade, TradeAnalysis, TradeOutcome } from '../../../types';
import { backtestSimilarSetups } from '../../backtesting/LiveBacktestService';

/** Prices and rates are percents. */
interface SimilarSetupSummary {
    total: number;
    wins: number;
    losses: number;
    winRate: number;
    avgWin: number;
    avgLoss: number;
    expectedValue: number;
    /** The newest three. `pnl` is null when the trade recorded no size of win or loss. */
    recent: { date: string; coin: string; direction: string; outcome: 'WIN' | 'LOSS'; pnl: number | null }[];
    sameCoinCount: number;
    sameCoinWinRate: number | null;
    /** Too few matches to lean on. The prompt says so, and the Learning page shows a caution. */
    isColdStart: boolean;
}

/** Fewer similar trades than this is a cold start. */
export const COLD_START_MIN = 5;
const MIN_CLOSED_TRADES = 3;

/** What is known of the setup before the model answers. */
type PendingSetup = {
    coinName?: string;
    direction?: string;
    detectedPatternFamily?: string;
    tradeType?: 'scalp' | 'swing';
};

type BacktestResult = ReturnType<typeof backtestSimilarSetups>;

const newestThree = (matches: BacktestResult['matchedTrades']): SimilarSetupSummary['recent'] =>
    [...matches]
        .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
        .slice(0, 3)
        .map(m => ({
            date: new Date(m.timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
            coin: m.coin,
            direction: m.direction,
            outcome: m.outcome as 'WIN' | 'LOSS',
            pnl: m.pnlPercent,
        }));

/** Null when the journal has nothing to compare. With `asOfMs`, only trades logged by that time count. */
export const summarizeSimilarSetups = (
    setup: PendingSetup,
    trades: LoggedTrade[],
    currentRegime?: string,
    asOfMs?: number,
): SimilarSetupSummary | null => {
    const closed = trades.filter(t =>
        (t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS)
        && (asOfMs === undefined || Date.parse(t.timestamp) <= asOfMs));
    if (closed.length < MIN_CLOSED_TRADES || !setup.coinName) return null;
    try {
        const result = backtestSimilarSetups(setup as TradeAnalysis, trades, currentRegime, { asOfMs });
        if (result.totalMatches === 0) return null;
        const wins = Math.round((result.winRate / 100) * result.totalMatches);
        const coin = setup.coinName.toUpperCase();
        const sameCoin = closed.filter(t => (t.analysis?.coinName ?? '').toUpperCase() === coin);
        const sameCoinWins = sameCoin.filter(t => t.outcome === TradeOutcome.WIN).length;
        return {
            total: result.totalMatches,
            wins,
            losses: result.totalMatches - wins,
            winRate: result.winRate,
            avgWin: result.avgWinPercent,
            avgLoss: result.avgLossPercent,
            expectedValue: result.expectedValue,
            recent: newestThree(result.matchedTrades),
            sameCoinCount: sameCoin.length,
            sameCoinWinRate: sameCoin.length > 0 ? (sameCoinWins / sameCoin.length) * 100 : null,
            isColdStart: result.totalMatches < COLD_START_MIN,
        };
    } catch (e) {
        console.warn('[SetupMemory] Similar-setup summary failed:', e);
        return null;
    }
};

/** An unknown size is named as unknown. "0.0%" would tell the model that the trade broke even. */
const pnlText = (pnl: number | null): string =>
    pnl === null ? 'magnitude unmeasured' : `${pnl > 0 ? '+' : ''}${pnl.toFixed(1)}%`;

const howFarToTrust = (s: SimilarSetupSummary): string[] => s.isColdStart
    ? [
        `⚠️ **COLD START:** only ${s.total} similar setup${s.total === 1 ? '' : 's'} logged — the history is too thin to lean on.`,
        `Do NOT raise confidence above Medium based on this history alone; treat these stats as weak corroboration, not validation.`,
    ]
    : [
        'These are REAL outcomes the user logged — the strongest evidence available. Use them to validate direction and confidence.',
        'They are context, not a veto: the current setup\'s own evidence always wins.',
    ];

/** Empty when the journal has nothing to compare. */
export const buildSimilarSetupsContext = (
    setup: PendingSetup,
    trades: LoggedTrade[],
    currentRegime?: string,
    asOfMs?: number,
): string => {
    const s = summarizeSimilarSetups(setup, trades, currentRegime, asOfMs);
    if (!s) return '';
    const lines = [
        ` **SIMILAR SETUPS FROM YOUR JOURNAL (your own logged track record for ${setup.coinName}):**`,
        `- ${s.total} similar setups · ${s.winRate.toFixed(0)}% win (${s.wins}W/${s.losses}L) · avg win +${s.avgWin.toFixed(1)}% · avg loss −${s.avgLoss.toFixed(1)}% · expected value ${s.expectedValue >= 0 ? '+' : ''}${s.expectedValue.toFixed(1)}% per trade`,
    ];
    if (s.recent.length > 0) {
        lines.push(`- Recent: ${s.recent.map(r => `${r.date} ${r.coin} ${r.direction} ${r.outcome} (${pnlText(r.pnl)})`).join(' · ')}`);
    }
    if (s.sameCoinCount > 1 && s.sameCoinWinRate !== null) {
        lines.push(`- ${setup.coinName} overall: ${s.sameCoinCount} closed trades · ${s.sameCoinWinRate.toFixed(0)}% win`);
    }
    return [...lines, '', ...howFarToTrust(s)].join('\n');
};
