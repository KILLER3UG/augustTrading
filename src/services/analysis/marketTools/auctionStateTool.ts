import { normalizeSymbol } from '../MarketDataService';
import { dayType, failedIbExtension, initialBalance, openType, poorEdges, vaRotationSetup } from '../../market/auctionCore';
import { atr14 } from '../../market/structure/candles';
import { UTC_DAY_MS, utcDayStart } from '../../market/sessionConvention';
import { buildVolumeProfile } from '../../trade/rustQuantBridge';
import { fetchRange } from './closedCandles';
import {
    answer, atrsBetween, fetchFailed, FUTURES_VENUE, refuse, round2, roundPrice, type ToolCall,
} from './toolAnswer';

/** `auction_state`: how the UTC day opened, its first hour (the initial balance), and how it compares with yesterday. */

const PRIOR_DAYS = 10;

const auctionSummary = (parts: {
    open?: string; day?: string; ibWidthAtr: number | null; failed: 'upside' | 'downside' | null; poor: 'poor high' | 'poor low' | null;
}): string => [
    `${parts.open ?? 'open n/a'} open`,
    `${parts.day ?? 'day n/a'} day`,
    `IB ${parts.ibWidthAtr} ATR`,
    parts.failed && `FAILED ${parts.failed} extension`,
    parts.poor,
].filter(Boolean).join(', ');

export const runAuctionStateTool = async (
    symbolInput: string,
    asofMs: number = Date.now(),
): Promise<string> => {
    const symbol = normalizeSymbol(symbolInput);
    const call: ToolCall = {
        tool: 'auction_state', asof: asofMs, symbol, tf: '5m', params: {}, evidence: 'documented',
        notes: [
            FUTURES_VENUE,
            'session convention: UTC day; initial balance = 00:00–01:00 UTC; sessions DST-shifted (see sessionConvention)',
        ],
    };
    try {
        const day = utcDayStart(asofMs);
        const today = await fetchRange(symbol, '5m', day, asofMs);
        const prior = await fetchRange(symbol, '5m', day - PRIOR_DAYS * UTC_DAY_MS, day);
        const all = [...prior, ...today];
        const atr = atr14(all.slice(-100));
        if (today.length < 2 || !(atr > 0)) {
            return refuse(call, today.length, 'fewer than 2 closed candles in the UTC day so far');
        }
        const ib = initialBalance(today, prior, atr, asofMs);
        if (!ib) return refuse(call, today.length, 'initial balance not formed yet (no closed candles in 00:00–01:00 UTC)');

        const yesterday = prior.filter(c => c.time >= day - UTC_DAY_MS);
        const yesterdayRange = yesterday.length > 0
            ? { high: Math.max(...yesterday.map(c => c.high)), low: Math.min(...yesterday.map(c => c.low)) }
            : null;
        const open = openType(today, yesterdayRange, atr, asofMs);
        const kind = dayType(today, ib, atr, asofMs);
        const extension = failedIbExtension(today, ib, atr, asofMs);
        const todayProfile = await buildVolumeProfile(today, { bins: 48 });
        const edges = todayProfile && poorEdges(todayProfile);
        const rotation = vaRotationSetup(today, await buildVolumeProfile(yesterday, { bins: 48 }), asofMs);
        const last = today[today.length - 1].close;
        return answer(call, all.length, {
            values: {
                utc_day: new Date(day).toISOString().slice(0, 10),
                price: roundPrice(last),
                initial_balance: {
                    high: roundPrice(ib.high), low: roundPrice(ib.low),
                    width_atr: ib.widthAtr,
                    width_percentile: ib.widthPercentile,
                    prior_days_used: ib.priorDaysUsed,
                },
                open_type: open && { type: open.type, confidence: open.confidence, detail: open.detail },
                day_type: kind && { type: kind.type, confidence: kind.confidence, range_vs_ib: kind.rangeVsIb, detail: kind.detail },
                failed_ib_extension: {
                    side: extension.side, max_extension_atr: extension.maxExtensionAtr, failed: extension.failed, detail: extension.detail,
                },
                edges: edges && { poor_high: edges.poorHigh, poor_low: edges.poorLow, detail: edges.detail },
                value_rotation: {
                    open_vs_prior_value: rotation.openVsPriorValue,
                    reentered: rotation.reentered,
                    target: rotation.target === null ? null : roundPrice(rotation.target),
                    detail: rotation.detail,
                },
                thresholds_note: 'open/day-type thresholds are declared heuristics from auction method, not measured edges',
            },
            distancesAtr: {
                ib_high: round2((ib.high - last) / atr),
                ib_low: round2((ib.low - last) / atr),
                ...(rotation.target !== null ? { rotation_target: atrsBetween(rotation.target, last, atr) } : {}),
            },
            summary: auctionSummary({
                open: open?.type,
                day: kind?.type,
                ibWidthAtr: ib.widthAtr,
                failed: extension.failed ? (extension.side === 'above_ib_high' ? 'upside' : 'downside') : null,
                poor: edges?.poorHigh ? 'poor high' : edges?.poorLow ? 'poor low' : null,
            }),
        });
    } catch (error) {
        return fetchFailed(call, error);
    }
};
