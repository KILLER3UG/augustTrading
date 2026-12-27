/**
 * Keeps the price label at the height of its price. The chart changes its scale only in its next frame, so
 * `syncLastTag` sets the label at once and again two frames later. Some changes of the scale send no event;
 * `lastTagWatcher` hangs on the series and is told of all of them.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { IChartApi, ISeriesApi, ISeriesPrimitive, Time } from 'lightweight-charts';
import { nextLastPriceTag, type LastPriceBar, type LastPriceTag } from '../../utils/lastPriceTagCore';

interface LastPriceTagApi {
    lastTag: LastPriceTag | null;
    /** The width of the price axis, measured, because it depends on the numbers. */
    axisW: number;
    measureAxis: () => void;
    syncLastTag: () => void;
    clearLastTag: () => void;
    /** Attach to the candle series; paints nothing. */
    lastTagWatcher: ISeriesPrimitive<Time>;
}

export const useLastPriceTag = (
    chartRef: MutableRefObject<IChartApi | null>,
    candlesRef: MutableRefObject<ISeriesApi<'Candlestick'> | null>,
    /** The canvas painter reads the gutter from this ref; DOM tags read the state. */
    axisWRef: MutableRefObject<number>,
): LastPriceTagApi => {
    const [axisW, setAxisW] = useState(axisWRef.current);
    const [lastTag, setLastTag] = useState<LastPriceTag | null>(null);
    const tagRef = useRef<LastPriceTag | null>(null);
    const frameRef = useRef<number | null>(null);

    const measureAxis = useCallback((): void => {
        const ps = chartRef.current?.priceScale('right') as { width?: () => number } | undefined;
        const w = typeof ps?.width === 'function' ? ps.width() : 58;
        const next = Number.isFinite(w) && w > 0 ? Math.round(w) : 58;
        if (Math.abs(next - axisWRef.current) >= 1) {
            axisWRef.current = next;
            setAxisW(next);
        }
    }, [chartRef, axisWRef]);

    const commit = useCallback((next: LastPriceTag | null): void => {
        if (next === tagRef.current) return;
        tagRef.current = next;
        setLastTag(next);
    }, []);

    const place = useCallback((): void => {
        measureAxis();
        const cs = candlesRef.current;
        const data = (cs?.data?.() ?? []) as readonly LastPriceBar[];
        const bar = data[data.length - 1];
        const y = bar && typeof cs?.priceToCoordinate === 'function' ? cs.priceToCoordinate(bar.close as never) : null;
        commit(nextLastPriceTag(tagRef.current, bar, y));
    }, [candlesRef, measureAxis, commit]);

    const cancelSettle = useCallback((): void => {
        if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
    }, []);

    /** Doesn't start the wait over, or the label would stand still during a long drag. */
    const settle = useCallback((): void => {
        if (frameRef.current !== null) return;
        frameRef.current = window.requestAnimationFrame(() => {
            frameRef.current = window.requestAnimationFrame(() => {
                frameRef.current = null;
                place();
            });
        });
    }, [place]);

    const syncLastTag = useCallback((): void => {
        place();
        settle();
    }, [place, settle]);

    const lastTagWatcher = useMemo<ISeriesPrimitive<Time>>(() => ({ updateAllViews: settle }), [settle]);

    const clearLastTag = useCallback((): void => {
        cancelSettle();
        commit(null);
    }, [cancelSettle, commit]);

    useEffect(() => cancelSettle, [cancelSettle]);

    return { lastTag, axisW, measureAxis, syncLastTag, clearLastTag, lastTagWatcher };
};
