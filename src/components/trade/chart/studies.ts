/** The study lines on the chart: what each one computes, and the series it is drawn with. */

import {
    HistogramSeries, LineSeries, type IChartApi, type ISeriesApi, type SeriesType, type UTCTimestamp,
} from 'lightweight-charts';
import type { Kline } from '../../../services/analysis/MarketDataService';
import { sessionLevelRows, type LevelRow } from '../../../services/market/levelsCore';
import { candleDelta } from '../../../services/market/orderFlowCore';
import { readStructure, type StructureRead } from '../../../services/market/swingStructureCore';
import {
    atrSeries, bollingerSeries, emaSeries, lastOf, macdSeries, rsiSeries, tsiSeries, vwapSeries,
    type BollingerSeries, type Series,
} from '../../../services/trade/chartIndicators';
import type { ChartIndicatorId, ChartIndicatorSettings } from '../../../services/trade/chartIndicatorSettings';
import { chartColor } from '../../../utils/themeColors';
import type { ChartRow } from './chartTypes';

type Visible = ChartIndicatorSettings['visible'];

/** One drawn study line and how to recompute it from the candles. */
export interface StudyDef {
    series: ISeriesApi<SeriesType>;
    kind: 'line' | 'hist';
    /** Its key in the legend, if it has a row there. */
    name?: string;
    calc: (cs: readonly ChartRow[]) => Series;
}

export type BandCalc = (cs: readonly ChartRow[]) => BollingerSeries;

/** The volume bars' colors, slightly more solid. */
const MACD_HIST_UP = 'rgba(7,181,106,0.55)';
const MACD_HIST_DOWN = 'rgba(247,93,95,0.55)';

/** Top to bottom. The order is fixed, so each study's pane number is known. */
const SUB_PANE_ORDER = ['rsi', 'macd', 'tsi', 'cvd'] as const satisfies readonly ChartIndicatorId[];

/** Rows count time in seconds. The market code counts in milliseconds. */
const klinesOf = (rows: readonly ChartRow[]): Kline[] =>
    rows.map(c => ({ ...c, time: c.time * 1000, volume: c.volume ?? 0 }));

const closesOf = (cs: readonly ChartRow[]): number[] => cs.map(c => c.close);

/** Add the studies drawn over the candles. */
export const addMainStudies = (
    chart: IChartApi, visible: Visible, anchor: () => number | null,
): { series: ISeriesApi<'Line'>[]; defs: StudyDef[]; band: BandCalc | null } => {
    const series: ISeriesApi<'Line'>[] = [];
    const defs: StudyDef[] = [];
    let band: BandCalc | null = null;
    const addLine = (calc: (cs: readonly ChartRow[]) => Series, color: string, name?: string): void => {
        const line = chart.addSeries(LineSeries, {
            color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
        });
        series.push(line);
        defs.push({ series: line, kind: 'line', name, calc });
    };
    if (visible.ema20) addLine(cs => emaSeries(closesOf(cs), 20), chartColor('--color-zinc-500', '#71717a'), 'ema20');
    if (visible.ema200) addLine(cs => emaSeries(closesOf(cs), 200), chartColor('--color-zinc-400', '#a1a1aa'), 'ema200');
    if (visible.boll) {
        const bollColor = chartColor('--color-zinc-500', '#71717a');
        addLine(cs => bollingerSeries(closesOf(cs), 20, 2).mid, bollColor, 'bollMid');
        addLine(cs => bollingerSeries(closesOf(cs), 20, 2).upper, bollColor, 'bollUpper');
        addLine(cs => bollingerSeries(closesOf(cs), 20, 2).lower, bollColor, 'bollLower');
        band = (cs) => bollingerSeries(closesOf(cs), 20, 2);
    }
    // The anchor is read on each calculation, so moving it needs no rebuild.
    if (visible.vwap) addLine(cs => vwapSeries(cs, null), chartColor('--color-zinc-400', '#a1a1aa'), 'vwap');
    if (visible.avwap) addLine(cs => vwapSeries(cs, anchor()), chartColor('--color-zinc-400', '#a1a1aa'), 'avwap');
    return { series, defs, band };
};

/** Add the studies that get a pane of their own. */
export const addSubPaneStudies = (
    chart: IChartApi, visible: Visible,
): { series: ISeriesApi<SeriesType>[]; defs: StudyDef[] } => {
    const series: ISeriesApi<SeriesType>[] = [];
    const defs: StudyDef[] = [];
    const putLine = (pane: number, calc: (cs: readonly ChartRow[]) => Series, color: string, scaleId?: string, name?: string): void => {
        const s = chart.addSeries(LineSeries, {
            color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false,
            crosshairMarkerVisible: false, ...(scaleId ? { priceScaleId: scaleId } : {}),
        }, pane);
        series.push(s);
        defs.push({ series: s, kind: 'line', name, calc });
    };
    const putHist = (pane: number, calc: (cs: readonly ChartRow[]) => Series, name?: string): void => {
        const s = chart.addSeries(HistogramSeries, {
            priceLineVisible: false, lastValueVisible: false,
        }, pane);
        series.push(s);
        defs.push({ series: s, kind: 'hist', name, calc });
    };
    let paneIndex = 1;
    for (const id of SUB_PANE_ORDER) {
        if (!visible[id]) continue;
        const pane = paneIndex;
        if (id === 'rsi') {
            putLine(pane, cs => rsiSeries(closesOf(cs), 6), chartColor('--color-zinc-400', '#a1a1aa'), 'rsi', 'rsi6');
            putLine(pane, cs => rsiSeries(closesOf(cs), 14), chartColor('--color-zinc-400', '#a1a1aa'), 'rsi', 'rsi14');
            putLine(pane, cs => rsiSeries(closesOf(cs), 24), chartColor('--color-lime-400', '#a3e635'), 'rsi', 'rsi24');
            chart.priceScale('rsi', pane).applyOptions({ visible: false });
        } else if (id === 'macd') {
            putHist(pane, cs => macdSeries(closesOf(cs)).histogram, 'macdHist');
            putLine(pane, cs => macdSeries(closesOf(cs)).macd, chartColor('--color-zinc-500', '#71717a'), undefined, 'macd');
            putLine(pane, cs => macdSeries(closesOf(cs)).signal, chartColor('--color-zinc-400', '#a1a1aa'), undefined, 'macdSignal');
        } else if (id === 'tsi') {
            putLine(pane, cs => tsiSeries(closesOf(cs)).tsi, chartColor('--color-zinc-500', '#71717a'), 'tsi', 'tsi');
            putLine(pane, cs => tsiSeries(closesOf(cs)).signal, chartColor('--color-zinc-400', '#a1a1aa'), 'tsi', 'tsiSignal');
            chart.priceScale('tsi', pane).applyOptions({ visible: false });
        } else if (id === 'cvd') {
            // The candle still forming has no taker volume. Skip it and carry the total, or the whole line would
            // vanish on every tick.
            putHist(pane, cs => cs.map(c => {
                const d = candleDelta({ ...c, volume: c.volume ?? 0 });
                return d;
            }), 'cvdDelta');
            putLine(pane, cs => {
                let cum = 0;
                return cs.map(c => {
                    const d = candleDelta({ ...c, volume: c.volume ?? 0 });
                    if (d === null) return null;
                    cum += d;
                    return cum;
                });
            }, chartColor('--color-zinc-300', '#d4d4d8'), undefined, 'cvd');
        }
        const paneApi = chart.panes()[pane];
        if (paneApi) paneApi.setHeight(110);
        paneIndex += 1;
    }
    return { series, defs };
};

interface StudyPoint { time: UTCTimestamp; value: number; color?: string }

/** A study's values as chart points, skipping bars that have none. */
export const studyPoints = (kind: StudyDef['kind'], times: readonly UTCTimestamp[], values: Series): StudyPoint[] => times
    .map((t, i) => {
        const v = values[i];
        if (v === null) return null;
        // Doubled, as OKX shows it and as the legend prints it. The library keeps it single.
        return kind === 'hist'
            ? { time: t, value: 2 * v, color: v >= 0 ? MACD_HIST_UP : MACD_HIST_DOWN }
            : { time: t, value: v };
    })
    .filter((p): p is StudyPoint => p !== null);

export const readSessionLevels = (cs: readonly ChartRow[], reference: number): LevelRow[] => {
    const closesNow = closesOf(cs);
    const atr = lastOf(atrSeries(cs.map(c => c.high), cs.map(c => c.low), closesNow, 14));
    // Levels within half an ATR count as the same one.
    const tolerance = (atr ?? Math.abs(reference) * 0.002) * 0.5;
    return sessionLevelRows(klinesOf(cs), Date.now(), reference, atr, tolerance);
};

export const readSwings = (cs: readonly ChartRow[]): StructureRead | null => readStructure(klinesOf(cs), 2);
