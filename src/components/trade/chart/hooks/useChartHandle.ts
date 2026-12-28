import { useEffect } from 'react';
import type React from 'react';
import type { ChartLevel } from '../../../../services/trade/chartData';
import type { ChartDrawing, DrawPoint } from '../../../../services/trade/chartDrawings';
import type { PriceScaleMode } from '../../../../services/trade/chartGeometry';
import type { MessageLevelLines } from '../../../../services/trade/keyLevels';
import type { ChartInterval } from '../../../../utils/chartIntervals';
import type { ScreenXY } from '../../drawingHitTest';
import { captureChart, readChartSnapshot } from '../chartSnapshot';
import type { ChartHandle } from '../chartTypes';
import type { ChartRefs } from './useChartRefs';
import { chatLinesFor } from './useLevelLines';

interface HandleInput {
    chartHandle: React.RefObject<ChartHandle | null> | undefined;
    refs: ChartRefs;
    latest: {
        drawings: React.RefObject<ChartDrawing[]>;
        modelDrawings: React.RefObject<ChartDrawing[]>;
        drawingsHidden: React.RefObject<boolean>;
        scaleMode: React.RefObject<PriceScaleMode>;
    };
    symbol: string;
    interval: ChartInterval;
    price: number | null;
    levels: ChartLevel[];
    chatLevels: MessageLevelLines | null | undefined;
    commit: (nextUser: ChartDrawing[]) => void;
    toScreen: (p: DrawPoint) => ScreenXY | null;
}

/** What the parent can ask for: the picture, the data, and clearing the trader's drawings. */
export const useChartHandle = ({
    chartHandle, refs, latest, symbol, interval, price, levels, chatLevels, commit, toScreen,
}: HandleInput): void => {
    useEffect(() => {
        if (!chartHandle) return;
        const drawings = () => ({ userDrawings: latest.drawings.current, modelDrawings: latest.modelDrawings.current });
        chartHandle.current = {
            capturePng: () => {
                const chart = refs.chart.current;
                const host = refs.host.current;
                if (!chart || !host) return null;
                return captureChart({
                    chart, host, overlay: refs.overlay.current, axisWidth: refs.axisW.current, symbol, toScreen,
                    ...drawings(), drawingsHidden: latest.drawingsHidden.current,
                });
            },
            getSnapshot: () => {
                const series = refs.candles.current;
                if (!series) return null;
                return readChartSnapshot({
                    chart: refs.chart.current, series, host: refs.host.current, rows: refs.rows.current,
                    symbol, interval, priceScaleMode: latest.scaleMode.current,
                    studies: refs.legend.current?.series ?? {},
                    ...drawings(),
                    markPrice: price,
                    levels: [...levels, ...chatLinesFor(chatLevels, symbol)],
                });
            },
            clearUserDrawings: () => commit([]),
        };
        return () => { chartHandle.current = null; };
    }, [chartHandle, refs, latest, symbol, interval, price, levels, chatLevels, commit, toScreen]);
};
