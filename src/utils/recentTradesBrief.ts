/**
 * The last trades as text for a model: a line of totals and one line per trade. The list is sorted by time, since the
 * log is not. Dollars and percent are never added up together, because some trades carry only one of the two.
 */

import { LoggedTrade } from '../types';
import { countedOutcome, countedOutcomeText, countedR } from './countedResult';
import { computeJournalStats, decidedAtOf } from './journalAnalytics';
import { phtDayKey } from './timezone';

export const RECENT_TRADES_WINDOW = 20;

interface TradeLogFilter {
    coin?: string;
    outcome?: string;
    strategy?: string;
    /** `logged` is when the trade was saved, `decided` when the choice was made. The default is `decided`. */
    by?: 'logged' | 'decided';
    since?: string;
    limit?: number;
}

export interface TradeLogRow {
    id: string;
    loggedAt: string;
    decidedAt: string;
    symbol: string;
    direction: string;
    outcome: string;
    pnlDollars?: number;
    pnlPercent?: number;
    realizedR?: number;
    strategy?: string;
    tags: string[];
    line: string;
}

interface RecentTradesBrief {
    rows: TradeLogRow[];
    /** Trades that won or lost. */
    decided: number;
    wins: number;
    losses: number;
    /** Open, skipped or never filled. They don't count in the win rate. */
    unresolved: number;
    /** In percent of `decided`. Null without one. */
    winRate: number | null;
    /** Over the trades that have it. Null when none do. */
    avgRealizedR: number | null;
    /** Over the trades that have it. Null when none do. */
    netPnLDollars: number | null;
    /** With leverage, over the trades that have it. */
    netPnLPercent: number | null;
    /** Wins in a row, or losses in a row as a negative number. */
    streak: number;
    /** When the oldest and the newest trade were saved. */
    from: string | null;
    to: string | null;
}

const UNPARSEABLE = 0;

/** Trades without a readable time come first. */
const decidedTime = (t: LoggedTrade): number => {
    const ms = Date.parse(decidedAtOf(t));
    return Number.isFinite(ms) ? ms : UNPARSEABLE;
};

/** Falls back to the time of the decision for old rows. */
const loggedTime = (t: LoggedTrade): number => {
    const ms = Date.parse(t.timestamp ?? '');
    return Number.isFinite(ms) ? ms : decidedTime(t);
};

const mean = (nums: number[]): number | null =>
    nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;

const sum = (nums: number[]): number | null =>
    nums.length ? nums.reduce((a, b) => a + b, 0) : null;

const round = (n: number | null, places = 2): number | null =>
    n === null || !Number.isFinite(n) ? null : Math.round(n * 10 ** places) / 10 ** places;

/** The trader's day, not the UTC day. */
const dayKey = (iso: string): string => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? phtDayKey(ms) : '';
};

const sameDay = (a: string, b: string): boolean => !!a && !!b && dayKey(a) === dayKey(b) && dayKey(a) !== '';

/** The newest `limit` trades that match, oldest first. */
export const selectRecentTrades = (trades: LoggedTrade[], filter: TradeLogFilter = {}): LoggedTrade[] => {
    const coin = filter.coin?.trim().toUpperCase();
    const outcome = filter.outcome?.trim().toUpperCase();
    const strategy = filter.strategy?.trim().toLowerCase();
    const sinceMs = filter.since ? Date.parse(filter.since) : NaN;
        const clock = filter.by === 'logged' ? loggedTime : decidedTime;

    const kept = (trades ?? []).filter(t => {
        if (coin) {
            const symbol = (t.analysis?.coinName ?? '').toUpperCase();
            // "BTC" also finds "BTCUSDT".
            if (symbol !== coin && !symbol.startsWith(coin)) return false;
        }
        if (outcome && (t.outcome ?? '').toUpperCase() !== outcome && (countedOutcome(t) ?? '').toUpperCase() !== outcome) return false;
        if (strategy) {
            const row = (t.analysis?.strategy ?? '').toLowerCase();
            const family = (t.analysis?.strategyFamily ?? '').toLowerCase();
            if (!row.includes(strategy) && family !== strategy) return false;
        }
    if (Number.isFinite(sinceMs) && clock(t) < sinceMs) return false;
        return true;
    });

    const limit = filter.limit ?? RECENT_TRADES_WINDOW;
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const sorted = [...kept].sort((a, b) => clock(a) - clock(b));
    return sorted.slice(Math.max(0, sorted.length - Math.floor(limit)));
};

const rowLine = (row: Omit<TradeLogRow, 'line'>): string => {
    const pnl = row.pnlDollars !== undefined
        ? ` · $${row.pnlDollars.toFixed(2)}`
        : row.pnlPercent !== undefined
            ? ` · ${row.pnlPercent >= 0 ? '+' : ''}${row.pnlPercent.toFixed(1)}%`
            : ' · pnl not captured';
    const r = typeof row.realizedR === 'number'
        ? ` · ${row.realizedR >= 0 ? '+' : ''}${row.realizedR.toFixed(2)}R`
        : '';
    const strategy = row.strategy ? ` · ${row.strategy}` : '';
    const tags = row.tags.length ? ` · [${row.tags.join(',')}]` : '';
    return `${row.loggedAt || row.decidedAt || '—'} ${row.symbol} ${row.direction} ${row.outcome}${pnl}${r}${strategy}${tags}`;
};

export const buildRecentTradesBrief = (trades: LoggedTrade[]): RecentTradesBrief => {
    const ordered = [...(trades ?? [])].sort((a, b) => loggedTime(a) - loggedTime(b));
    const rows: TradeLogRow[] = ordered.map(t => {
        const realizedR = typeof t.realizedR === 'number' ? countedR(t) : undefined;
        const tags = [
            ...(t.mistakeTags ?? []),
            ...(t.rootCauseClass ? [t.rootCauseClass] : []),
        ];
        const base: Omit<TradeLogRow, 'line'> = {
            id: t.id,
            loggedAt: t.timestamp,
            decidedAt: decidedAtOf(t),
            symbol: t.analysis?.coinName ?? '—',
            direction: t.analysis?.direction ?? '—',
            outcome: countedOutcomeText(t) ?? '—',
            ...(typeof t.pnlAmount === 'number' ? { pnlDollars: t.pnlAmount } : {}),
            ...(typeof t.pnlPercent === 'number' ? { pnlPercent: t.pnlPercent } : {}),
            ...(realizedR !== undefined ? { realizedR } : {}),
            ...(t.analysis?.strategy ? { strategy: t.analysis.strategy } : {}),
            tags,
        };
        return { ...base, line: rowLine(base) };
    });

    const stats = computeJournalStats(ordered);
    const dollarRows = ordered.filter(t => typeof t.pnlAmount === 'number');
    const percentRows = ordered.filter(t => typeof t.pnlPercent === 'number');

    return {
        rows,
        decided: stats.wins + stats.losses,
        wins: stats.wins,
        losses: stats.losses,
        unresolved: ordered.length - (stats.wins + stats.losses),
        winRate: stats.wins + stats.losses > 0 ? stats.winRate : null,
        avgRealizedR: round(mean(rows.flatMap(r => r.realizedR ?? []))),
        netPnLDollars: round(sum(dollarRows.map(t => t.pnlAmount as number))),
        netPnLPercent: round(sum(percentRows.map(t => t.pnlPercent as number)), 1),
        streak: stats.currentStreak,
        // The same time that the rows show.
        from: rows[0]?.loggedAt || rows[0]?.decidedAt || null,
        to: rows[rows.length - 1]?.loggedAt || rows[rows.length - 1]?.decidedAt || null,
    };
};

/**
 * The trades without win rate, streak or total. An analyst can check a claim with it, and isn't pushed by "three losses
 * in a row". Those who judge the trader's form get `tallyLine`.
 */
export const neutralRowsText = (brief: RecentTradesBrief): string => {
    if (brief.rows.length === 0) return 'Logged trades: none.';
    const day = (iso: string): string => dayKey(iso) || iso.slice(0, 10);
    return [
        `Logged trades, oldest first (${brief.rows.length}):`,
        ...brief.rows.map(r => {
            const r_ = typeof r.realizedR === 'number'
                ? ` ${r.realizedR >= 0 ? '+' : ''}${r.realizedR.toFixed(2)}R`
                : '';
            const pnl = typeof r.pnlDollars === 'number' ? ` $${r.pnlDollars.toFixed(2)}`
                : typeof r.pnlPercent === 'number' ? ` ${r.pnlPercent >= 0 ? '+' : ''}${r.pnlPercent.toFixed(1)}%`
                    : '';
            return `- ${day(r.decidedAt)} ${r.symbol} ${r.direction} ${r.outcome}${pnl}${r_}${r.tags.length ? ` [${r.tags.join(',')}]` : ''}`;
        }),
    ].join('\n');
};

/** The same text always gives the same id. It is saved with a trade, so one can tell later which text the model saw. */
export const briefFingerprint = (text: string): string => {
    let h = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
};

const money = (n: number): string => `${n >= 0 ? '+' : '-'}$${Math.abs(n).toFixed(2)}`;

/** The totals in one line. */
export const tallyLine = (brief: RecentTradesBrief, title = `Last ${RECENT_TRADES_WINDOW} logged trades`): string => {
    if (brief.rows.length === 0) return `${title}: none logged.`;
    const parts = [
        `${title}${brief.from && brief.to ? ` (${sameDay(brief.from, brief.to) ? dayKey(brief.to) : `${dayKey(brief.from)} → ${dayKey(brief.to)}`})` : ''}`,
        `${brief.wins}W/${brief.losses}L`,
        brief.winRate === null ? 'no settled trades' : `${brief.winRate.toFixed(1)}% win rate`,
        brief.avgRealizedR === null
            ? 'no price-measured R yet'
            : `avg realized R ${brief.avgRealizedR >= 0 ? '+' : ''}${brief.avgRealizedR.toFixed(2)}`,
        brief.netPnLDollars === null
            ? 'no dollar PnL captured'
            : `net ${money(brief.netPnLDollars)}`,
        brief.netPnLPercent === null
            ? null
            : `net ${brief.netPnLPercent >= 0 ? '+' : ''}${brief.netPnLPercent.toFixed(1)}% (leveraged)`,
        brief.streak === 0
            ? null
            : `streak ${Math.abs(brief.streak)}${brief.streak > 0 ? 'W' : 'L'}`,
        brief.unresolved > 0 ? `${brief.unresolved} open/skipped` : null,
    ].filter(Boolean);
    return `${parts.join(', ')}.`;
};

/** One paragraph: a tally line then one line per trade. Prompt-safe and flat. */
