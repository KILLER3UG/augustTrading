import { normalizeSymbol } from '../MarketDataService';
import { intervalMsOf } from '../../../utils/chartIntervals';
import { atr14 } from '../../market/structure/candles';
import { UTC_DAY_MS, utcDayStart, utcWeekStart } from '../../market/sessionConvention';
import { nakedPocs, pricePositionVsValue, sessionPocs } from '../../market/volumeProfileCore';
import { anchoredSlice } from '../../market/vwapCore';
import { buildVolumeProfile } from '../../trade/rustQuantBridge';
import type { Kline } from '../../../types/message';
import { fetchRange, fetchRangeDetailed, fetchRecentCandles } from './closedCandles';
import {
    answer, atrsBetween, fetchFailed, FUTURES_VENUE, refuse, round2, roundPrice, type ToolCall,
} from './toolAnswer';

/** `volume_profile`: where the volume of a period traded. `naked_pocs`: old volume peaks the price has not touched since. */

export type ProfileAnchor = 'session' | 'day' | 'week' | 'visible' | 'swing' | 'custom';

/** `session` is the UTC day so far. `day` is all of yesterday, without any candle of today. */
export const volumeProfileDayWindow = (
    anchor: 'session' | 'day',
    asofMs: number,
): { start: number; end: number; label: 'current_utc_day' | 'previous_utc_day' } => {
    const todayStart = utcDayStart(asofMs);
    return anchor === 'session'
        ? { start: todayStart, end: asofMs, label: 'current_utc_day' }
        : { start: todayStart - UTC_DAY_MS, end: todayStart, label: 'previous_utc_day' };
};

const ANCHOR_TF: Readonly<Record<ProfileAnchor, string>> = {
    session: '5m', day: '5m', week: '1h', visible: '15m', swing: '1h', custom: '15m',
};

const profileWindow = async (
    anchor: ProfileAnchor, symbol: string, tf: string, customTime: number, asofMs: number,
): Promise<{ label: string; candles: Kline[] }> => {
    switch (anchor) {
        case 'session':
        case 'day': {
            const { start, end, label } = volumeProfileDayWindow(anchor, asofMs);
            return { label, candles: await fetchRange(symbol, tf, start, end) };
        }
        case 'week':
            return { label: 'current_week_utc', candles: await fetchRange(symbol, tf, utcWeekStart(asofMs), asofMs) };
        case 'visible':
            return { label: 'visible_range_300', candles: await fetchRecentCandles(symbol, tf, 300, asofMs) };
        case 'swing': {
            const candles = await fetchRecentCandles(symbol, tf, 200, asofMs);
            return { label: 'since_swing_high', candles: anchoredSlice(candles, 'swing_high') ?? candles };
        }
        case 'custom':
            return { label: 'custom', candles: await fetchRange(symbol, tf, customTime, asofMs) };
    }
};

export const runVolumeProfileTool = async (
    symbolInput: string,
    anchor: ProfileAnchor = 'session',
    bins: number = 48,
    customTime?: number,
    asofMs: number = Date.now(),
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const tf = ANCHOR_TF[anchor];
    const call: ToolCall = {
        tool: 'volume_profile', asof: asofMs, symbol, tf, params: { anchor, bins }, notes: [FUTURES_VENUE], evidence: 'structural',
    };
    if (anchor === 'custom' && !Number.isFinite(customTime)) {
        return refuse(call, 0, 'custom anchor needs customTime (ms epoch)');
    }
    try {
        const { label, candles } = await profileWindow(anchor, symbol, tf, customTime ?? 0, asofMs);
        // The 'day' window is yesterday, so today's price and range come from the newest candles.
        const recent = anchor === 'day'
            ? await fetchRange(symbol, tf, asofMs - 100 * (intervalMsOf(tf) ?? 0), asofMs)
            : candles;
        const atr = atr14(recent);
        const profile = await buildVolumeProfile(candles, { bins });
        if (!profile || !(atr > 0)) {
            return refuse(call, candles.length, Math.min(candles.length, recent.length) < 5
                ? 'fewer than 5 closed candles in the anchor window'
                : 'profile degenerate (single-price window)');
        }
        if (!profile.buySellKnown) call.notes.push('some candles lack taker-buy volume — bin buy/sell split omitted');
        const last = recent[recent.length - 1].close;
        const position = pricePositionVsValue(profile, last);
        const node = ({ price, volume }: { price: number; volume: number }): object => ({ price: roundPrice(price), volume });
        const { developingPoc } = profile;
        const pocAtrs = atrsBetween(last, profile.poc, atr);
        return answer(call, candles.length, {
            params: { anchor, bins, window: label },
            values: {
                window: label,
                price: roundPrice(last),
                poc: roundPrice(profile.poc),
                value_area_high: roundPrice(profile.valueAreaHigh),
                value_area_low: roundPrice(profile.valueAreaLow),
                hvn: profile.hvn.map(node),
                lvn: profile.lvn.map(node),
                developing_poc: developingPoc && {
                    early: roundPrice(developingPoc.early), now: roundPrice(developingPoc.now), migration: developingPoc.migration,
                },
                price_position: position,
                total_volume: profile.totalVolume,
                bin_count: profile.bins.length,
                // The bins themselves are left out: 200 of them are about 11,000 characters, and the answer may have
                // 3,600. For the shape, `get_chart_view` draws the profile.
                bins_omitted: profile.bins.length,
            },
            distancesAtr: {
                poc: pocAtrs,
                value_area_high: atrsBetween(last, profile.valueAreaHigh, atr),
                value_area_low: atrsBetween(last, profile.valueAreaLow, atr),
            },
            summary: `price ${position.replace('_', ' ')} the ${label} value area; POC ${roundPrice(profile.poc)} (${pocAtrs} ATR away), POC migration ${developingPoc?.migration ?? 'n/a'}`,
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};

// ── naked_pocs ──────────────────────────────────────────────────────────────

/** The closed days or weeks before `asofMs`, newest first. */
const closedPeriods = (
    granularity: 'day' | 'week', count: number, asofMs: number,
): Array<{ label: string; startMs: number; endMs: number }> => {
    const length = granularity === 'day' ? UTC_DAY_MS : 7 * UTC_DAY_MS;
    const current = granularity === 'day' ? utcDayStart(asofMs) : utcWeekStart(asofMs);
    const name = granularity === 'day' ? 'session' : 'week';
    return Array.from({ length: count }, (_, i) => {
        const startMs = current - (i + 1) * length;
        return { label: `${name}_${new Date(startMs).toISOString().slice(0, 10)}`, startMs, endMs: startMs + length };
    });
};

interface NakedRow { poc: number; distance: number; distance_atr: number | null; side: 'above' | 'below' }

/** The naked POCs of the closed periods, and how many periods had enough candles. */
const readNakedPocs = (
    periods: ReturnType<typeof closedPeriods>, candles: Kline[], atr: number, asofMs: number, bins?: number,
): { scanned: number; last: number; naked: Array<{ label: string; row: NakedRow }> } => {
    const pocs = sessionPocs(periods, candles, bins);
    const last = candles[candles.length - 1]?.close ?? 0;
    const after = candles.filter(c => c.time >= (periods[0]?.endMs ?? 0));
    const naked = nakedPocs(pocs, after, asofMs).map(({ label, poc }) => ({
        label,
        row: {
            poc: roundPrice(poc),
            distance: round2(Math.abs(last - poc)),
            distance_atr: atr > 0 ? atrsBetween(last, poc, atr) : null,
            side: poc >= last ? 'above' as const : 'below' as const,
        },
    }));
    return { scanned: pocs.length, last: roundPrice(last), naked };
};

const nakedByDay = async (call: ToolCall, lookback: number): Promise<string> => {
    const { symbol, tf, asof } = call;
    const range = await fetchRangeDetailed(symbol, tf, utcDayStart(asof) - (lookback + 1) * UTC_DAY_MS, asof);
    const { candles } = range;
    const clipped = range.truncated
        ? `lookback CLIPPED by the fetch budget: requested ~${Math.round(range.requestedSpanDays)} days, delivered the NEWEST ~${Math.round(range.deliveredSpanDays)} days (${candles.length} bars) — the oldest sessions were dropped`
        : '';
    if (clipped) call.notes.push(clipped);
    if (candles.length < 50) {
        return refuse(call, candles.length, `not enough 5m candles for ${lookback} sessions (${candles.length})${clipped ? ` — ${clipped}` : ''}`);
    }
    const { scanned, last, naked } = readNakedPocs(closedPeriods('day', lookback, asof), candles, atr14(candles.slice(-100)), asof);
    const nearest = naked[0]?.row;
    return answer(call, candles.length, {
        values: {
            reference_price: last,
            sessions_scanned: scanned,
            naked: naked.map(({ label, row }) => ({ session: label, ...row })),
        },
        distancesAtr: Object.fromEntries(naked.map(({ label, row }) => [label, row.distance_atr])),
        summary: nearest
            ? `${naked.length} unvisited POC(s) from the last ${scanned} sessions; nearest ${nearest.distance_atr ?? '?'} ATR ${nearest.side}`
            : `no naked POCs in the last ${scanned} sessions — all visited`,
    });
};

const nakedByWeek = async (call: ToolCall, lookback: number): Promise<string> => {
    const { symbol, tf, asof } = call;
    const candles = await fetchRange(symbol, tf, utcWeekStart(asof) - lookback * 7 * UTC_DAY_MS, asof);
    const { scanned, last, naked } = readNakedPocs(closedPeriods('week', lookback, asof), candles, atr14(candles.slice(-120)), asof, 60);
    const nearest = naked[0]?.row;
    return answer(call, candles.length, {
        values: {
            reference_price: last,
            weeks_scanned: scanned,
            naked: naked.map(({ label, row: { poc, distance_atr, side } }) => ({ week: label, poc, distance_atr, side })),
        },
        distancesAtr: Object.fromEntries(naked.map(({ label, row }) => [label, row.distance_atr])),
        summary: nearest
            ? `${naked.length} unvisited weekly POC(s); nearest ${nearest.distance_atr ?? '?'} ATR ${nearest.side}`
            : `no naked weekly POCs in the last ${scanned} weeks`,
    });
};

export const runNakedPocsTool = async (
    symbolInput: string,
    granularity: 'day' | 'week' = 'day',
    lookback: number = 5,
    asofMs: number = Date.now(),
): Promise<string> => {
    const isDay = granularity === 'day';
    const call: ToolCall = {
        tool: 'naked_pocs', asof: asofMs, symbol: normalizeSymbol(symbolInput), tf: isDay ? '5m' : '1h',
        params: { granularity, lookback }, notes: [FUTURES_VENUE], evidence: 'documented',
    };
    try {
        return await (isDay ? nakedByDay : nakedByWeek)(call, lookback);
    } catch (error) {
        return fetchFailed(call, error);
    }
};
