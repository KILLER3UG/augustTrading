/** How often each model wins in the market regime of now, as a prompt block. */

import { LoggedTrade, TradeOutcome } from '../../../types';

/** Trades store 'ranging' and 'volatile', live readings say 'range' or 'chop'. The short stems catch both. */
const normalizeRegime = (regime?: string): string => {
    const r = (regime || '').toLowerCase();
    if (r.includes('trend')) return 'trending';
    if (r.includes('rang') || r.includes('consolidat')) return 'ranging';
    if (r.includes('volat') || r.includes('chop')) return 'volatile';
    if (r.includes('compression')) return 'compression';
    return 'unknown';
};

interface Tally { trades: number; wins: number }
/** One model: all its closed trades, and the ones in the regime of now. */
interface ModelRecord { key: string; all: Tally; inRegime: Tally }

const MAX_MODELS_SHOWN = 6;

const percent = (t: Tally): string => `${((t.wins / t.trades) * 100).toFixed(0)}%`;
const addTo = (tally: Tally, won: boolean): void => {
    tally.trades += 1;
    if (won) tally.wins += 1;
};

/** The first model on the trade, as `provider::model`. */
const modelKey = (trade: LoggedTrade): string => {
    const first = Object.entries(trade.modelsUsed ?? {})[0];
    return first ? `${first[0]}::${first[1]}` : 'unknown';
};

/** Models with enough trades in this regime come first, then those with a few, then by number of trades. */
const byRelevance = (minTrades: number) => (a: ModelRecord, b: ModelRecord): number => {
    const rank = ({ inRegime }: ModelRecord) => inRegime.trades >= minTrades ? 2 : inRegime.trades > 0 ? 1 : 0;
    return rank(b) - rank(a) || b.all.trades - a.all.trades;
};

const modelRecords = (trades: LoggedTrade[], regime: string, minTrades: number): ModelRecord[] => {
    const closed = trades.filter(t => t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS);
    const records = new Map<string, ModelRecord>();
    for (const trade of closed) {
        const key = modelKey(trade);
        const record = records.get(key) ?? { key, all: { trades: 0, wins: 0 }, inRegime: { trades: 0, wins: 0 } };
        records.set(key, record);
        const won = trade.outcome === TradeOutcome.WIN;
        addTo(record.all, won);
        if ((trade.marketRegime ?? 'unknown') === regime) addTo(record.inRegime, won);
    }
    return [...records.values()].filter(r => r.all.trades >= minTrades).sort(byRelevance(minTrades));
};

/** Empty when no model has `minTrades` closed trades. */
export const buildRegimeWeightingContext = (
    trades: LoggedTrade[],
    currentRegime?: string,
    resolveName: (key: string) => string = key => key,
    minTrades = 3,
): string => {
    const regime = normalizeRegime(currentRegime);
    const records = modelRecords(trades, regime, minTrades);
    if (records.length === 0) return '';
    const rows = records.slice(0, MAX_MODELS_SHOWN).map(({ key, all, inRegime }) => {
        const cell = inRegime.trades === 0 ? 'n/a'
            : `${percent(inRegime)} (${inRegime.trades}${inRegime.trades < minTrades ? ', thin' : ''})`;
        return `- ${resolveName(key)} — ${regime}: ${cell} · overall ${percent(all)} (${all.trades})`;
    });
    return [
        ` **MODEL TRACK RECORD BY REGIME (current regime: ${regime}):**`,
        ...rows,
        '',
        'INSTRUCTION: use the CURRENT-regime win rate as context for your own read — when it has ≥3 trades it is the most relevant sample of this regime; otherwise lean on the overall. There is no moderator weighting analysts; you are the one answering.',
    ].join('\n');
};
