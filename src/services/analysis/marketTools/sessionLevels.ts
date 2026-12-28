import { normalizeSymbol } from '../MarketDataService';
import { dedupeLevels, priorPeriodLevels, roundNumberRows, sessionLevelRows } from '../../market/levelsCore';
import { previousPeriods, UTC_DAY_MS, utcDayStart } from '../../market/sessionConvention';
import { atr14 } from '../../market/structure/candles';
import { fetchRange } from './closedCandles';
import { answer, fetchFailed, FUTURES_VENUE, type ToolCall } from './toolAnswer';

/** The highs and lows of trading sessions and of the last day, week and month, and round numbers near the price. */

interface SessionLevelsPayload {
    /** The last closed price, or 0 without candles. */
    reference: number;
    atr: number | null;
    rows: Array<{
        label: string;
        price: number;
        distance: number;
        distance_atr: number | null;
        touches: number;
        side: 'above' | 'below';
    }>;
    windows_used: string[];
}

/** Touches of a level are counted over these days. */
const RECENT_DAYS = 35;

/** `get_key_levels` adds these to its own levels. */
export const buildSessionLevels = async (
    symbolInput: string,
    asofMs: number = Date.now(),
): Promise<SessionLevelsPayload> => {
    const ranges = previousPeriods(asofMs);
    const recentStart = utcDayStart(asofMs) - RECENT_DAYS * UTC_DAY_MS;
    // Late in a month, the previous month began before the recent days.
    const all = await fetchRange(normalizeSymbol(symbolInput), '1h', Math.min(recentStart, ranges.prev_month.startMs), asofMs);
    const candles = all.filter(c => c.time >= recentStart);
    const last = candles.at(-1)?.close;
    if (last === undefined) return { reference: 0, atr: null, rows: [], windows_used: [] };
    const atr = atr14(candles.slice(-100)) || null;
    const tolerance = atr && atr > 0 ? 0.15 * atr : last * 0.0015;
    const periods = Object.values(ranges).map(range => ({
        range,
        candles: all.filter(c => c.time >= range.startMs && c.time < range.endMs),
    }));
    // Of levels close together the first stays, so a session's high keeps its name when a round number is next to it.
    const rows = dedupeLevels([
        ...sessionLevelRows(candles, asofMs, last, atr, tolerance),
        ...priorPeriodLevels(periods, last, atr, tolerance, candles),
        ...roundNumberRows(last, atr, tolerance, candles, 2),
    ], tolerance);
    return {
        reference: last,
        atr,
        rows: rows.map(({ label, price, distance, distanceAtr, touches, side }) =>
            ({ label, price, distance, distance_atr: distanceAtr, touches, side })),
        windows_used: periods.filter(p => p.candles.length > 0).map(p => p.range.label),
    };
};

/** The same levels as a normal tool answer, for `draw_tool_levels`: `get_key_levels` answers in a shape of its own. */
export const runKeyLevelsEnvelope = async (symbolInput: string, asofMs: number = Date.now()): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const call: ToolCall = {
        tool: 'get_key_levels', asof: asofMs, symbol, tf: '1h', params: {}, evidence: 'structural',
        notes: [FUTURES_VENUE, 'session-levels frame only — the R/S/VWAP ladder lives in the get_key_levels desk tool'],
    };
    try {
        const levels = await buildSessionLevels(symbol, asofMs);
        const count = levels.rows.length;
        return answer(call, count, {
            values: { session_levels: levels },
            summary: `${count} session level(s)`,
            ...(count === 0 ? { reason: 'no candle coverage for the day/week/month windows' } : {}),
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};
