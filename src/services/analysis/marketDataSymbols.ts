/**
 * Symbol vocabulary and the live USDT-perp universe for MarketDataService:
 * normalization, the cached universe, the point-in-time symbol guard and the
 * contract units. Split out so the ratio reads can use the same guard without
 * importing the service that re-exports them.
 */

import { getCached, setCache } from './marketDataCache';
import { POINT_IN_TIME_FETCH_MS, robustFuturesFetch } from './marketDataFetch';

/**
 * Normalize symbol format for Binance API
 * Handles various input formats: BTC, BTCUSDT, BTC/USDT, btc
 */
export const normalizeSymbol = (input: string): string => {
    let symbol = input.toUpperCase().replace(/[^A-Z0-9]/g, '');

    // If it doesn't end with USDT, add it
    if (!symbol.endsWith('USDT') && !symbol.endsWith('BUSD')) {
        symbol = symbol + 'USDT';
    }

    return symbol;
};

/**
 * 24h stats for one USDT-perpetual symbol as returned by the public futures
 * ticker endpoint (/fapi/v1/ticker/24hr). Lives on as the base shape of
 * `SymbolMeta` below; the old zero-caller `fetchTopFuturesSymbols` wrapper
 * (a `topfutsymbols_<limit>` cached fetch) was removed in the 2026-09 audit
 * dead-code purge.
 */
export interface SymbolTicker {
    symbol: string;
    lastPrice: number;
    changePercent24h: number;
    quoteVolume: number;
}

/** One tradable USDT-perpetual in the symbol picker: ticker stats + the base
 *  asset (the description column) from exchangeInfo. The ticker endpoint
 *  alone misses zero-volume listings; exchangeInfo alone has no prices —
 *  the picker universe is their INTERSECTION, falling back to the traded
 *  set when exchangeInfo is unreachable. */
export interface SymbolMeta extends SymbolTicker {
    baseAsset: string;
}

let allFuturesSymbolsInFlight: Promise<SymbolMeta[]> | null = null;

export const fetchAllFuturesSymbols = async (): Promise<SymbolMeta[]> => {
    const cacheKey = 'allfutsymbols_v1';
    const cached = getCached<SymbolMeta[]>(cacheKey);
    if (cached) return cached;
    // Coalesce concurrent cold callers — N parallel symbol checks must not
    // turn into N full-universe fetch bursts.
    if (allFuturesSymbolsInFlight) return allFuturesSymbolsInFlight;
    allFuturesSymbolsInFlight = (async () => {
        const [tickers, info] = await Promise.all([
            robustFuturesFetch('/fapi/v1/ticker/24hr').then(r => r.json()).catch(() => null),
            robustFuturesFetch('/fapi/v1/exchangeInfo').then(r => r.json()).catch(() => null),
        ]);
        if (!Array.isArray(tickers)) return [];
        // Only TRADING perpetuals quoted in USDT — the app's whole universe.
        const baseByName = new Map<string, string>();
        if (info && Array.isArray(info.symbols)) {
            for (const s of info.symbols) {
                if (s?.status === 'TRADING' && s?.contractType === 'PERPETUAL'
                    && s?.quoteAsset === 'USDT' && typeof s.symbol === 'string') {
                    baseByName.set(s.symbol, String(s.baseAsset ?? s.symbol.replace(/USDT$/, '')));
                }
            }
        }
        /** A 24h ticker row from /fapi/v1/ticker/24hr (decimals as strings). */
        type TickerRow = { symbol: string; lastPrice: string; priceChangePercent: string; quoteVolume: string };
        const fromTicker = (t: TickerRow, baseAsset: string): SymbolMeta => ({
            symbol: t.symbol,
            baseAsset,
            lastPrice: parseFloat(t.lastPrice) || 0,
            changePercent24h: parseFloat(t.priceChangePercent) || 0,
            quoteVolume: parseFloat(t.quoteVolume) || 0,
        });
        const rows: SymbolMeta[] = baseByName.size > 0
            ? (tickers as TickerRow[])
                .filter(t => typeof t?.symbol === 'string' && baseByName.has(t.symbol))
                .map(t => fromTicker(t, baseByName.get(t.symbol)!))
            : (tickers as TickerRow[])
                .filter(t => typeof t?.symbol === 'string' && t.symbol.endsWith('USDT') && !/[_-]/.test(t.symbol))
                .map(t => fromTicker(t, t.symbol.replace(/USDT$/, '')));
        rows.sort((a, b) => b.quoteVolume - a.quoteVolume);
        if (rows.length > 0) setCache(cacheKey, rows);
        return rows;
    })().finally(() => { allFuturesSymbolsInFlight = null; });
    return allFuturesSymbolsInFlight;
};

export type SymbolUniverseVerdict = 'verified' | 'unverified' | 'unknown-symbol';

/**
 * Check a symbol against the LIVE USDT-perp universe under a bounded budget.
 *  - 'verified':       the universe answered and lists the symbol.
 *  - 'unknown-symbol': the universe answered and does NOT list it — callers
 *                      refuse immediately, with zero wasted venue round-trips.
 *  - 'unverified':     the universe is cold, slow or errored — callers FAIL
 *                      OPEN and let the venue decide, so a valid or freshly
 *                      listed perp is never falsely blocked.
 */
export const verifySymbolAgainstUniverse = async (
    symbol: string,
    options: { budgetMs?: number } = {},
): Promise<SymbolUniverseVerdict> => {
    const normalized = normalizeSymbol(symbol);
    const budgetMs = typeof options.budgetMs === 'number' && Number.isFinite(options.budgetMs) && options.budgetMs > 0
        ? options.budgetMs
        : 3000;
    try {
        const universe = await Promise.race([
            fetchAllFuturesSymbols(),
            new Promise<null>(resolve => { setTimeout(() => resolve(null), budgetMs); }),
        ]);
        if (!Array.isArray(universe) || universe.length === 0) return 'unverified';
        return universe.some(s => s.symbol === normalized) ? 'verified' : 'unknown-symbol';
    } catch {
        return 'unverified';
    }
};

/**
 * Point-in-time fetcher guard: a symbol the live universe POSITIVELY excludes
 * refuses before ANY venue HTTP call (zero wasted round-trips). Fails OPEN on
 * a cold/timed-out/errored universe — a valid or freshly listed perp is never
 * blocked. The message is the refusal receipt the tool layer surfaces.
 */
export const ensureKnownSymbol = async (normalizedSymbol: string): Promise<void> => {
    if (await verifySymbolAgainstUniverse(normalizedSymbol) === 'unknown-symbol') {
        throw new Error(`unknown symbol "${normalizedSymbol}" — not a TRADING USDT perpetual in the live universe; call run_screener or find_best_setups for real symbols`);
    }
};

/** True for the refusal above. Callers pass it on instead of answering "no data". */
export const isUnknownSymbol = (error: unknown): boolean =>
    error instanceof Error && error.message.startsWith('unknown symbol');

/** The MARKET_SCHEMA units half (Meta-RAM): one symbol's tick and lot steps
 *  from exchangeInfo's PRICE_FILTER / LOT_SIZE. These are the contract units
 *  an entry/stop must respect — the schema index file carries them so a seat
 *  reads "tick 0.1" instead of guessing precision. exchangeInfo changes on
 *  listing events, not on price, so the cache is long (6h); a failed fetch
 *  returns null and the schema says "unverified", never a made-up number. */
export interface SymbolUnits {
    symbol: string;
    baseAsset: string;
    quoteAsset: string;
    tickSize: number | null;
    stepSize: number | null;
}
const SYMBOL_UNITS_TTL = 6 * 3600_000;
export const fetchSymbolUnits = async (symbol: string): Promise<SymbolUnits | null> => {
    const normalizedSymbol = normalizeSymbol(symbol);
    const cacheKey = `symbolunits_${normalizedSymbol}`;
    const cached = getCached<SymbolUnits | null>(cacheKey, SYMBOL_UNITS_TTL);
    if (cached !== null) return cached;
    try {
        const response = await robustFuturesFetch('/fapi/v1/exchangeInfo', POINT_IN_TIME_FETCH_MS);
        const info = await response.json();
        const row = Array.isArray(info?.symbols)
            ? info.symbols.find((s: { symbol?: unknown } | null) => s?.symbol === normalizedSymbol)
            : null;
        if (!row) return null;
        const filters = Array.isArray(row.filters) ? row.filters : [];
        const price = filters.find((f: { filterType?: unknown } | null) => f?.filterType === 'PRICE_FILTER');
        const lot = filters.find((f: { filterType?: unknown } | null) => f?.filterType === 'LOT_SIZE');
        const num = (v: unknown): number | null => {
            const n = Number(v);
            return Number.isFinite(n) && n > 0 ? n : null;
        };
        const units: SymbolUnits = {
            symbol: normalizedSymbol,
            baseAsset: String(row.baseAsset ?? normalizedSymbol.replace(/USDT$/, '')),
            quoteAsset: String(row.quoteAsset ?? 'USDT'),
            tickSize: num(price?.tickSize),
            stepSize: num(lot?.stepSize),
        };
        setCache(cacheKey, units);
        return units;
    } catch {
        return null;
    }
};
