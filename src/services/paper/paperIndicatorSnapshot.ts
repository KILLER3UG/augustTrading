/**
 * paperIndicatorSnapshot — computes zero-lookahead TradeIndicatorSnapshot from
 * closed OHLCV bars + derivatives/book reads, and enriches open positions and
 * closed settlements asynchronously without ever blocking paper order execution.
 *
 * ZERO-LOOKAHEAD GUARANTEE:
 *  Every bar with `k.time + barMs > asOfMs` is strictly discarded before any
 *  indicator runs. Neither forming bars nor future bars can ever enter an
 *  entry-time feature vector.
 */

import type { TradeIndicatorSnapshot } from '../../types/paper';
import type { Kline } from '../analysis/MarketDataService';
import {
    calculateAdvancedVolume,
    calculateIchimoku,
    calculateIndicators,
    calculateMomentum,
    calculateRegime,
    calculateVWAP,
} from '../analysis/TechnicalAnalysisService';
import {
    fetchDerivativesData,
    fetchFuturesOHLCV,
    fetchMarkIndex,
    fetchOpenInterestHistory,
    fetchOrderBookDepth,
} from '../analysis/MarketDataService';
import { oiPriceState } from '../market/derivativesCore';
import { btcRelative } from '../market/crossMarketCore';

const INTERVAL_MS: Record<'15m' | '1h' | '4h', number> = {
    '15m': 15 * 60_000,
    '1h': 60 * 60_000,
    '4h': 4 * 60 * 60_000,
};

const MIN_BARS = 20;
const CAPTURE_TIMEOUT_MS = 2_500;
const LIVE_WALL_CLOCK_MAX_SKEW_MS = 15_000;

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const finitePos = (n: unknown): n is number => finite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

/** Keep ONLY bars whose close time is strictly <= `asOfMs` (zero lookahead). */
export const filterClosedKlines = (
    klines: readonly Kline[],
    interval: '15m' | '1h' | '4h',
    asOfMs: number,
): Kline[] => {
    const barMs = INTERVAL_MS[interval];
    return klines
        .filter(k => finitePos(k.time) && k.time + barMs <= asOfMs)
        .sort((a, b) => a.time - b.time);
};

const trendDirOf = (klines: readonly Kline[]): 'bullish' | 'bearish' | 'neutral' | undefined => {
    if (klines.length < MIN_BARS) return undefined;
    const ind = calculateIndicators(klines as Kline[]);
    if (klines.length >= 200) {
        if (ind.trendStrength === 'strong_bullish' || ind.trendStrength === 'bullish') return 'bullish';
        if (ind.trendStrength === 'strong_bearish' || ind.trendStrength === 'bearish') return 'bearish';
        return 'neutral';
    }
    // Symmetric trend scoring when <200 bars exist (avoids ema200 fallback bearish bias)
    const price = ind.currentPrice;
    let score = 0;
    if (finitePos(ind.ema.ema20)) score += price > ind.ema.ema20 ? 1 : (price < ind.ema.ema20 ? -1 : 0);
    if (klines.length >= 50 && finitePos(ind.ema.ema50)) {
        score += price > ind.ema.ema50 ? 1 : (price < ind.ema.ema50 ? -1 : 0);
        score += ind.ema.ema20 > ind.ema.ema50 ? 1 : (ind.ema.ema20 < ind.ema.ema50 ? -1 : 0);
    }
    if (klines.length >= 34) {
        if (ind.macd.trend === 'bullish') score += 1;
        else if (ind.macd.trend === 'bearish') score -= 1;
    }
    return score > 0 ? 'bullish' : (score < 0 ? 'bearish' : 'neutral');
};

export interface ComputeIndicatorSnapshotInput {
    symbol?: string;
    klines: readonly Kline[];
    interval?: '15m' | '1h' | '4h';
    asOfMs: number;
    side: 'long' | 'short';
    refPrice?: number;
    stopLoss?: number;
    source?: 'live_candles' | 'backfill_candles';
    htfKlines?: Partial<Record<'15m' | '1h' | '4h', readonly Kline[]>>;
    oiHistory?: readonly { t: number; oi: number }[];
    btcContext?: {
        klines1h?: readonly Kline[];
        klines4h?: readonly Kline[];
        fundingRate?: number | null;
    };
    derivatives?: {
        fundingRate?: number | null;
        nextFundingTime?: number | null;
        oiUsd?: number | null;
        oiChange24hPct?: number | null;
        longShortRatio?: number | null;
        topTraderRatio?: number | null;
        takerBuySellRatio?: number | null;
        bookImbalancePct?: number | null;
    };
}

/**
 * Pure, deterministic indicator snapshot builder. Returns `undefined` when
 * fewer than 20 closed candles exist at `asOfMs` (never fabricates readings).
 */
export const computeIndicatorSnapshotFromKlines = (
    input: ComputeIndicatorSnapshotInput,
): TradeIndicatorSnapshot | undefined => {
    const interval = input.interval ?? '15m';
    const closed = filterClosedKlines(input.klines, interval, input.asOfMs);
    if (closed.length < MIN_BARS) return undefined;

    const ind = calculateIndicators(closed);
    const vol = calculateAdvancedVolume(closed);
    const reg = calculateRegime(closed);
    const vwap = calculateVWAP(closed);
    const mom = calculateMomentum(closed);
    const ichi = closed.length >= 52 ? calculateIchimoku(closed) : null;

    const price = finitePos(input.refPrice) ? input.refPrice : ind.currentPrice;
    const ema20 = closed.length >= 20 && finitePos(ind.ema.ema20) ? ind.ema.ema20 : undefined;
    const ema50 = closed.length >= 50 && finitePos(ind.ema.ema50) ? ind.ema.ema50 : undefined;
    const ema200 = closed.length >= 200 && finitePos(ind.ema.ema200) ? ind.ema.ema200 : undefined;

    const pctVs = (ma: number | undefined): number | undefined =>
        finitePos(price) && finitePos(ma) ? round2(((price - ma) / ma) * 100) : undefined;

    let emaStack: 'bullish' | 'bearish' | 'mixed' | undefined;
    if (ema20 !== undefined && ema50 !== undefined) {
        if (ema200 !== undefined) {
            emaStack = ema20 > ema50 && ema50 > ema200
                ? 'bullish'
                : (ema20 < ema50 && ema50 < ema200 ? 'bearish' : 'mixed');
        } else {
            emaStack = ema20 > ema50 ? 'bullish' : (ema20 < ema50 ? 'bearish' : 'mixed');
        }
    }

    const atr = finitePos(ind.atr) ? ind.atr : undefined;
    const atrPct = finitePos(ind.atrPercent) ? round2(ind.atrPercent) : undefined;
    const validLossStop = finitePos(price) && finitePos(input.stopLoss)
        && (input.side === 'long' ? input.stopLoss < price : input.stopLoss > price);
    const stopInAtr = validLossStop && finitePos(atr)
        ? round2(Math.abs(price - (input.stopLoss as number)) / atr)
        : undefined;

    const vwapDistPct = finitePos(price) && finitePos(vwap.vwap)
        ? round2(((price - vwap.vwap) / vwap.vwap) * 100)
        : undefined;

    const tfTrends: Partial<Record<'15m' | '1h' | '4h', 'bullish' | 'bearish' | 'neutral'>> = {};
    const primaryDir = trendDirOf(closed);
    if (primaryDir) tfTrends[interval] = primaryDir;
    if (input.htfKlines) {
        for (const tf of ['15m', '1h', '4h'] as const) {
            if (tf === interval) continue;
            const series = input.htfKlines[tf];
            if (!series || series.length < MIN_BARS) continue;
            const htfClosed = filterClosedKlines(series, tf, input.asOfMs);
            const dir = trendDirOf(htfClosed);
            if (dir) tfTrends[tf] = dir;
        }
    }

    const wantedDir = input.side === 'long' ? 'bullish' : 'bearish';
    const oppDir = input.side === 'long' ? 'bearish' : 'bullish';
    const htfDirs = [tfTrends['1h'], tfTrends['4h']].filter((d): d is 'bullish' | 'bearish' | 'neutral' => Boolean(d));
    let htfAlignedWithSide: boolean | undefined;
    if (htfDirs.length > 0) {
        const hasWanted = htfDirs.includes(wantedDir);
        const hasOpp = htfDirs.includes(oppDir);
        if (hasWanted && !hasOpp) htfAlignedWithSide = true;
        else if (hasOpp && !hasWanted) htfAlignedWithSide = false;
    }

    const hasMacd = closed.length >= 34;
    const hasRoc20 = closed.length > 20;
    const hasRoc5 = closed.length > 5;
    const d = input.derivatives;

    // Exchange-reported funding countdown (works for 1h, 4h, and 8h contracts — never hardcoded 8h)
    const minutesToNextFunding = d?.nextFundingTime !== null && d?.nextFundingTime !== undefined
        && finitePos(d.nextFundingTime) && d.nextFundingTime > input.asOfMs
        ? Math.round((d.nextFundingTime - input.asOfMs) / 60_000)
        : undefined;

    // OI x Price quadrant via canonical derivativesCore (strictly <= asOfMs)
    const closed1h = input.htfKlines?.['1h']
        ? filterClosedKlines(input.htfKlines['1h'], '1h', input.asOfMs)
        : (interval === '1h' ? closed : []);
    const closedOi = (input.oiHistory ?? [])
        .filter(row => finitePos(row.t) && row.t <= input.asOfMs && finitePos(row.oi))
        .sort((a, b) => a.t - b.t)
        .map(row => ({ t: row.t, oi: row.oi }));
    const oiQuad = closed1h.length >= 3 && closedOi.length >= 3
        ? oiPriceState(closed1h.map(k => ({ t: k.time, close: k.close })), closedOi)?.quadrant
        : undefined;

    // BTC tide & return-based beta via canonical crossMarketCore (strictly <= asOfMs; omitted on BTCUSDT)
    const cleanSym = (input.symbol ?? '').trim().toUpperCase();
    const isBtc = cleanSym === 'BTCUSDT' || cleanSym === 'BTC';
    let btcTrend1h: 'bullish' | 'bearish' | 'neutral' | undefined;
    let btcTrend4h: 'bullish' | 'bearish' | 'neutral' | undefined;
    let btcRsi14: number | undefined;
    let btcChange1hPct: number | undefined;
    let btcFundingRate: number | undefined;
    let symbolBetaToBtc: number | undefined;
    if (!isBtc && input.btcContext) {
        const btc1h = input.btcContext.klines1h ? filterClosedKlines(input.btcContext.klines1h, '1h', input.asOfMs) : [];
        const btc4h = input.btcContext.klines4h ? filterClosedKlines(input.btcContext.klines4h, '4h', input.asOfMs) : [];
        if (btc1h.length >= MIN_BARS) {
            btcTrend1h = trendDirOf(btc1h);
            const btcInd = calculateIndicators(btc1h);
            if (finite(btcInd.rsi.rsi14)) btcRsi14 = round2(btcInd.rsi.rsi14);
            const lastB = btc1h[btc1h.length - 1];
            const prevB = btc1h[btc1h.length - 2];
            if (prevB && finitePos(prevB.close)) {
                btcChange1hPct = round2(((lastB.close - prevB.close) / prevB.close) * 100);
            }
            if (closed1h.length >= 10) {
                const rel = btcRelative(closed1h.map(k => k.close), btc1h.map(k => k.close), null, 30);
                if (rel && finite(rel.betaBtc) && rel.betaBtc !== 0) symbolBetaToBtc = round2(rel.betaBtc);
            }
        }
        if (btc4h.length >= MIN_BARS) btcTrend4h = trendDirOf(btc4h);
        if (finite(input.btcContext.fundingRate)) btcFundingRate = round6(input.btcContext.fundingRate);
    }

    return {
        interval,
        capturedAt: Math.round(input.asOfMs),
        source: input.source ?? 'live_candles',
        ...(finite(ind.rsi.rsi6) ? { rsi6: round2(ind.rsi.rsi6) } : {}),
        ...(finite(ind.rsi.rsi14) ? { rsi14: round2(ind.rsi.rsi14) } : {}),
        rsiTrend: ind.rsiTrend,
        ...(hasMacd && finite(ind.macd.dif) ? { macdDif: round6(ind.macd.dif) } : {}),
        ...(hasMacd && finite(ind.macd.dea) ? { macdDea: round6(ind.macd.dea) } : {}),
        ...(hasMacd && finite(ind.macd.histogram) ? { macdHist: round6(ind.macd.histogram) } : {}),
        ...(hasMacd ? { macdTrend: ind.macd.trend } : {}),
        ...(finite(ind.stochastic.k) ? { stochK: round2(ind.stochastic.k) } : {}),
        ...(finite(ind.stochastic.d) ? { stochD: round2(ind.stochastic.d) } : {}),
        ...(hasRoc5 && finite(mom.roc5) ? { roc5: round2(mom.roc5) } : {}),
        ...(hasRoc20 && finite(mom.roc20) ? { roc20: round2(mom.roc20) } : {}),
        momentumState: mom.momentum,
        ...(mom.rsiDivergence ? { rsiDivergence: mom.rsiDivergence } : {}),
        ...(hasMacd && mom.macdDivergence ? { macdDivergence: mom.macdDivergence } : {}),
        ...(ema20 !== undefined ? { ema20 } : {}),
        ...(ema50 !== undefined ? { ema50 } : {}),
        ...(ema200 !== undefined ? { ema200 } : {}),
        ...(pctVs(ema20) !== undefined ? { priceVsEma20Pct: pctVs(ema20) } : {}),
        ...(pctVs(ema50) !== undefined ? { priceVsEma50Pct: pctVs(ema50) } : {}),
        ...(pctVs(ema200) !== undefined ? { priceVsEma200Pct: pctVs(ema200) } : {}),
        ...(emaStack ? { emaStack } : {}),
        ...(finite(reg.adx) ? { adx: round2(reg.adx) } : {}),
        ...(finite(reg.plusDI) ? { plusDi: round2(reg.plusDI) } : {}),
        ...(finite(reg.minusDI) ? { minusDi: round2(reg.minusDI) } : {}),
        adxRegime: reg.regime,
        trendStrength: ind.trendStrength,
        ...(ichi ? { ichimokuVsCloud: ichi.priceVsCloud } : {}),
        ...(atr !== undefined ? { atr } : {}),
        ...(atrPct !== undefined ? { atrPct } : {}),
        ...(stopInAtr !== undefined ? { stopInAtr } : {}),
        ...(finite(ind.bollingerBands.percentB) ? { bbPercentB: round4(ind.bollingerBands.percentB / 100) } : {}),
        ...(finite(ind.bollingerBands.bandwidth) ? { bbBandwidth: round4(ind.bollingerBands.bandwidth / 100) } : {}),
        ...(finite(vol.relativeVolume) ? { rvol: round2(vol.relativeVolume) } : {}),
        volumeTrend: vol.trend,
        obvTrend: vol.obvTrend,
        obvDivergence: vol.obvDivergence,
        cvdTrend: vol.cvdTrend,
        priceVsPoc: vol.volumeProfile.priceVsPOC,
        valueAreaPos: vol.volumeProfile.valueAreaPosition,
        ...(vwapDistPct !== undefined ? { vwapDistPct } : {}),
        vwapBias: vwap.bias,
        ...(finite(d?.bookImbalancePct) ? { bookImbalancePct: round2(d!.bookImbalancePct!) } : {}),
        ...(Object.keys(tfTrends).length > 0 ? { tfTrends } : {}),
        ...(htfAlignedWithSide !== undefined ? { htfAlignedWithSide } : {}),
        ...(finite(d?.fundingRate) ? { fundingRate: round6(d!.fundingRate!) } : {}),
        ...(minutesToNextFunding !== undefined ? { minutesToNextFunding } : {}),
        ...(finitePos(d?.oiUsd) ? { oiUsd: round2(d!.oiUsd!) } : {}),
        ...(finite(d?.oiChange24hPct) ? { oiChange24hPct: round2(d!.oiChange24hPct!) } : {}),
        ...(oiQuad ? { oiPriceQuadrant: oiQuad } : {}),
        ...(finitePos(d?.longShortRatio) ? { longShortRatio: round4(d!.longShortRatio!) } : {}),
        ...(finitePos(d?.topTraderRatio) ? { topTraderRatio: round4(d!.topTraderRatio!) } : {}),
        ...(finitePos(d?.takerBuySellRatio) ? { takerBuySellRatio: round4(d!.takerBuySellRatio!) } : {}),
        ...(btcTrend1h ? { btcTrend1h } : {}),
        ...(btcTrend4h ? { btcTrend4h } : {}),
        ...(btcRsi14 !== undefined ? { btcRsi14 } : {}),
        ...(btcChange1hPct !== undefined ? { btcChange1hPct } : {}),
        ...(btcFundingRate !== undefined ? { btcFundingRate } : {}),
        ...(symbolBetaToBtc !== undefined ? { symbolBetaToBtc } : {}),
    };
};

export interface IndicatorCaptureRequest {
    symbol: string;
    side: 'long' | 'short';
    refPrice?: number;
    stopLoss?: number;
    asOfMs: number;
    interval?: '15m' | '1h' | '4h';
}

export type IndicatorSnapshotProvider = (
    req: IndicatorCaptureRequest,
) => Promise<TradeIndicatorSnapshot | undefined>;

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), ms);
        if (typeof (timer as { unref?: () => void }).unref === 'function') {
            (timer as { unref: () => void }).unref();
        }
    });
    return Promise.race([promise.catch(() => null), timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
};

/**
 * Best-effort live capture of full technical + volume + multi-timeframe +
 * derivatives indicator snapshot at entry or exit. Never throws and never
 * blocks order execution past CAPTURE_TIMEOUT_MS.
 */
export const captureLiveIndicatorSnapshot: IndicatorSnapshotProvider = async (req) => {
    const symbol = req.symbol.trim().toUpperCase();
    if (!symbol) return undefined;
    const interval = req.interval ?? '15m';
    const isNearWallClock = Math.abs(Date.now() - req.asOfMs) <= LIVE_WALL_CLOCK_MAX_SKEW_MS;
    const isBtc = symbol === 'BTCUSDT' || symbol === 'BTC';
    // Fetch the symbol's primary series first; if offline or unavailable, bail out
    // cleanly without firing secondary derivatives or BTCUSDT context requests.
    const k15 = await withTimeout(fetchFuturesOHLCV(symbol, interval, 220), CAPTURE_TIMEOUT_MS);
    if (!k15 || k15.length < MIN_BARS) return undefined;
    const [k1h, k4h, deriv, book, mark, oiHist, btc1h, btc4h, btcMark] = await Promise.all([
        withTimeout(fetchFuturesOHLCV(symbol, '1h', 220), CAPTURE_TIMEOUT_MS),
        withTimeout(fetchFuturesOHLCV(symbol, '4h', 220), CAPTURE_TIMEOUT_MS),
        isNearWallClock ? withTimeout(fetchDerivativesData(symbol), CAPTURE_TIMEOUT_MS) : Promise.resolve(null),
        isNearWallClock ? withTimeout(fetchOrderBookDepth(symbol), CAPTURE_TIMEOUT_MS) : Promise.resolve(null),
        isNearWallClock ? withTimeout(fetchMarkIndex(symbol), CAPTURE_TIMEOUT_MS) : Promise.resolve(null),
        withTimeout(fetchOpenInterestHistory(symbol, '1h', 25), CAPTURE_TIMEOUT_MS),
        !isBtc ? withTimeout(fetchFuturesOHLCV('BTCUSDT', '1h', 220), CAPTURE_TIMEOUT_MS) : Promise.resolve(null),
        !isBtc ? withTimeout(fetchFuturesOHLCV('BTCUSDT', '4h', 220), CAPTURE_TIMEOUT_MS) : Promise.resolve(null),
        !isBtc && isNearWallClock ? withTimeout(fetchMarkIndex('BTCUSDT'), CAPTURE_TIMEOUT_MS) : Promise.resolve(null),
    ]);
    const derivOk = deriv && deriv.available !== false;
    const bookOk = book && book.available === true && finite(book.depthImbalance);
    return computeIndicatorSnapshotFromKlines({
        symbol,
        klines: k15,
        interval,
        asOfMs: req.asOfMs,
        side: req.side,
        refPrice: req.refPrice,
        stopLoss: req.stopLoss,
        source: 'live_candles',
        htfKlines: {
            ...(k1h && k1h.length >= MIN_BARS ? { '1h': k1h } : {}),
            ...(k4h && k4h.length >= MIN_BARS ? { '4h': k4h } : {}),
        },
        ...(oiHist && oiHist.length >= 3 ? { oiHistory: oiHist } : {}),
        ...(!isBtc && (btc1h || btc4h || btcMark) ? {
            btcContext: {
                ...(btc1h && btc1h.length >= MIN_BARS ? { klines1h: btc1h } : {}),
                ...(btc4h && btc4h.length >= MIN_BARS ? { klines4h: btc4h } : {}),
                fundingRate: btcMark?.available ? btcMark.lastFundingRate : null,
            },
        } : {}),
        ...(isNearWallClock ? {
            derivatives: {
                fundingRate: mark?.available ? mark.lastFundingRate : null,
                nextFundingTime: mark?.available ? mark.nextFundingTime : null,
                oiUsd: derivOk ? (deriv.openInterestValue ?? null) : null,
                oiChange24hPct: derivOk ? (deriv.oiChange24h ?? null) : null,
                longShortRatio: derivOk ? (deriv.longShortRatio?.ratio ?? null) : null,
                topTraderRatio: derivOk ? (deriv.topTraderRatio?.ratio ?? null) : null,
                takerBuySellRatio: derivOk ? (deriv.takerBuySell?.ratio ?? null) : null,
                bookImbalancePct: bookOk ? book.depthImbalance * 100 : null,
            },
        } : {}),
    });
};
