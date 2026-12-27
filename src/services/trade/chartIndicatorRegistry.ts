/**
 * How each indicator is drawn on the chart and removed again. The settings store which ones are on, and
 * `chartIndicators` computes them. A new indicator doesn't compile until it has an entry here, so none can be offered
 * without being drawn, or stay on the chart after it is turned off.
 */

import type { ChartIndicatorId } from './chartIndicatorSettings';
import { CHART_INDICATOR_LABELS } from './chartIndicatorSettings';

/** How a study reaches the screen — and therefore what its teardown is. */
type IndicatorDelivery =
    /** A line/histogram on the price pane. Teardown: `chart.removeSeries`. */
    | 'main-series'
    /** One or more series on their own pane, which must also be removed. */
    | 'sub-series'
    /** Painted over the chart from a ref. To remove it, empty the ref and paint again. */
    | 'overlay'
    /** Known in the settings but not drawn yet, so the menu doesn't offer it. */
    | 'unimplemented';

interface ChartIndicatorSpec {
    id: ChartIndicatorId;
    label: string;
    delivery: IndicatorDelivery;
    /** Its entries in the legend, in order. Empty when it has none. */
    legendKeys: readonly string[];
    /** Where the model gets the same numbers. */
    source?: string;
}

export const CHART_INDICATOR_REGISTRY: Record<ChartIndicatorId, ChartIndicatorSpec> = {
    volume: { id: 'volume', label: CHART_INDICATOR_LABELS.volume, delivery: 'main-series', legendKeys: ['volume'], source: 'chartData.toVolumes' },
    ema20: { id: 'ema20', label: CHART_INDICATOR_LABELS.ema20, delivery: 'main-series', legendKeys: ['ema20'], source: 'chartIndicators.emaSeries' },
    ema200: { id: 'ema200', label: CHART_INDICATOR_LABELS.ema200, delivery: 'main-series', legendKeys: ['ema200'], source: 'chartIndicators.emaSeries' },
    boll: { id: 'boll', label: CHART_INDICATOR_LABELS.boll, delivery: 'main-series', legendKeys: ['bollMid', 'bollUpper', 'bollLower'], source: 'chartIndicators.bollingerSeries' },
    rsi: { id: 'rsi', label: CHART_INDICATOR_LABELS.rsi, delivery: 'sub-series', legendKeys: ['rsi6', 'rsi14', 'rsi24'], source: 'chartIndicators.rsiSeries' },
    macd: { id: 'macd', label: CHART_INDICATOR_LABELS.macd, delivery: 'sub-series', legendKeys: ['macdHist', 'macd', 'macdSignal'], source: 'chartIndicators.macdSeries' },
    tsi: { id: 'tsi', label: CHART_INDICATOR_LABELS.tsi, delivery: 'sub-series', legendKeys: ['tsi', 'tsiSignal'], source: 'chartIndicators.tsiSeries' },
    vwap: { id: 'vwap', label: CHART_INDICATOR_LABELS.vwap, delivery: 'main-series', legendKeys: ['vwap'], source: 'chartIndicators.vwapSeries' },
    avwap: { id: 'avwap', label: CHART_INDICATOR_LABELS.avwap, delivery: 'main-series', legendKeys: ['avwap'], source: 'chartIndicators.vwapSeries' },
    volumeProfile: { id: 'volumeProfile', label: CHART_INDICATOR_LABELS.volumeProfile, delivery: 'overlay', legendKeys: [], source: 'volumeProfileCore.buildVolumeProfile' },
    volumeProfileSession: { id: 'volumeProfileSession', label: CHART_INDICATOR_LABELS.volumeProfileSession, delivery: 'overlay', legendKeys: [], source: 'volumeProfileCore.buildVolumeProfile' },
    sessionLevels: { id: 'sessionLevels', label: CHART_INDICATOR_LABELS.sessionLevels, delivery: 'overlay', legendKeys: [], source: 'levelsCore.sessionLevelRows' },
    swings: { id: 'swings', label: CHART_INDICATOR_LABELS.swings, delivery: 'overlay', legendKeys: [], source: 'swingStructureCore.readStructure' },
    cvd: { id: 'cvd', label: CHART_INDICATOR_LABELS.cvd, delivery: 'sub-series', legendKeys: ['cvdDelta', 'cvd'], source: 'orderFlowCore.candleDelta' },
    // No draw branch exists. Offered in the menu it would be a control that
    // cannot fire — see `offerableIndicatorIds`.
    funding: { id: 'funding', label: CHART_INDICATOR_LABELS.funding, delivery: 'unimplemented', legendKeys: [] },
};

/** Every study the menu may offer: implemented, with a real draw path. */
export const offerableIndicatorIds: readonly ChartIndicatorId[] =
    (Object.keys(CHART_INDICATOR_REGISTRY) as ChartIndicatorId[])
        .filter(id => CHART_INDICATOR_REGISTRY[id].delivery !== 'unimplemented');

/** Studies that own series on the chart (and therefore need `removeSeries`). */
export const seriesIndicatorIds: readonly ChartIndicatorId[] =
    (Object.keys(CHART_INDICATOR_REGISTRY) as ChartIndicatorId[])
        .filter(id => {
            const delivery = CHART_INDICATOR_REGISTRY[id].delivery;
            return delivery === 'main-series' || delivery === 'sub-series';
        });

/** The indicators painted over the chart. */
export const overlayIndicatorIds: readonly ChartIndicatorId[] =
    (Object.keys(CHART_INDICATOR_REGISTRY) as ChartIndicatorId[])
        .filter(id => CHART_INDICATOR_REGISTRY[id].delivery === 'overlay');

/** The legend keys a given visibility set contributes, in registry order. */
