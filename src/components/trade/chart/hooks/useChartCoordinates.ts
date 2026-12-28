import { useMemo } from 'react';
import type React from 'react';
import { resolveEffectiveMagnetMode, resolveMagnetThresholdPx, type MagnetMode } from '../../../../services/trade/chartDeckCore';
import type { DrawPoint } from '../../../../services/trade/chartDrawings';
import type { ChartInterval } from '../../../../utils/chartIntervals';
import type { MagnetSnapResult, ScreenXY } from '../../drawingHitTest';
import { dataToScreen, screenToData, snapToCandle } from '../chartCoordinates';
import type { ChartRefs } from './useChartRefs';

export interface ChartCoordinates {
    toScreen: (p: DrawPoint) => ScreenXY | null;
    toData: (x: number, y: number) => DrawPoint | null;
    /** Pulls a point to the nearest candle price, if the magnet is on. Ctrl switches it. */
    magnetPoint: (pt: ScreenXY, ctrlPressed?: boolean) => MagnetSnapResult;
    /** The size of the plot, without the price axis and the 28 px time axis. */
    plotSize: () => { plotW: number; plotH: number };
}

/** The place of a time and price on this chart, and back. */
export const useChartCoordinates = (
    refs: ChartRefs, interval: ChartInterval, magnetModeRef: React.RefObject<MagnetMode>,
): ChartCoordinates => useMemo(() => {
    const space = () => ({
        chart: refs.chart.current, series: refs.candles.current, rows: refs.rows.current, interval,
    });
    return {
        toScreen: p => dataToScreen(space(), p),
        toData: (x, y) => screenToData(space(), x, y),
        magnetPoint: (pt, ctrlPressed = false) => snapToCandle(
            space(), pt, resolveMagnetThresholdPx(resolveEffectiveMagnetMode(magnetModeRef.current, ctrlPressed)),
        ),
        plotSize: () => ({
            plotW: Math.max(0, (refs.host.current?.clientWidth ?? 600) - refs.axisW.current),
            plotH: Math.max(0, (refs.host.current?.clientHeight ?? 400) - 28),
        }),
    };
}, [refs, interval, magnetModeRef]);
