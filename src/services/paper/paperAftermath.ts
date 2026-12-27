/**
 * paperAftermath — measures what price did AFTER a trade or signal exited
 * (+1h, +4h, +12h, +24h), using ONLY closed candles strictly after `closedAt`.
 *
 * STRICT LEAKAGE SEPARATION:
 *  Aftermath readings belong exclusively inside `outcome.aftermath` — never in
 *  `decision`. Horizons whose closing bar has not yet finished are omitted
 *  rather than estimated or zero-filled.
 */

import type {
    AftermathClassification,
    TradeAftermath,
    TradeAftermathHorizon,
    TradeAftermathPoint,
} from '../../types/training';
import { fetchFuturesOHLCVFromTime, type Kline } from '../analysis/MarketDataService';

const HORIZONS: ReadonlyArray<{ horizon: TradeAftermathHorizon; hours: number; ms: number }> = [
    { horizon: '1h', hours: 1, ms: 1 * 3_600_000 },
    { horizon: '4h', hours: 4, ms: 4 * 3_600_000 },
    { horizon: '12h', hours: 12, ms: 12 * 3_600_000 },
    { horizon: '24h', hours: 24, ms: 24 * 3_600_000 },
];

const INTERVAL_MS: Record<'15m' | '1h', number> = {
    '15m': 15 * 60_000,
    '1h': 60 * 60_000,
};

const FETCH_TIMEOUT_MS = 3_500;

const finitePos = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export interface ComputeAftermathInput {
    side: 'long' | 'short';
    entryPrice: number;
    exitPrice: number;
    stopLoss?: number | null;
    exitReason?: string | null;
    closedAt: number;
    candles: readonly Kline[];
    interval?: '15m' | '1h';
    nowMs?: number;
}

const classifyAftermath = (
    exitReason: string | null | undefined,
    peakFavR: number | null,
    peakAdvR: number | null,
    points: readonly TradeAftermathPoint[],
): { classification: AftermathClassification; summary: string } => {
    if (points.length === 0) {
        return { classification: 'inconclusive', summary: 'Not enough post-exit closed candles yet.' };
    }
    const last = points[points.length - 1];
    const reason = (exitReason ?? '').trim().toLowerCase();
    const isStopLoss = reason === 'sl' || reason === 'lost' || reason === 'loss' || reason === 'liquidation';

    if (isStopLoss) {
        if (peakFavR !== null && peakFavR >= 1.5) {
            return {
                classification: 'stopped_out_before_run',
                summary: `Stopped out before price ran +${peakFavR.toFixed(2)}R in the trade direction within ${last.horizon}.`,
            };
        }
        if (peakAdvR !== null && peakAdvR >= 0.75 && (peakFavR === null || peakFavR < 0.75)) {
            return {
                classification: 'good_stop_saved_loss',
                summary: `Stop protected capital: price moved another -${peakAdvR.toFixed(2)}R against the trade within ${last.horizon}.`,
            };
        }
        if (peakFavR === null) {
            if (last.movePctFromExit >= 2.0) {
                return {
                    classification: 'stopped_out_before_run',
                    summary: `Stopped out before price moved +${last.movePctFromExit.toFixed(2)}% in the trade direction by +${last.horizon}.`,
                };
            }
            if (last.movePctFromExit <= -1.0) {
                return {
                    classification: 'good_stop_saved_loss',
                    summary: `Stop protected capital: price moved another ${last.movePctFromExit.toFixed(2)}% against the trade by +${last.horizon}.`,
                };
            }
        }
        return {
            classification: 'inconclusive',
            summary: `Post-stop price chopped (${last.movePctFromExit >= 0 ? '+' : ''}${last.movePctFromExit.toFixed(2)}% at +${last.horizon}).`,
        };
    }

    // Target, manual close, or expiry exits
    if (peakFavR !== null) {
        if (peakFavR >= 1.0 && (peakAdvR === null || peakAdvR < 0.5)) {
            return {
                classification: 'exited_too_early',
                summary: `Exited early: price continued +${peakFavR.toFixed(2)}R in the trade direction within ${last.horizon} with minimal pullback.`,
            };
        }
        if ((peakAdvR !== null && peakAdvR >= 0.5) || peakFavR < 0.75) {
            return {
                classification: 'clean_exit',
                summary: `Clean exit: price stalled or reversed after exit (max +${peakFavR.toFixed(2)}R / -${(peakAdvR ?? 0).toFixed(2)}R within ${last.horizon}).`,
            };
        }
        return {
            classification: 'inconclusive',
            summary: `Mixed post-exit tape (+${peakFavR.toFixed(2)}R / -${(peakAdvR ?? 0).toFixed(2)}R within ${last.horizon}).`,
        };
    }

    if (last.movePctFromExit >= 2.0) {
        return {
            classification: 'exited_too_early',
            summary: `Exited early: price ran another +${last.movePctFromExit.toFixed(2)}% in the trade direction by +${last.horizon}.`,
        };
    }
    return {
        classification: 'clean_exit',
        summary: `Clean exit: price moved ${last.movePctFromExit >= 0 ? '+' : ''}${last.movePctFromExit.toFixed(2)}% after exit by +${last.horizon}.`,
    };
};

/**
 * Pure post-exit aftermath calculator. Reads ONLY closed candles with
 * `k.time >= closedAt` and `k.time + barMs <= nowMs`.
 */
export const computeTradeAftermath = (input: ComputeAftermathInput): TradeAftermath | null => {
    if (!finitePos(input.exitPrice) || !finitePos(input.closedAt)) return null;
    const interval = input.interval ?? '15m';
    const barMs = INTERVAL_MS[interval];
    const nowMs = input.nowMs ?? Date.now();
    const dir = input.side === 'long' ? 1 : -1;

    // Strictly post-exit closed candles with valid OHLC prices only
    const postBars = input.candles
        .filter(k => finitePos(k.time) && finitePos(k.high) && finitePos(k.low) && finitePos(k.close)
            && k.time >= input.closedAt && k.time + barMs <= nowMs)
        .sort((a, b) => a.time - b.time);

    if (postBars.length === 0) return null;

    // Require stopLoss to sit strictly on the loss side of entryPrice before using it as 1R
    const validLossStop = finitePos(input.entryPrice) && finitePos(input.stopLoss)
        && (input.side === 'long' ? input.stopLoss < input.entryPrice : input.stopLoss > input.entryPrice);
    const riskDist = validLossStop
        ? Math.abs(input.entryPrice - (input.stopLoss as number))
        : 0;

    const points: TradeAftermathPoint[] = [];
    for (const h of HORIZONS) {
        const targetEnd = input.closedAt + h.ms;
        if (nowMs < targetEnd) continue;
        // Closed bars inside [closedAt, targetEnd]
        const windowBars = postBars.filter(b => b.time + barMs <= targetEnd);
        if (windowBars.length === 0) continue;
        const lastBar = windowBars[windowBars.length - 1];
        // Require the window to actually reach within 1 bar of the horizon
        if (lastBar.time + barMs < targetEnd - barMs) continue;

        const movePct = round4(((lastBar.close - input.exitPrice) * dir / input.exitPrice) * 100);
        const moveR = riskDist > 0 ? round2(((lastBar.close - input.exitPrice) * dir) / riskDist) : null;

        let favR: number | null = null;
        let advR: number | null = null;
        if (riskDist > 0) {
            let maxFav = 0;
            let maxAdv = 0;
            for (const b of windowBars) {
                const favPx = dir === 1 ? b.high : b.low;
                const advPx = dir === 1 ? b.low : b.high;
                const favDist = (favPx - input.exitPrice) * dir;
                const advDist = (input.exitPrice - advPx) * dir;
                if (favDist > maxFav) maxFav = favDist;
                if (advDist > maxAdv) maxAdv = advDist;
            }
            favR = round2(maxFav / riskDist);
            advR = round2(maxAdv / riskDist);
        }

        points.push({
            horizon: h.horizon,
            hours: h.hours,
            barTime: lastBar.time,
            closePrice: lastBar.close,
            movePctFromExit: movePct,
            moveRFromExit: moveR,
            favorableExcursionR: favR,
            adverseExcursionR: advR,
        });
    }

    if (points.length === 0) return null;

    const favValues = points.map(p => p.favorableExcursionR).filter((n): n is number => n !== null);
    const advValues = points.map(p => p.adverseExcursionR).filter((n): n is number => n !== null);
    const peakPostExitFavorableR = favValues.length > 0 ? round2(Math.max(...favValues)) : null;
    const peakPostExitAdverseR = advValues.length > 0 ? round2(Math.max(...advValues)) : null;

    const { classification, summary } = classifyAftermath(
        input.exitReason,
        peakPostExitFavorableR,
        peakPostExitAdverseR,
        points,
    );

    return {
        measuredAt: Math.round(nowMs),
        interval,
        classification,
        summary,
        points,
        peakPostExitFavorableR,
        peakPostExitAdverseR,
    };
};

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), ms);
        if (typeof (timer as { unref?: () => void }).unref === 'function') {
            (timer as { unref: () => void }).unref();
        }
    });
    return Promise.race([p.catch(() => null), timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
};

export interface FetchAftermathRequest {
    symbol: string;
    side: 'long' | 'short';
    entryPrice: number;
    exitPrice: number;
    stopLoss?: number | null;
    exitReason?: string | null;
    closedAt: number;
    nowMs?: number;
    fetchCandles?: typeof fetchFuturesOHLCVFromTime;
}

/**
 * Fetch post-exit closed candles and compute TradeAftermath.
 * Returns null if less than 1h has elapsed since close or candles are unavailable.
 */
export const fetchTradeAftermath = async (req: FetchAftermathRequest): Promise<TradeAftermath | null> => {
    const nowMs = req.nowMs ?? Date.now();
    if (!finitePos(req.closedAt) || nowMs < req.closedAt + 3_600_000) return null;
    const symbol = req.symbol.trim().toUpperCase();
    if (!symbol) return null;
    const fetcher = req.fetchCandles ?? fetchFuturesOHLCVFromTime;
    const endTime = Math.min(nowMs, req.closedAt + 25 * 3_600_000);
    const candles = await withTimeout(fetcher(symbol, '15m', req.closedAt, endTime), FETCH_TIMEOUT_MS);
    if (!candles || candles.length === 0) return null;
    return computeTradeAftermath({
        side: req.side,
        entryPrice: req.entryPrice,
        exitPrice: req.exitPrice,
        stopLoss: req.stopLoss,
        exitReason: req.exitReason,
        closedAt: req.closedAt,
        candles,
        interval: '15m',
        nowMs,
    });
};
