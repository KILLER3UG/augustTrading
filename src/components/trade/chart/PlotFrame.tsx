import React from 'react';
import ChartFrame from '../../shared/ChartFrame';

export type ChartFeedStatus = 'loading' | 'live' | 'unavailable';

/** Demo build only: a labelled sample for a visitor who cannot reach Binance. */
const DemoSampleChart = import.meta.env.VITE_DEMO_WORKSPACE === '1' ? React.lazy(() => import('../DemoSampleChart')) : null;

interface PlotFrameProps {
    status: ChartFeedStatus;
    symbol: string;
    /** True once real candles are on the chart: the sample never covers them. */
    hasCandles: boolean;
    onRetry: () => void;
    children: React.ReactNode;
}

/** The trade chart's plot box, with what it shows while candles load or fail. */
export const PlotFrame: React.FC<PlotFrameProps> = ({ status, symbol, hasCandles, onRetry, children }) => (
    <ChartFrame
        variant="plain"
        state={status === 'loading' ? 'loading' : status === 'unavailable' ? 'error' : 'ready'}
        message="Candles unavailable — Binance fetch failed; retrying in 4s."
        onRetry={onRetry}
        errorContent={DemoSampleChart && symbol === 'BTCUSDT' && !hasCandles ? <DemoSampleChart onRetry={onRetry} /> : undefined}
        bodyClassName="flex min-h-0 flex-1 overflow-hidden bg-surface-page"
        testId="trading-chart-plot"
    >
        {children}
    </ChartFrame>
);
