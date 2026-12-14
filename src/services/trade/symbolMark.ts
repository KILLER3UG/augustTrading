/**
 * symbolMark — the ONE answer to "what is the live mark for THIS symbol?".
 *
 * WHY. The viewed chart's snapshot carries one `markPrice`, and it is the
 * price of whatever coin the chart shows. Several readers took it as "the live
 * mark" without asking which coin it belonged to: a ZECUSDT short card (entry
 * 717) read BTC's 46,9xx while the chart showed BTC, and every guard on it
 * fired falsely — "+6447% from entry", "Price breached SL", a plausibility
 * notice that the target sat 98% below "the live price", an adversary review
 * run against BTC candles. The level-watch was right all along because it
 * ticks only the viewed symbol's plans.
 *
 * The rule here: a mark is used only when it is KNOWN to be this symbol's.
 *  1. The chart snapshot's mark, when the snapshot names this symbol.
 *  2. Otherwise this symbol's own stream frame (`futuresStreams`), only while
 *     it is fresh (`SYMBOL_MARK_FRESH_MS`).
 *  3. Otherwise null. A null mark makes every reader say "unverified" (no
 *     drift chip, no SL-breach alarm, no distance claim). It never borrows
 *     another symbol's price.
 */
import { getPaperLiveFrame } from './futuresStreams';

/** A stream frame older than this is not a live mark. The frames arrive at
 *  ~1s while a socket is up; 10s tolerates a hiccup without letting a
 *  disconnected feed's last print pass as live. */
export const SYMBOL_MARK_FRESH_MS = 10_000;

/** The part of a chart snapshot this module reads. Structural, so a service
 *  can pass the canvas snapshot without importing the component type. */
export interface ChartMarkSource {
    symbol?: string | null;
    markPrice?: number | null;
}

/** BTC, btcusdt, BTC/USDT and BTC-USDT all compare equal; ZEC and BTC never do. */
export const symbolKey = (symbol: string | null | undefined): string => {
    const s = (symbol ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!s) return '';
    return /(USDT|USDC|BUSD|USD)$/.test(s) ? s : `${s}USDT`;
};

export const sameSymbol = (a: string | null | undefined, b: string | null | undefined): boolean => {
    const ka = symbolKey(a);
    return ka !== '' && ka === symbolKey(b);
};

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Pure core: pick this symbol's mark from the sources a caller already read.
 *  `frameMark` must already be this symbol's fresh frame (or null). */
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
