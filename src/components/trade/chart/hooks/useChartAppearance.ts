import { useCallback, useEffect, useRef } from 'react';
import { LineSeries, PriceScaleMode, type ISeriesApi, type UTCTimestamp } from 'lightweight-charts';
import type { ChartInterval } from '../../../../utils/chartIntervals';
import { chartColor } from '../../../../utils/themeColors';
import { CANDLE_DOWN, CANDLE_UP } from '../candleColors';
import type { CandleDisplayStyle, ChartScaleMode } from '../chartTypes';
import type { ChartFeedStatus } from '../PlotFrame';
import type { SyncPrimitive } from './useDrawingLayer';
import type { ChartRefs } from './useChartRefs';

const LIBRARY_SCALE: Record<ChartScaleMode, PriceScaleMode> = {
    normal: PriceScaleMode.Normal,
    logarithmic: PriceScaleMode.Logarithmic,
    percentage: PriceScaleMode.Percentage,
};

interface AppearanceInput {
    refs: ChartRefs;
    symbol: string;
    interval: ChartInterval;
    status: ChartFeedStatus;
    scaleMode: ChartScaleMode;
    setScaleMode: (mode: ChartScaleMode) => void;
    autoScale: boolean;
    setAutoScale: (auto: boolean) => void;
    showGrid: boolean;
    candleStyle: CandleDisplayStyle;
    syncPrimitive: SyncPrimitive;
    scheduleRepaint: () => void;
}

/**
 * The scale, the grid and the look of the candles. Returns what the Reset button does. The library throws while the
 * chart closes, so each change is tried.
 */
export const useChartAppearance = ({
    refs, symbol, interval, status, scaleMode, setScaleMode, autoScale, setAutoScale, showGrid, candleStyle,
    syncPrimitive, scheduleRepaint,
}: AppearanceInput): (() => void) => {
    const applyScale = useCallback((mode: ChartScaleMode, auto: boolean): void => {
        refs.chart.current?.priceScale('right')?.applyOptions({ mode: LIBRARY_SCALE[mode], autoScale: auto });
    }, [refs]);

    useEffect(() => {
        try {
            applyScale(scaleMode, autoScale);
            syncPrimitive();
            scheduleRepaint();
        } catch { /* closing */ }
    }, [scaleMode, autoScale, applyScale, syncPrimitive, scheduleRepaint]);

    useEffect(() => {
        const color = showGrid ? 'rgba(255,255,255,0.025)' : 'transparent';
        try {
            refs.chart.current?.applyOptions({ grid: { vertLines: { color }, horzLines: { color } } });
        } catch { /* closing */ }
    }, [refs, showGrid]);

    const closeLine = useRef<ISeriesApi<'Line'> | null>(null);
    useEffect(() => {
        const chart = refs.chart.current;
        const candles = refs.candles.current;
        if (!chart || !candles) return;
        try {
            if (candleStyle === 'line') {
                candles.applyOptions({
                    upColor: 'transparent', downColor: 'transparent', borderVisible: false, wickVisible: false,
                });
                closeLine.current ??= chart.addSeries(LineSeries, {
                    color: chartColor('--color-zinc-200', '#e4e4e7'),
                    lineWidth: 2,
                    priceLineVisible: false,
                    lastValueVisible: false,
                });
                closeLine.current.setData(refs.rows.current.map(r => ({ time: r.time as UTCTimestamp, value: r.close })));
                return;
            }
            if (closeLine.current) {
                try { chart.removeSeries(closeLine.current); } catch { /* already gone */ }
                closeLine.current = null;
            }
            const up = CANDLE_UP();
            const down = CANDLE_DOWN();
            candles.applyOptions({
                upColor: candleStyle === 'hollow' ? 'transparent' : up,
                downColor: down,
                borderVisible: true, borderUpColor: up, borderDownColor: down,
                wickVisible: true, wickUpColor: up, wickDownColor: down,
            });
        } catch { /* closing */ }
    }, [refs, candleStyle, status, symbol, interval]);

    return useCallback((): void => {
        try {
            setScaleMode('normal');
            setAutoScale(true);
            applyScale('normal', true);
            refs.chart.current?.timeScale()?.fitContent?.();
            syncPrimitive();
            scheduleRepaint();
        } catch { /* closing */ }
    }, [refs, setScaleMode, setAutoScale, applyScale, syncPrimitive, scheduleRepaint]);
};
