/** Coin names, the list of coins that trade, and each coin's smallest price and size step. */
import { getCached, setCache } from './cache';
import { POINT_IN_TIME_FETCH_MS, robustFuturesFetch } from './binanceFetch';

/** 'btc', 'BTC/USDT' and 'BTCUSDT' all become 'BTCUSDT'. */
export const normalizeSymbol = (input: string): string => {
    let symbol = input.toUpperCase().replace(/[^A-Z0-9]/g, '');

    if (!symbol.endsWith('USDT') && !symbol.endsWith('BUSD')) {
        symbol = symbol + 'USDT';
    }

    return symbol;
};

/** One coin's last 24 hours. */
export interface SymbolTicker {
    symbol: string;
    lastPrice: number;
    changePercent24h: number;
    quoteVolume: number;
}

export interface SymbolMeta extends SymbolTicker {
    baseAsset: string;
}

let allFuturesSymbolsInFlight: Promise<SymbolMeta[]> | null = null;

/**
 * Every USDT perpetual that trades now, the busiest first. The exchange lists coins and prices in two places: a coin
 * needs both, and prices alone will do when the coin list can't be reached.
 */
export const fetchAllFuturesSymbols = async (): Promise<SymbolMeta[]> => {
    const cacheKey = 'allfutsymbols_v1';
    const cached = getCached<SymbolMeta[]>(cacheKey);
    if (cached) return cached;
    // Many checks at once share one download.
    if (allFuturesSymbolsInFlight) return allFuturesSymbolsInFlight;
    allFuturesSymbolsInFlight = (async () => {
        const [tickers, info] = await Promise.all([
            robustFuturesFetch('/fapi/v1/ticker/24hr').then(r => r.json()).catch(() => null),
            robustFuturesFetch('/fapi/v1/exchangeInfo').then(r => r.json()).catch(() => null),
        ]);
        if (!Array.isArray(tickers)) return [];
        const baseByName = new Map<string, string>();
        if (info && Array.isArray(info.symbols)) {
            for (const s of info.symbols) {
                if (s?.status === 'TRADING' && s?.contractType === 'PERPETUAL'
                    && s?.quoteAsset === 'USDT' && typeof s.symbol === 'string') {
                    baseByName.set(s.symbol, String(s.baseAsset ?? s.symbol.replace(/USDT$/, '')));
                }
            }
        }
        /** Numbers arrive as text. */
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
 * Does this coin trade? 'unverified' means the list was slow or failed. Callers then let the exchange decide, so a
 * freshly listed coin is never refused by mistake.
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

/** Throws for a coin that certainly doesn't trade, before anything is fetched for it. */
export const ensureKnownSymbol = async (normalizedSymbol: string): Promise<void> => {
    if (await verifySymbolAgainstUniverse(normalizedSymbol) === 'unknown-symbol') {
        throw new Error(`unknown symbol "${normalizedSymbol}" — not a TRADING USDT perpetual in the live universe; call run_screener or find_best_setups for real symbols`);
    }
};

/** True for the refusal above. Callers pass it on instead of answering "no data". */
export const isUnknownSymbol = (error: unknown): boolean =>
    error instanceof Error && error.message.startsWith('unknown symbol');

/** The smallest steps in which a coin's price and size can move. */
export interface SymbolUnits {
    symbol: string;
    baseAsset: string;
    quoteAsset: string;
    tickSize: number | null;
    stepSize: number | null;
}
/** Steps change when coins are listed, not when prices move. */
const SYMBOL_UNITS_TTL = 6 * 3600_000;

/** Null when they can't be read. Never a guess. */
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
