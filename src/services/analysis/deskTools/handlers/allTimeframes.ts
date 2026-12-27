import type { Kline } from '../../../../types/message';
import { compactKlineRow } from '../../../../utils/klineRows';
import { phtStamp } from '../../../../utils/timezone';
import { fetchKlinesTagged, spotMirrorSourceNote } from '../../KlineService';
import { fetchDerivativesData, fetchMarkIndex, fetchOrderBookDepth, fetchRecentLiquidations } from '../../MarketDataService';
import { calculateIndicators } from '../../TechnicalAnalysisService';

const ALL_TIMEFRAMES = ['5m', '15m', '1h', '4h', '1d'] as const;
type Timeframe = (typeof ALL_TIMEFRAMES)[number];

const CANDLES_PER_TIMEFRAME = 60;

interface TimeframeRead {
    tf: Timeframe;
    /** Null when the request failed. */
    candles: Kline[] | null;
    source?: string;
}

interface AllTimeframesOptions {
    /** Adds the last 8 candles of each timeframe. */
    includeCandles?: boolean;
    /** For tests: where the candles come from. */
    fetchTf?: (sym: string, tf: Timeframe, limit: number) => Promise<{ candles: Kline[]; source?: string }>;
    /** For tests: leaves out the order book, funding, open interest and liquidations. */
    skipMicrostructure?: boolean;
}

/** The value is already in percent. A tiny spread must not read as zero. */
export const formatSpreadPct = (pct: number): string =>
    !Number.isFinite(pct) ? '—' : pct > 0 && pct < 0.001 ? '<0.001%' : `${pct.toFixed(3)}%`;

const validPrice = (price: number | null | undefined): number | null =>
    typeof price === 'number' && Number.isFinite(price) && price > 0 ? price : null;

const inThousands = (usd: number | undefined): string => usd ? `($${Math.round(usd / 1000)}k)` : '';

const readTimeframe = async (
    symbol: string,
    tf: Timeframe,
    fetchTf: NonNullable<AllTimeframesOptions['fetchTf']>,
): Promise<TimeframeRead> => {
    try {
        const { candles, source } = await fetchTf(symbol, tf, CANDLES_PER_TIMEFRAME);
        return { tf, candles, source };
    } catch {
        return { tf, candles: null };
    }
};

/** Order book, mark price, derivatives and liquidations. Each is null when it could not be read. */
const readMarket = (symbol: string) => Promise.all([
    fetchOrderBookDepth(symbol).catch(() => null),
    fetchMarkIndex(symbol).catch(() => null),
    fetchDerivativesData(symbol).catch(() => null),
    fetchRecentLiquidations(symbol).catch(() => null),
]);
type MarketRead = Awaited<ReturnType<typeof readMarket>>;
const NO_MARKET: MarketRead = [null, null, null, null];

type CandleReads = typeof import('../../../trade/candleFormations');

const describeTimeframe = (tf: Timeframe, klines: Kline[], includeCandles: boolean, reads: CandleReads): string => {
    const candles = klines.map(k => ({ time: k.time, open: k.open, high: k.high, low: k.low, close: k.close, volume: k.volume }));
    const ind = calculateIndicators(klines);
    const last = candles[candles.length - 1];
    const first = candles[0];
    const spanPct = first.open ? ((last.close - first.open) / first.open * 100).toFixed(2) : '0';
    const formations = reads.detectCandleFormations(candles);
    // Whole numbers are enough for an expensive coin. Below that keep every decimal, or a cheap coin's average reads as 0.
    const price = (value: number, decimals = 0): number => last.close >= 1000 ? Number(value.toFixed(decimals)) : value;
    const atr = Number.isFinite(ind.atr) && ind.atr > 0 ? ` · ATR14 ${price(ind.atr, 1)}` : '';
    return [
        `## ${tf} — ${reads.describeMarketStructure(candles)}`,
        `close ${last.close} (${spanPct}% over ${candles.length} bars) · EMA20 ${price(ind.ema.ema20)} / EMA50 ${price(ind.ema.ema50)} · RSI14 ${ind.rsi.rsi14.toFixed(1)} (${ind.rsiTrend}) · MACD ${ind.macd.trend}${atr}`,
        formations.length > 0 ? `formations: ${formations.join('; ')}` : 'formations: none named in the last 12 bars',
        ...(includeCandles ? ['candles (last 8, oldest→newest):', ...candles.slice(-8).map(compactKlineRow)] : []),
    ].join('\n');
};

const describeBook = (book: MarketRead[0]): string[] => {
    if (!book) return ['Order book unavailable (the depth fetch failed).'];
    const wall = (w: { price: number; usdValue?: number } | undefined): string | null =>
        w ? `${w.price}${inThousands(w.usdValue)}` : null;
    const buyWall = wall(book.buyWalls?.[0]);
    const sellWall = wall(book.sellWalls?.[0]);
    return [
        `Order book: bid ${book.bestBid} / ask ${book.bestAsk} · spread ${formatSpreadPct(book.spreadPercent)} · imbalance ${((book.depthImbalance ?? 0) * 100).toFixed(0)}% bid · dominant ${book.dominantSide}`,
        ...(buyWall || sellWall ? [`Walls — buy ${buyWall ?? '—'} vs sell ${sellWall ?? '—'}`] : []),
    ];
};

const describeLiquidations = (liq: MarketRead[3]): string => {
    const events = liq && Array.isArray(liq.recentEvents)
        ? (liq.recentEvents as Array<{ side?: string; price?: number; usdValue?: number }>).slice(0, 5)
        : [];
    if (events.length === 0) return liq?.available ? liq.sentiment : 'Liquidations not known yet.';
    const rows = events.map(e => `${e.side ?? '?'} ${e.price ?? '?'}${inThousands(e.usdValue)}`);
    return `Liquidations (${events.length} recent): ${rows.join(', ')}`;
};

/** One text about a coin on every timeframe, with the order book, funding, open interest and liquidations. */
export async function runAllTimeframes(
    symbol: string,
    liveMark?: number | null,
    options?: AllTimeframesOptions,
): Promise<string> {
    const reads = await import('../../../trade/candleFormations');
    const nowMs = Date.now();
    const includeCandles = options?.includeCandles === true;
    const fetchTf = options?.fetchTf ?? fetchKlinesTagged;
    const [[book, markIndex, derivatives, liquidations], timeframes] = await Promise.all([
        options?.skipMicrostructure ? NO_MARKET : readMarket(symbol),
        Promise.all(ALL_TIMEFRAMES.map(tf => readTimeframe(symbol, tf, fetchTf))),
    ]);

    const available: string[] = [];
    const fromSpot: string[] = [];
    const failed: string[] = [];
    // A timeframe that is missing must read as unknown and not as quiet.
    const sections = timeframes.map(({ tf, candles, source }) => {
        if (candles && source === 'spot-mirror') fromSpot.push(tf);
        if (!candles?.length) {
            failed.push(tf);
            return candles
                ? `## ${tf}\n(no candles returned — source failed, treat as UNKNOWN)`
                : `## ${tf}\n(source FAILED — treat this timeframe as UNKNOWN, not empty)`;
        }
        available.push(tf);
        return describeTimeframe(tf, candles, includeCandles, reads);
    });

    const chartMark = validPrice(liveMark);
    const mark = chartMark ?? (markIndex?.available ? validPrice(markIndex.markPrice) : null);
    const quality = [
        `data_quality: available=${available.length}/${ALL_TIMEFRAMES.length} [${available.join(',') || 'none'}]`,
        ...(fromSpot.length > 0 ? [`spot_mirror=[${fromSpot.join(',')}]`] : []),
        ...(failed.length > 0 ? [`failed=[${failed.join(',')}]`] : []),
        `mode=${includeCandles ? 'full_candles' : 'compact_digest'}`,
    ].join(' · ');
    return [
        `ALL-TIMEFRAME COMPENDIUM — ${symbol} · fetched ${phtStamp(nowMs)} PHT (UTC+8) · checkedAt ${new Date(nowMs).toISOString()}`,
        quality,
        mark !== null
            ? `Mark ${mark}${chartMark !== null ? ' (live from the chart feed)' : ' (REST)'} · Index ${markIndex?.indexPrice ?? '—'} · Funding ${markIndex ? `${(markIndex.lastFundingRate * 100).toFixed(4)}%` : '—'}`
            : 'Mark/Index unavailable',
        derivatives && derivatives.available !== false && typeof derivatives.openInterestValue === 'number'
            ? `Open interest $${Math.round(derivatives.openInterestValue / 1e6)}M`
            : 'OI unavailable',
        describeLiquidations(liquidations),
        ...describeBook(book),
        ...(fromSpot.length > 0
            ? [spotMirrorSourceNote('spot-mirror')!.replace('CANDLE SOURCE: SPOT MIRROR', `CANDLE SOURCE: SPOT MIRROR for ${fromSpot.join(', ')}`)]
            : []),
        ...sections,
    ].join('\n\n');
}
