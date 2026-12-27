/** The higher-timeframe readings a post-mortem gets: price, indicators, funding and open interest near the close. */

import type { TrackedContextPoint, TrackedPosition } from '../../types/tracking';
import { fetchFundingRate, fetchFuturesOHLCV, fetchOpenInterest } from '../analysis/MarketDataService';
import { calculateIndicators } from '../analysis/TechnicalAnalysisService';
import { CONTEXT_TIMEFRAMES } from './diagnosisPacket';
import { finite } from './positionBasics';
import { downsampleContext } from './trackedPath';

const CONTEXT_CANDLES = 300;
const MIN_CANDLES = 30;
/** Fewer bars than this before the close make the indicators unreliable. */
const MIN_BARS_BEFORE_CLOSE = 20;

const byTimeframe = (a: TrackedContextPoint, b: TrackedContextPoint): number =>
    CONTEXT_TIMEFRAMES.indexOf(a.timeframe) - CONTEXT_TIMEFRAMES.indexOf(b.timeframe);

/** The reading of one timeframe at the close, or null when there is not enough history. */
const readTimeframe = async (
    symbol: string,
    timeframe: TrackedContextPoint['timeframe'],
    closedAt: number,
): Promise<TrackedContextPoint | null> => {
    const bars = await fetchFuturesOHLCV(symbol, timeframe, CONTEXT_CANDLES);
    if (bars.length < MIN_CANDLES) return null;
    const after = bars.findIndex(bar => !(bar.time <= closedAt));
    const index = after === -1 ? bars.length - 1 : after - 1;
    if (index < MIN_BARS_BEFORE_CLOSE) return null;
    const bar = bars[index];
    const read = calculateIndicators(bars.slice(0, index + 1));
    const indicators = Object.fromEntries(Object.entries({
        ema20: read.ema.ema20,
        ema50: read.ema.ema50,
        rsi14: read.rsi.rsi14,
        atrPercent: read.atrPercent,
        macdHistogram: read.macd.histogram,
    }).filter(([, value]) => finite(value)));
    return {
        at: bar.time,
        timeframe,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        ...(finite(bar.volume) ? { volume: bar.volume } : {}),
        ...(Object.keys(indicators).length > 0 ? { indicators } : {}),
    };
};

/**
 * The position's stored readings plus fresh ones, up to the storage limit. Funding and open interest are the
 * current values, not those at the close. A reading that fails is left out, and the packet says "not captured".
 */
export const collectDiagnosisContext = async (
    position: TrackedPosition,
): Promise<ReturnType<typeof downsampleContext>> => {
    const closedAt = position.closedAt ?? position.exit?.at ?? Date.now();
    const [funding, interest] = await Promise.all([
        fetchFundingRate(position.symbol).catch(() => null),
        fetchOpenInterest(position.symbol).catch(() => null),
    ]);
    const read = await Promise.all(CONTEXT_TIMEFRAMES.map(timeframe =>
        readTimeframe(position.symbol, timeframe, closedAt).catch(() => null)));
    const fresh = read.filter(point => point !== null).map(point => (point.timeframe === '1h'
        ? {
            ...point,
            ...(finite(funding) ? { funding } : {}),
            ...(interest && finite(interest.oiValue) && interest.oiValue > 0 ? { openInterest: interest.oiValue } : {}),
        }
        : point));
    const byBar = new Map([...position.context, ...fresh].map(point => [`${point.timeframe}:${point.at}`, point]));
    return downsampleContext([...byBar.values()].sort(byTimeframe));
};
