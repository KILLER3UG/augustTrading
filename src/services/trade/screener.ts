/**
 * Looks through the coins with the most trading (100 by default) and rates each one: RSI and trend on 15 minutes, the
 * playbooks, and how the trader did with this coin. A few coins are loaded at a time, with low priority, and the table
 * fills as they arrive.
 */

import { fetchAllFuturesSymbols } from '../analysis/MarketDataService';
import { spotMirrorSourceNote } from '../analysis/KlineService';
import { eachLimit, fetchScanKlines, type ScanKind } from './scanFeed';
import { rsiSeries, scanSetups } from './setupScan';
import { emaSeries, lastOf } from './chartIndicators';
import { setupRecord } from '../learning/pastTrades/setupRecord';
import { baseOf } from '../../utils/symbol';
import type { Kline } from '../analysis/MarketDataService';
import type { LoggedTrade } from '../../types/trade';

export interface ScreenerRow {
    symbol: string;
    baseAsset: string;
    price: number;
    change24h: number;
    quoteVolume: number;
    /** RSI(14) on the scan interval (null when klines failed/too short). */
    rsi14: number | null;
    /** EMA20/50 trend read on the scan interval. */
    regime: 'up' | 'down' | 'range';
    /** Setups found right now. `barsAgo` is how many candles ago; 0 is the present one. */
    setups: { title: string; side: 'long' | 'short' | 'watch'; barsAgo?: number }[];
    /** The trader's own logged record for THIS coin, e.g. "7W/5L" ('' = no history). */
    edge: string;
    /**
     * True when the candles are from the spot market, because the futures ones couldn't be loaded. The text names such
     * coins.
     */
    degraded: boolean;
}

export interface ScreenerOptions {
    /** How many of the top-by-volume coins to scan (default 100). */
    limit?: number;
    /** Someone waits for the answer: read 20 coins at a time instead of 6, so
     *  the whole market takes about 12 seconds. */
    urgent?: boolean;
    /** Scan timeframe (default 15m). */
    interval?: string;
    /** The trader's logged trades — powers the personal edge column. */
    trades?: LoggedTrade[];
    /** Progressive callback: fires after EVERY row lands. */
    onRows?: (rows: ScreenerRow[]) => void;
    signal?: AbortSignal;
}

/** The last EMA, the same as on the chart. NaN with too few candles. */
const ema = (closes: number[], period: number): number => lastOf(emaSeries(closes, period)) ?? NaN;

const regimeOf = (candles: Kline[]): 'up' | 'down' | 'range' => {
    const closes = candles.map(c => c.close);
    const ema20 = ema(closes, 20);
    const ema50 = ema(closes, 50);
    if (!Number.isFinite(ema20) || !Number.isFinite(ema50)) return 'range';
    const last = closes[closes.length - 1];
    if (ema20 > ema50 && last > ema20) return 'up';
    if (ema20 < ema50 && last < ema20) return 'down';
    return 'range';
};

const edgeFor = (symbol: string, trades: LoggedTrade[]): string => {
    // Canonical base asset (utils/symbol) — the same form
    // setupRecord normalizes both sides to.
    const coin = baseOf(symbol);
    try {
        const stats = setupRecord({ coin }, trades);
        if (stats && stats.sample > 0) return `${stats.wins}W/${stats.losses}L`;
    } catch { /* edge is decorative — never break the scan */ }
    return '';
};

type RowMeta = Pick<ScreenerRow, 'symbol' | 'baseAsset' | 'price' | 'change24h' | 'quoteVolume'>;

/** Rates the candles of one coin. The market watch uses it too, so a score means the same in both. */
export const measureRow = (meta: RowMeta, candles: Kline[], edge: string): ScreenerRow => {
    // The playbooks expect 120 candles; more would change what they see as the earlier high.
    const window = candles.slice(-120);
    const row: ScreenerRow = { ...meta, rsi14: null, regime: 'range', setups: [], edge, degraded: false };
    if (window.length < 15) return row;
    const rsis = rsiSeries(window);
    const last = rsis[rsis.length - 1];
    row.rsi14 = Number.isFinite(last) ? Math.round(last * 10) / 10 : null;
    row.regime = regimeOf(window);
    row.setups = scanSetups(window).slice(0, 4)
        .map(s => ({ title: s.title, side: s.side, barsAgo: s.barsAgo }));
    return row;
};

const scanRow = async (meta: RowMeta, interval: string, trades: LoggedTrade[], kind: ScanKind): Promise<{ row: ScreenerRow; read: boolean }> => {
    const edge = edgeFor(meta.symbol, trades);
    try {
        const tagged = await fetchScanKlines(meta.symbol, interval, 120, kind);
        const row = { ...measureRow(meta, tagged.candles, edge), degraded: tagged.source === 'spot-mirror' };
        return { row, read: tagged.candles.length > 0 };
    } catch { /* klines failed — the row stays price/volume-only */ }
    return { row: measureRow(meta, [], edge), read: false };
};

export interface ScreenerResult {
    rows: ScreenerRow[];
    /**
     * True when the exchange didn't answer: no coins at all, or candles for fewer than 80% of them. Never show this as
     * "nothing found".
     */
    universeFailed: boolean;
}

/** Looks through the coins with the most trading. Returns all rows and whether the exchange failed. */
export const runScreenerWithStatus = async (options: ScreenerOptions = {}): Promise<ScreenerResult> => {
    const { limit = 100, urgent = false, interval = '15m', trades = [], onRows, signal } = options;
    const universeMeta = await fetchAllFuturesSymbols();
    if (universeMeta.length === 0) return { rows: [], universeFailed: true };
    const universe = universeMeta.slice(0, Math.max(1, limit));
    const rows: ScreenerRow[] = [];
    let read = 0;
    const kind: ScanKind = universe.length > 100 && !urgent ? 'panel' : 'desk';
    await eachLimit(universe, urgent ? 20 : 6, async (meta) => {
        const { row, read: answered } = await scanRow({
            symbol: meta.symbol,
            baseAsset: meta.baseAsset,
            price: meta.lastPrice,
            change24h: meta.changePercent24h,
            quoteVolume: meta.quoteVolume,
        }, interval, trades, kind);
        if (signal?.aborted) return;
        if (answered) read += 1;
        rows.push(row);
        onRows?.([...rows]);
    }, signal);
    // They land in the order the exchange answers; callers cut this list short.
    rows.sort((a, b) => b.quoteVolume - a.quoteVolume);
    return { rows, universeFailed: read < rows.length * 0.8 };
};

const SHARED_SCAN_MS = 45_000;
let shared: { interval: string; doneAt: number; scan: Promise<ScreenerResult> } | null = null;

/**
 * Every coin, for the desk tools. One pass takes almost half of what the exchange allows per minute, so calls at the
 * same time share it. A stopped turn doesn't stop it.
 */
export const scanWholeMarket = async (trades: LoggedTrade[], interval = '15m'): Promise<ScreenerResult> => {
    if (!shared || shared.interval !== interval || Date.now() - shared.doneAt > SHARED_SCAN_MS) {
        const run = { interval, doneAt: Infinity, scan: runScreenerWithStatus({ limit: Infinity, urgent: true, interval }) };
        shared = run;
        run.scan.then(r => { run.doneAt = r.universeFailed ? 0 : Date.now(); }, () => { run.doneAt = 0; });
    }
    const { rows, universeFailed } = await shared.scan;
    return { rows: rows.map(r => ({ ...r, edge: edgeFor(r.symbol, trades) })), universeFailed };
};
export const __resetSharedScanForTests = (): void => { shared = null; };

/** Scan the top-N universe; resolves with ALL rows (volume-ordered). */
export const runScreener = async (options: ScreenerOptions = {}): Promise<ScreenerRow[]> => {
    const { rows } = await runScreenerWithStatus(options);
    return rows;
};

/**
 * The result as text for the model. An empty list means that nothing matched. If the exchange failed, the caller must
 * say so instead (`scan.universeFailed`).
 */
export const screenerToMarkdown = (rows: ScreenerRow[], counts = { scanned: rows.length, matched: rows.length }): string => {
    if (rows.length === 0) return `SCREENER — ${counts.scanned} coins read, 0 rows: the scan completed and nothing met this filter. This is a real result, not a feed failure.`;
    const degraded = rows.filter(r => r.degraded);
    const head = 'symbol | price | 24h% | RSI14 | regime | setups | your edge';
    const lines = rows.map(r => {
        const setups = r.setups.length > 0 ? r.setups.map(s => `${s.title} (${s.side})`).join('; ') : '—';
        const regime = r.regime === 'up' ? '▲ up' : r.regime === 'down' ? '▼ down' : '· range';
        const mark = r.degraded ? '*' : '';
        return `${r.symbol}${mark} | ${r.price.toLocaleString()} | ${r.change24h >= 0 ? '+' : ''}${r.change24h.toFixed(1)}% | ${r.rsi14 ?? '—'} | ${regime} | ${setups} | ${r.edge || '—'}`;
    });
    const out = [`SCREENER — ${counts.scanned} coins read on 15m (Binance futures), ${counts.matched} matched, showing ${rows.length}:`, head, ...lines];
    // Explains the `*` at coins with spot prices.
    if (degraded.length > 0) out.push(spotMirrorSourceNote('spot-mirror')!.replace('CANDLE SOURCE: SPOT MIRROR', `CANDLE SOURCE: SPOT MIRROR for ${degraded.map(r => r.symbol).join(', ')}`));
    return out.join('\n');
};
