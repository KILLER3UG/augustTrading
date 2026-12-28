import {
    CandlestickSeries, createChart, HistogramSeries, type IChartApi, type ISeriesApi,
} from 'lightweight-charts';
import { phtAxisTick } from '../../../utils/timezone';
import { chartColor } from '../../../utils/themeColors';
import { CANDLE_DOWN, CANDLE_UP } from './candleColors';

type ChartTime = number | { year: number; month: number; day: number };

const pad = (n: number): string => String(n).padStart(2, '0');

/** The empty chart with its candles and volume bars. Times are Philippine time, because the library shows UTC. */
export const createPriceChart = (host: HTMLElement): {
    chart: IChartApi;
    candles: ISeriesApi<'Candlestick'>;
    volume: ISeriesApi<'Histogram'>;
} => {
    const chart = createChart(host, {
        autoSize: true,
        layout: {
            background: { color: 'transparent' },
            textColor: chartColor('--color-zinc-500', '#9d998f'),
            attributionLogo: false,
        },
        grid: {
            vertLines: { color: 'rgba(255,255,255,0.025)' },
            horzLines: { color: 'rgba(255,255,255,0.025)' },
        },
        rightPriceScale: {
            borderColor: 'rgba(255,255,255,0.08)',
            scaleMargins: { top: 0.12, bottom: 0.12 },
            entireTextOnly: true,
        },
        timeScale: {
            borderColor: 'rgba(255,255,255,0.08)',
            timeVisible: true,
            secondsVisible: false,
            tickMarkFormatter: (time: ChartTime, tickMarkType: unknown) => {
                if (typeof time !== 'number') return `${time.year}-${pad(time.month)}-${pad(time.day)}`;
                // 0 and 1 are times of day, 2 and up are dates.
                return phtAxisTick(time, Number(tickMarkType) >= 2 ? 'day' : 'time');
            },
        },
        localization: {
            timeFormatter: (time: ChartTime) => (typeof time === 'number'
                ? phtAxisTick(time, 'full')
                : phtAxisTick(Date.UTC(time.year, time.month - 1, time.day) / 1000, 'day')),
        },
        crosshair: { mode: 0 },
    });
    const candles = chart.addSeries(CandlestickSeries, {
        upColor: CANDLE_UP(), downColor: CANDLE_DOWN(),
        borderUpColor: CANDLE_UP(), borderDownColor: CANDLE_DOWN(),
        wickUpColor: CANDLE_UP(), wickDownColor: CANDLE_DOWN(),
        // August draws its own dotted line and tag, which has a countdown.
        priceLineVisible: false,
        lastValueVisible: false,
    });
    const volume = chart.addSeries(HistogramSeries, {
        priceFormat: { type: 'volume' },
        priceScaleId: 'volume',
        lastValueVisible: false,
    });
    chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    return { chart, candles, volume };
};
