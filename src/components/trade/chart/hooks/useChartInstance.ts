import { useEffect } from 'react';
import type React from 'react';
import type { IChartApi, ISeriesPrimitive, Time } from 'lightweight-charts';
import type { HoverReadout } from '../../ChartHoverReadouts';
import { ChartDrawingsPrimitive } from '../../drawingsPrimitive';
import type { PaperTradesPrimitive } from '../../paperTradesPrimitive';
import { createPriceChart } from '../createPriceChart';
import { legendBarAt, type ChartRefs } from './useChartRefs';

interface InstanceInput {
    refs: ChartRefs;
    hoverReadout: HoverReadout;
    /** Is the pointer on the chart? */
    overPlotRef: React.RefObject<boolean>;
    setOverPlot: (over: boolean) => void;
    paperTrades: PaperTradesPrimitive;
    lastTagWatcher: ISeriesPrimitive<Time>;
    measureAxis: () => void;
    setHoveredCandle: (time: number | null) => void;
    setHoveredCandleAttr: (time: number | null) => void;
    /** Stops the highlight of candles for good. */
    endHover: () => void;
}

/** Creates the chart once, follows the crosshair, and removes everything with the component. */
export const useChartInstance = ({
    refs, hoverReadout, overPlotRef, setOverPlot, paperTrades, lastTagWatcher, measureAxis, setHoveredCandle,
    setHoveredCandleAttr, endHover,
}: InstanceInput): void => {
    useEffect(() => {
        if (!refs.host.current) return;
        const { chart, candles, volume } = createPriceChart(refs.host.current);
        const drawings = new ChartDrawingsPrimitive();
        try {
            candles.attachPrimitive(drawings);
            candles.attachPrimitive(lastTagWatcher);
            candles.attachPrimitive(paperTrades);
            refs.primitive.current = drawings;
        } catch {
            refs.primitive.current = null;
        }
        refs.chart.current = chart;
        refs.candles.current = candles;
        refs.volume.current = volume;

        /** The price under the pointer and its distance from the last price. */
        const showCross = (y: number | null): void => {
            const price = y === null ? NaN : Number(candles.coordinateToPrice(y) ?? NaN);
            const lastClose = refs.rows.current.at(-1)?.close;
            hoverReadout.setCross(y !== null && Number.isFinite(price) && lastClose
                ? { y, price, pct: ((price - lastClose) / lastClose) * 100 }
                : null);
        };

        // The pointer moves many times a frame. Update once per frame, and the legend only when the candle under it
        // changes.
        let frame: number | null = null;
        let pending: { time: number | null; y: number | null } = { time: null, y: null };
        const flush = (): void => {
            frame = null;
            const { time, y } = pending;
            const legend = refs.legend.current;
            if (time !== null && legend && time !== refs.legendTime.current) {
                refs.legendTime.current = time;
                const bar = legendBarAt(legend, legend.times.indexOf(time));
                if (bar) hoverReadout.setBar(bar);
            }
            setHoveredCandleAttr(time);
            showCross(y);
        };
        const onCrosshair = (param: Parameters<Parameters<IChartApi['subscribeCrosshairMove']>[0]>[0]): void => {
            // Only entering or leaving the plot renders the component.
            const over = !!param?.time;
            if (over !== overPlotRef.current) {
                overPlotRef.current = over;
                setOverPlot(over);
            }
            measureAxis();
            const time = typeof param?.time === 'number' ? param.time : null;
            setHoveredCandle(param?.point ? time : null);
            const isMainPane = (param?.paneIndex ?? 0) === 0;
            const y = param?.point && isMainPane ? Number(param.point.y) : NaN;
            pending = { time, y: Number.isFinite(y) ? y : null };
            frame ??= window.requestAnimationFrame(flush);
        };
        chart.subscribeCrosshairMove(onCrosshair);

        return () => {
            endHover();
            if (frame !== null) window.cancelAnimationFrame(frame);
            chart.unsubscribeCrosshairMove(onCrosshair);
            for (const primitive of [paperTrades, refs.primitive.current]) {
                try { if (primitive) candles.detachPrimitive(primitive); } catch { /* already gone */ }
            }
            refs.primitive.current = null;
            chart.remove();
            refs.chart.current = null;
            refs.candles.current = null;
            refs.volume.current = null;
            refs.rows.current = [];
            refs.studyLines.current = [];
            refs.paneSeries.current = [];
            refs.levelLines.current = [];
            refs.lastPriceLine.current = null;
            refs.chatLevelLines.current = new Map();
        };
    }, [
        refs, hoverReadout, overPlotRef, setOverPlot, paperTrades, lastTagWatcher, measureAxis, setHoveredCandle,
        setHoveredCandleAttr, endHover,
    ]);
};
