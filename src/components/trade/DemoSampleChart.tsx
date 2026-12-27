/**
 * DemoSampleChart — what the public web demo shows when Binance cannot be
 * reached: a hand-made sample chart under a label that says so.
 *
 * It is its own chart, laid over the empty one, so no sample candle enters the
 * series that August, the alerts and the paper trades read. The real chart
 * keeps retrying underneath and takes over as soon as live prices arrive.
 */
import React, { useEffect, useRef } from 'react';
import { CandlestickSeries, createChart, LineStyle, type UTCTimestamp } from 'lightweight-charts';
import { buildDemoCandles, DEMO_CHART_LEVELS } from '../../services/demo/demoCandles';
import { chartColor } from '../../utils/themeColors';
import { Button } from '../ui/Button';

const DemoSampleChart: React.FC<{ onRetry: () => void }> = ({ onRetry }) => {
    const hostRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const host = hostRef.current;
        if (!host) return undefined;
        const up = chartColor('--color-emerald-500', '#22c55e');
        const down = chartColor('--color-rose-500', '#ef4444');
        const ink = chartColor('--color-zinc-500', '#9d998f');
        const chart = createChart(host, {
            autoSize: true,
            layout: { background: { color: 'transparent' }, textColor: ink, attributionLogo: false },
            grid: { vertLines: { visible: false }, horzLines: { color: 'rgba(255,255,255,0.025)' } },
            rightPriceScale: { borderColor: 'rgba(255,255,255,0.08)' },
            // No dates: these bars never happened.
            timeScale: { visible: false },
            crosshair: { vertLine: { visible: false, labelVisible: false }, horzLine: { visible: false, labelVisible: false } },
            handleScroll: false,
            handleScale: false,
        });
        const series = chart.addSeries(CandlestickSeries, {
            upColor: up, downColor: down, borderUpColor: up, borderDownColor: down, wickUpColor: up, wickDownColor: down,
            priceLineVisible: false, lastValueVisible: false, priceFormat: { type: 'price', precision: 0, minMove: 1 },
        });
        series.setData(buildDemoCandles().map(c => ({ ...c, time: c.time as UTCTimestamp })));
        for (const level of DEMO_CHART_LEVELS) {
            series.createPriceLine({ price: level.price, title: level.label, color: ink, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true });
        }
        chart.timeScale().fitContent();
        const refit = new ResizeObserver(() => chart.timeScale().fitContent());
        refit.observe(host);
        return () => { refit.disconnect(); chart.remove(); };
    }, []);

    return (
        <div data-testid="demo-sample-chart" className="motion-fade absolute inset-0 z-shield flex flex-col bg-surface-page">
            <div role="status" className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-2">
                <p className="min-w-0 text-ui-dense leading-relaxed text-zinc-400">
                    <strong className="font-semibold text-zinc-100">Sample prices.</strong>{' '}
                    Made up for this demo, not market data. Binance could not be reached from here.
                </p>
                <Button onClick={onRetry}>Retry live prices</Button>
            </div>
            <div ref={hostRef} className="min-h-0 flex-1" role="img" aria-label="Sample chart of the BTC range reclaim described in the sample chat" />
        </div>
    );
};

export default DemoSampleChart;
