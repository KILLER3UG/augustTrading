import { useEffect, useRef, useState } from 'react';
import type { UTCTimestamp } from 'lightweight-charts';
import { fetchKlines } from '../../../../services/analysis/KlineService';
import { toCandles, toVolumes, VOLUME_DOWN, VOLUME_UP } from '../../../../services/trade/chartData';
import type { LiveKline } from '../../../../services/trade/futuresStreams';
import { axisPriceFormat } from '../../../../utils/axisPriceFormat';
import { toKlineInterval, type ChartInterval } from '../../../../utils/chartIntervals';
import { takesLiveBar } from '../../chartRecentView';
import type { ChartRow } from '../chartTypes';
import type { ChartFeedStatus } from '../PlotFrame';
import { useLatestRefs, type ChartRefs } from './useChartRefs';
import type { SyncPrimitive } from './useDrawingLayer';

const REFRESH_MS = 15_000;
const RETRY_MS = 4000;
/** With the feed live, reload the history if no candle arrives for this long. */
const LIVE_STALL_MS = 12_000;
const STALL_CHECK_MS = 5000;
/** 1000 is the most Binance returns at once. */
const HISTORY_BARS = 1000;

interface CandlesInput {
    refs: ChartRefs;
    symbol: string;
    interval: ChartInterval;
    /** The candle feed is connected, so the regular reload stops. */
    live: boolean;
    liveKline: LiveKline | null | undefined;
    syncPrimitive: SyncPrimitive;
    /** Clears what still shows the old coin's prices. */
    onNewCoin: () => void;
}

/** Loads the candles and keeps the last one up to date. */
export const useChartCandles = ({
    refs, symbol, interval, live, liveKline, syncPrimitive, onNewCoin,
}: CandlesInput) => {
    const [status, setStatus] = useState<ChartFeedStatus>('loading');
    /** Goes up when a new coin or timeframe has loaded. `status` can't show that when the candles were saved. */
    const [loadSeq, setLoadSeq] = useState(0);
    const latest = useLatestRefs({ liveKline, onNewCoin });
    /** The last candle of the coin or timeframe that was left. The parent clears it only later. */
    const staleKlineRef = useRef<LiveKline | null | undefined>(null);
    const lastTickRef = useRef(Date.now());
    const coinRef = useRef(symbol);
    /** The coin and timeframe whose history the chart has. When the feed drops, the trader's zoom stays. */
    const fittedViewRef = useRef('');
    const retryRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        staleKlineRef.current = latest.liveKline.current;
        if (coinRef.current !== symbol) {
            // Clear the old prices now, not when the new candles arrive.
            coinRef.current = symbol;
            latest.onNewCoin.current();
            setStatus('loading');
            refs.candles.current?.setData([]);
            refs.volume.current?.setData([]);
            refs.rows.current = [];
            fittedViewRef.current = '';
            syncPrimitive();
            lastTickRef.current = Date.now();
        }
        let cancelled = false;
        let timer = 0;
        let watchdog = 0;
        let inFlight = false;
        const view = `${symbol}|${interval}`;
        const load = async (mayUseCache: boolean): Promise<void> => {
            // The stall check fires while a load may still be running.
            if (cancelled || inFlight) return;
            window.clearTimeout(timer);
            inFlight = true;
            const again = (delay: number): void => { timer = window.setTimeout(() => void load(false), delay); };
            const fail = (): void => { setStatus('unavailable'); again(RETRY_MS); };
            try {
                // Only the first load may use saved candles. They last 30 s, longer than the refresh.
                const klines = await fetchKlines(symbol, toKlineInterval(interval), HISTORY_BARS, mayUseCache ? undefined : { noCache: true });
                if (cancelled) return;
                const cs = refs.candles.current;
                const vs = refs.volume.current;
                if (!cs || !vs || klines.length === 0) { fail(); return; }
                const candles = toCandles(klines);
                refs.rows.current = candles;
                cs.applyOptions({ priceFormat: axisPriceFormat(candles[candles.length - 1]?.close ?? NaN) });
                cs.setData(candles.map(c => ({ ...c, time: c.time as UTCTimestamp })));
                vs.setData(toVolumes(klines).map(v => ({ ...v, time: v.time as UTCTimestamp })));
                setStatus('live');
                // Asked here because a retry can be the first load that works.
                if (fittedViewRef.current !== view) { fittedViewRef.current = view; setLoadSeq(n => n + 1); } else refs.refreshStudies.current(true);
                lastTickRef.current = Date.now();
                syncPrimitive();
                // If `status` was already 'live', nothing else would paint.
                refs.repaint.current();
                if (!live) again(REFRESH_MS);
            } catch {
                // Without the check, a coin that the trader has left would try again for ever.
                if (!cancelled) fail();
            } finally {
                inFlight = false;
            }
        };
        void load(fittedViewRef.current !== view);
        retryRef.current = () => void load(false);
        if (live) {
            // Reload when the feed goes quiet, so the last candle is never stuck.
            watchdog = window.setInterval(() => {
                if (Date.now() - lastTickRef.current > LIVE_STALL_MS) void load(false);
            }, STALL_CHECK_MS);
        }
        return () => {
            cancelled = true;
            retryRef.current = null;
            window.clearTimeout(timer);
            window.clearInterval(watchdog);
        };
    }, [refs, latest, symbol, interval, live, syncPrimitive]);

    // Live candle: update the last bar.
    useEffect(() => {
        const cs = refs.candles.current;
        const vs = refs.volume.current;
        if (!liveKline || liveKline === staleKlineRef.current || !cs || !vs) return;
        const view = `${symbol}|${interval}`;
        const putRow = (row: ChartRow): void => {
            const { time, open, high, low, close } = row;
            cs.update({ time: time as UTCTimestamp, open, high, low, close });
            const rows = refs.rows.current;
            if (rows.at(-1)?.time === time) rows[rows.length - 1] = row;
            else rows.push(row);
        };

        const { open, high, low, close, volume } = liveKline;
        const time = Math.floor(liveKline.openTime / 1000);
        if (!takesLiveBar(fittedViewRef.current, view, refs.rows.current.at(-1)?.time, time)) return;
        // Only for a candle that the chart took. A refused one must not quiet the stall check.
        lastTickRef.current = Date.now();
        putRow({ time, open, high, low, close, volume });
        vs.update({ time: time as UTCTimestamp, value: volume, color: close >= open ? VOLUME_UP : VOLUME_DOWN });
        if (!liveKline.closed) return;

        // The candle closed: fetch its final prices.
        void fetchKlines(symbol, toKlineInterval(interval), 3, { noCache: true }).then(klines => {
            const last = klines.at(-1);
            if (!last || cs.data().length === 0) return;
            const closedTime = Math.floor(last.time / 1000);
            if (!takesLiveBar(fittedViewRef.current, view, refs.rows.current.at(-1)?.time, closedTime)) return;
            putRow({
                time: closedTime, open: last.open, high: last.high, low: last.low, close: last.close,
                volume: last.volume, takerBuyVolume: last.takerBuyVolume,
            });
            refs.refreshStudies.current(true);
        }).catch(() => { /* the next tick or the stall check covers it */ });
        refs.refreshStudies.current(true);
    }, [refs, liveKline, symbol, interval]);

    return { status, loadSeq, staleKlineRef, retryRef };
};
