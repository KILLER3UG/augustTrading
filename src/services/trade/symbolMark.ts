/**
 * The current price of a certain coin. The chart's price belongs to the coin on the chart; used for another, it would
 * set off false warnings. In order:
 * 1. the chart's price, if it shows this coin
 * 2. the coin's own live price, if it is fresh
 * 3. null; then the caller says it can't check
 */
import { getPaperLiveFrame } from './futuresStreams';

/** Prices come about every second. 10 seconds allow a short break, but not a lost connection. */
export const SYMBOL_MARK_FRESH_MS = 10_000;

/** Only the fields needed here, so that this file doesn't import the component. */
interface ChartMarkSource {
    symbol?: string | null;
    markPrice?: number | null;
}

/** BTC, btcusdt, BTC/USDT and BTC-USDT all compare equal; ZEC and BTC never do. */
const symbolKey = (symbol: string | null | undefined): string => {
    const s = (symbol ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!s) return '';
    return /(USDT|USDC|BUSD|USD)$/.test(s) ? s : `${s}USDT`;
};

export const sameSymbol = (a: string | null | undefined, b: string | null | undefined): boolean => {
    const ka = symbolKey(a);
    return ka !== '' && ka === symbolKey(b);
};

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** `frameMark` must be a fresh price of this coin, or null. */
export const pickSymbolMark = (
    symbol: string | null | undefined,
    sources: { chart?: ChartMarkSource | null; frameMark?: number | null },
): number | null => {
    if (!symbolKey(symbol)) return null;
    const chart = sources.chart;
    if (chart && sameSymbol(chart.symbol, symbol) && positive(chart.markPrice)) return chart.markPrice;
    return positive(sources.frameMark) ? sources.frameMark : null;
};

/** The live mark for `symbol`: the chart's, when the chart shows it, else
 *  this symbol's fresh stream frame, else null. */
export const liveMarkForSymbol = (
    symbol: string | null | undefined,
    chart?: ChartMarkSource | null,
    nowMs: number = Date.now(),
): number | null => {
    if (!symbolKey(symbol)) return null;
    const viaChart = pickSymbolMark(symbol, { chart });
    if (viaChart !== null) return viaChart;
    const frame = getPaperLiveFrame(symbolKey(symbol), SYMBOL_MARK_FRESH_MS, nowMs);
    return pickSymbolMark(symbol, { frameMark: frame?.mark ?? null });
};
