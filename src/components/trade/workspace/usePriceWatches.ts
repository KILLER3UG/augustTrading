/** Feeds the live price to everything waiting for one: plan levels, price alerts and drawings. */

import { useCallback, useEffect, useRef } from 'react';
import type React from 'react';
import type { FuturesLiveFeed } from '../../../hooks/useFuturesLiveFeed';
import { tradePriceIsFresh, type StripData } from '../../../hooks/useInstrumentStrip';
import { ensureNotifyPermission } from '../../../services/infrastructure/notify';
import * as levelWatch from '../../../services/trade/levelWatchService';
import type { PanelTurnContext } from '../../../services/trade/panelToolExecutor';
import { planValidityMs, type WatchPlan } from '../../../services/trade/tradePlanLevels';
import * as watchService from '../../../services/trade/watchService';
import { intervalSeconds, type ChartInterval } from '../../../utils/chartIntervals';
import type { ChartHandle } from '../chart/chartTypes';

interface PriceWatchInputs {
    symbol: string;
    interval: ChartInterval;
    activeId: string;
    markPrice: number | undefined;
    feed: FuturesLiveFeed;
    strip: StripData | null;
    chartHandleRef: React.RefObject<ChartHandle | null>;
}

/** Returns the handler that starts watching a plan the model presented. */
export const usePriceWatches = ({ symbol, interval, activeId, markPrice, feed, strip, chartHandleRef }: PriceWatchInputs) => {
    const symbolRef = useRef(symbol);
    symbolRef.current = symbol;
    const intervalRef = useRef(interval);
    intervalRef.current = interval;
    // Another coin on the chart ends the watches of the one before.
    const prevSymbolRef = useRef(symbol);
    useEffect(() => {
        if (prevSymbolRef.current !== symbol) levelWatch.disarmSymbol(prevSymbolRef.current);
        prevSymbolRef.current = symbol;
    }, [symbol]);

    // In a ref, so the handler stays the same while the price moves.
    const markPriceRef = useRef<number | undefined>(markPrice);
    markPriceRef.current = markPrice;
    const handlePlanPresented = useCallback((plan: WatchPlan, turn?: PanelTurnContext): void => {
        // Ask now, so a notification can be shown when the price gets there.
        void ensureNotifyPermission();
        // The price on screen is only this coin's. For another coin there is none.
        const at = plan.symbol === symbolRef.current ? markPriceRef.current : undefined;
        // An entry nobody touched expires. How long depends on the timeframe.
        const planInterval = plan.interval ?? turn?.interval ?? intervalRef.current;
        const validUntil = plan.validUntil ?? Date.now() + planValidityMs(planInterval);
        levelWatch.arm(
            { ...plan, ...(planInterval ? { interval: planInterval } : {}), validUntil, ...(turn?.sid ? { sid: turn.sid } : {}) },
            typeof at === 'number' && Number.isFinite(at) ? at : null,
        );
    }, []);
    // About once a second. A candle that has just closed is reported once.
    const lastClosedBarRef = useRef<number | null>(null);
    useEffect(() => {
        if (!Number.isFinite(markPrice)) return;
        // This also runs when a candle or the chat changes, and the price may be old by then.
        if (!tradePriceIsFresh(feed, strip)) return;
        const snap = chartHandleRef.current?.getSnapshot();
        levelWatch.tick(symbol, markPrice!, { atr14: snap?.atr14 ?? null });
        watchService.tick(symbol, markPrice!);
        if (!snap || snap.symbol !== symbol) return;
        const closedBar = feed.kline?.closed && feed.kline.openTime
            ? Math.floor(feed.kline.openTime / 1000)
            : null;
        const candleClosed = closedBar !== null && closedBar !== lastClosedBarRef.current;
        if (candleClosed) lastClosedBarRef.current = closedBar;
        void watchService.tickDrawingWatches({
            symbol,
            drawings: [...snap.drawings, ...snap.modelDrawings],
            activeTf: interval,
            barSeconds: intervalSeconds(interval),
            priceScaleMode: snap.priceScaleMode ?? 'normal',
            candles: snap.evalCandles ?? [],
            livePrice: markPrice!,
            atr14: snap.atr14 ?? null,
            isCandleClose: candleClosed,
            sid: activeId ?? undefined,
        });
    }, [symbol, markPrice, interval, feed.kline, activeId]);
    return handlePlanPresented;
};
