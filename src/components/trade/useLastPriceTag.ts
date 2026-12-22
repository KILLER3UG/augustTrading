/**
 * useLastPriceTag — keeps the axis tag at the height of the price it prints.
 *
 * lightweight-charts applies a new autoscale inside its OWN animation frame, so
 * a coordinate read right after a tick, a resize or a data load is the OLD
 * scale's answer. `syncLastTag` therefore places the tag twice: at once (a pan
 * stays glued to the pointer) and again two frames later, when the library's
 * draw has run. Reading once left the tag hundreds of dollars from its own
 * price until the trader happened to pan.
 *
 * A change of the PRICE scale alone (log, percent, auto, reset, a drag on the
 * axis) fires no range or resize event, so `lastTagWatcher` is attached to the
 * series as a primitive: the library calls it on every viewport change.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { IChartApi, ISeriesApi, ISeriesPrimitive, Time } from 'lightweight-charts';
import { nextLastPriceTag, type LastPriceBar, type LastPriceTag } from '../../utils/lastPriceTagCore';

interface LastPriceTagApi {
    lastTag: LastPriceTag | null;
    /** The right price-axis gutter in px, MEASURED: the axis is content-sized,
     *  so a hardcoded width put the tags under the axis labels. */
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

    /** Coalesced, never restarted: a continuous drag draws every frame, and a
     *  restarted timer would hold the tag still until the drag ended. */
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
