/**
 * The timeframes of the chart, in a file without other imports, so that services can use them without loading the
 * chart.
 */

/** Every timeframe Binance klines serve — the pool the user picks from. */
export const CHART_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1D', '3D', '1W', '1M'] as const;
export type ChartInterval = (typeof CHART_INTERVALS)[number];

/** The ones the toolbar shows by default. */
export const DEFAULT_CHART_INTERVALS: readonly ChartInterval[] = ['1m', '5m', '15m', '1h', '4h', '1D'];

/** Canonical composer timeframe ladder derived from CHART_INTERVALS. */
export const COMPOSER_TIMEFRAMES: readonly ChartInterval[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1D'];

/** Canonical kline-API interval subsets for desk tool JSON schemas. */
export const KLINE_INTERVALS_5M_TO_1H: readonly string[] = ['5m', '15m', '1h'];
export const KLINE_INTERVALS_15M_TO_4H: readonly string[] = ['15m', '1h', '4h'];
export const KLINE_INTERVALS_15M_TO_1D: readonly string[] = ['15m', '1h', '4h', '1d'];
export const KLINE_INTERVALS_5M_TO_4H: readonly string[] = ['5m', '15m', '1h', '4h'];
export const KLINE_INTERVALS_5M_TO_1D: readonly string[] = ['5m', '15m', '1h', '4h', '1d'];
export const AMT_SETUP_TIMEFRAMES: readonly string[] = ['15m', '30m', '1h', '4h'];
export const AMT_TRIGGER_TIMEFRAMES: readonly string[] = ['5m', '15m', '30m', '1h'];
export const KLINE_INTERVALS_ALL_INTRADAY_1D: readonly string[] = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d'];

/** KlineService/Binance interval strings for each supported timeframe. */
const KLINE_OF: Partial<Record<ChartInterval, string>> = { '1D': '1d', '3D': '3d', '1W': '1w' };

/** The name Binance uses. Never in small letters: '1M' is a month, '1m' a minute. */
export const toKlineInterval = (interval: ChartInterval): string => KLINE_OF[interval] ?? interval;

/** The length of each timeframe in ms, for the whole app. '1M' is a month. */
const INTERVAL_MS: Readonly<Record<string, number>> = Object.freeze({
    '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
    '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '6h': 21_600_000, '8h': 28_800_000,
    '12h': 43_200_000, '1d': 86_400_000, '3d': 259_200_000, '1w': 604_800_000, '1M': 2_592_000_000,
});

/** The length in ms, or undefined for an unknown name. Each caller has its own default. */
export const intervalMsOf = (interval: string): number | undefined => INTERVAL_MS[interval];

/** Bar length in SECONDS for each timeframe — the drawings' data-space ruler. */
export const intervalSeconds = (interval: ChartInterval): number =>
    (intervalMsOf(interval === '1M' ? interval : interval.toLowerCase()) ?? 900_000) / 1000;
