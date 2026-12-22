/**
 * The chart's timeframe vocabulary — pure data, in a util so the agent-side
 * services can read it without importing a component.
 *
 * `chatTurnRunner` needs the bar length in seconds to anchor drawings, and it
 * used to import `intervalSeconds` from `TradingChart`. That made a service
 * depend on a component at runtime: the bundler had to pull the chart (and
 * lightweight-charts) into a path that never draws one. The vocabulary lives
 * here instead; the component imports it like any other reader.
 */

/** Every timeframe Binance klines serve — the pool the user picks from. */
export const CHART_INTERVALS = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1D', '3D', '1W', '1M'] as const;
export type ChartInterval = (typeof CHART_INTERVALS)[number];

/** The bar's default selection — the set the toolbar shipped with before it
 *  became customizable (TradingView-style: pick which intervals appear). */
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

/** Chart timeframe → Binance kline interval. Never lowercase: '1M' is the
 *  monthly, and lowercasing it would silently request 1-minute bars. */
export const toKlineInterval = (interval: ChartInterval): string => KLINE_OF[interval] ?? interval;

/** Bar length in MILLISECONDS, by kline interval spelling. ONE table: the
 *  candle TTL, the desk tools, plan validity and outcome capture all read it.
 *  '1M' is the monthly (Binance's own spelling); every other key is lowercase. */
const INTERVAL_MS: Readonly<Record<string, number>> = Object.freeze({
    '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
    '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '6h': 21_600_000, '8h': 28_800_000,
    '12h': 43_200_000, '1d': 86_400_000, '3d': 259_200_000, '1w': 604_800_000, '1M': 2_592_000_000,
});

/** Exact-spelling bar length in ms, or undefined. Each caller keeps its own
 *  fallback: the desk tools use 0, plan validity 24 h, outcome capture 1 h. */
export const intervalMsOf = (interval: string): number | undefined => INTERVAL_MS[interval];

/** Bar length in SECONDS for each timeframe — the drawings' data-space ruler. */
export const intervalSeconds = (interval: ChartInterval): number =>
    (intervalMsOf(interval === '1M' ? interval : interval.toLowerCase()) ?? 900_000) / 1000;
