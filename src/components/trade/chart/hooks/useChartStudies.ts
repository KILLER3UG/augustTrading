import { useCallback, useEffect, useRef } from 'react';
import type React from 'react';
import type { UTCTimestamp } from 'lightweight-charts';
import type { LevelRow } from '../../../../services/market/levelsCore';
import type { StructureRead } from '../../../../services/market/swingStructureCore';
import type { Series } from '../../../../services/trade/chartIndicators';
import type { ChartIndicatorSettings } from '../../../../services/trade/chartIndicatorSettings';
import type { LiveKline } from '../../../../services/trade/futuresStreams';
import type { ChartInterval } from '../../../../utils/chartIntervals';
import type { HoverReadout } from '../../ChartHoverReadouts';
import { openOnRecentBars } from '../../chartRecentView';
import type { ChartRow } from '../chartTypes';
import type { BandPoints } from '../plotPainters';
import type { ChartFeedStatus } from '../PlotFrame';
import {
    addMainStudies, addSubPaneStudies, readSessionLevels, readSwings, studyPoints, type BandCalc, type StudyDef,
} from '../studies';
import { legendBarAt, type ChartRefs, type LegendData } from './useChartRefs';

/** What the studies leave for painting on the overlay. */
export interface StudyPaint {
    visible: React.RefObject<ChartIndicatorSettings['visible']>;
    /** The Bollinger lines, for the color between them. */
    band: React.RefObject<BandPoints | null>;
    sessionLevels: React.RefObject<LevelRow[]>;
    swings: React.RefObject<StructureRead | null>;
}

export const useStudyPaint = (visible: ChartIndicatorSettings['visible']): StudyPaint => ({
    visible: useRef(visible),
    band: useRef<BandPoints | null>(null),
    sessionLevels: useRef<LevelRow[]>([]),
    swings: useRef<StructureRead | null>(null),
});

const rowsOf = (refs: ChartRefs): readonly ChartRow[] => (refs.rows.current.length > 0
    ? refs.rows.current
    : (refs.candles.current?.data?.() ?? []) as readonly ChartRow[]);

type VolumeBar = { time: number; value: number };

/** The legend's data. A tick changes only the last candle, so it is patched instead of building a thousand again. */
const updateLegend = (refs: ChartRefs, rows: readonly ChartRow[], series: Record<string, Series>, full: boolean): void => {
    const barOf = ({ open, high, low, close }: ChartRow): LegendData['bars'][number] => ({ open, high, low, close });
    const volumes = (refs.volume.current?.data?.() ?? []) as readonly VolumeBar[];
    const legend = refs.legend.current;
    if (full || legend?.bars.length !== rows.length) {
        refs.legend.current = {
            times: rows.map(c => c.time),
            bars: rows.map(barOf),
            volumes: new Map(volumes.map(p => [p.time, p.value] as const)),
            series,
        };
        return;
    }
    const last = rows[rows.length - 1];
    legend.times[rows.length - 1] = last.time;
    legend.bars[rows.length - 1] = barOf(last);
    legend.volumes.set(last.time, volumes.at(-1)?.value ?? 0);
    legend.series = series;
};

const drawStudy = (def: StudyDef, times: UTCTimestamp[], values: Series, full: boolean): void => {
    const points = studyPoints(def.kind, times, values);
    try {
        if (full || points.length === 0) def.series.setData(points);
        else def.series.update(points[points.length - 1]);
    } catch {
        // `update` refuses a time before its last point. CVD can cause that, because the open candle has no taker
        // volume. Then the whole line is written.
        try { def.series.setData(points); } catch { /* chart removed */ }
    }
};

interface StudiesInput {
    refs: ChartRefs;
    paint: StudyPaint;
    settings: ChartIndicatorSettings;
    symbol: string;
    interval: ChartInterval;
    status: ChartFeedStatus;
    loadSeq: number;
    liveKline: LiveKline | null | undefined;
    staleKlineRef: React.RefObject<LiveKline | null | undefined>;
    hoverReadout: HoverReadout;
    overPlot: boolean;
    overPlotRef: React.RefObject<boolean>;
    setHoveredCandleAttr: (time: number | null) => void;
    scheduleRepaint: () => void;
}

/** Draws the studies and fills the legend. Returns the volume of a candle. */
export const useChartStudies = ({
    refs, paint, settings, symbol, interval, status, loadSeq, liveKline, staleKlineRef, hoverReadout, overPlot,
    overPlotRef, setHoveredCandleAttr, scheduleRepaint,
}: StudiesInput): ((time: number) => number | null) => {
    // Builds the lines again when the coin, timeframe or choice of studies changes. Removing a pane moves the others,
    // so all of them are built together. In between, `refreshStudies` updates the same lines, without flicker.
    useEffect(() => {
        const chart = refs.chart.current;
        if (!chart) return;
        const removeAll = (list: typeof refs.paneSeries.current): void => {
            for (const s of list) { try { chart.removeSeries(s); } catch { /* already gone */ } }
        };
        removeAll(refs.studyLines.current);
        refs.studyLines.current = [];
        const { visible } = settings;
        // Before the return below, or a study that was switched off during a load stays painted.
        paint.visible.current = visible;
        paint.band.current = null;
        if (rowsOf(refs).length === 0) { refs.refreshStudies.current = () => {}; scheduleRepaint(); return; }

        const main = addMainStudies(chart, visible, () => refs.avwapAnchor.current);
        refs.studyLines.current = main.series;
        removeAll(refs.paneSeries.current);
        refs.paneSeries.current = [];
        while (chart.panes().length > 1) {
            try { chart.removePane(chart.panes().length - 1); } catch { break; }
        }
        const sub = addSubPaneStudies(chart, visible);
        refs.paneSeries.current = sub.series;
        const defs: StudyDef[] = [...main.defs, ...sub.defs];
        const bandCalc: BandCalc | null = main.band;

        const refresh = (full: boolean): void => {
            const rows = rowsOf(refs);
            if (rows.length === 0) return;
            const lastClose = rows[rows.length - 1].close;
            const legendSeries: Record<string, Series> = {};
            // Levels and swings are no lines, so the overlay paints them.
            paint.sessionLevels.current = visible.sessionLevels && Number.isFinite(lastClose)
                ? readSessionLevels(rows, lastClose)
                : [];
            paint.swings.current = visible.swings ? readSwings(rows) : null;
            const times = rows.map(c => c.time as UTCTimestamp);
            for (const def of defs) {
                const values = def.calc(rows);
                if (def.name) legendSeries[def.name] = values;
                drawStudy(def, times, values, full);
            }
            if (bandCalc) {
                const { mid, upper, lower } = bandCalc(rows);
                paint.band.current = { times: rows.map(c => c.time), upper, lower };
                legendSeries.bollMid = mid;
                legendSeries.bollUpper = upper;
                legendSeries.bollLower = lower;
            }
            updateLegend(refs, rows, legendSeries, full);
            // On the next frame. The library has not placed the new panes yet, so painting now would use the old
            // positions.
            scheduleRepaint();
            // With the pointer away, the legend stays on the newest candle.
            if (!overPlotRef.current || refs.legendTime.current === null) {
                const bar = refs.legend.current && legendBarAt(refs.legend.current, rows.length - 1);
                if (bar) hoverReadout.setBar(bar);
            }
        };
        refs.refreshStudies.current = refresh;
        refresh(true);
    }, [refs, paint.visible, paint.band, paint.sessionLevels, paint.swings, overPlotRef, hoverReadout, symbol, interval, settings, status, loadSeq, scheduleRepaint]);

    // After the lines above, so none still has the old timeframe.
    useEffect(() => {
        if (loadSeq > 0) return openOnRecentBars(refs.chart.current?.timeScale(), () => refs.rows.current.length);
    }, [refs, loadSeq]);

    // Each tick updates the studies, and a closed candle calculates them again.
    useEffect(() => {
        if (!liveKline || liveKline === staleKlineRef.current) return;
        refs.refreshStudies.current(liveKline.closed === true);
    }, [refs, staleKlineRef, liveKline]);

    // When the pointer leaves, the legend goes back to the newest candle.
    useEffect(() => {
        const legend = refs.legend.current;
        if (overPlot || !legend) return;
        const bar = legendBarAt(legend, legend.times.length - 1);
        if (!bar) return;
        hoverReadout.setBar(bar);
        // So pointing at the same candle again counts as a change.
        refs.legendTime.current = bar.time;
        setHoveredCandleAttr(null);
    }, [refs, overPlot, settings, symbol, interval, status, hoverReadout, setHoveredCandleAttr]);

    return useCallback((time: number): number | null => {
        const v = refs.legend.current?.volumes.get(time);
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
    }, [refs]);
};
