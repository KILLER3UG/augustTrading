/** What BTC and ETH options say about expected movement, from Deribit. */
import { DERIBIT_API_BASE } from '../../../config/exchangeEndpoints';
import { yangZhangVol } from '../../market/volRegimeCore';
import { getCached, setCache } from '../marketDataCache';
import { deribitFetch } from '../marketDataFetch';
import { normalizeSymbol } from '../marketDataSymbols';
import { fetchFuturesOHLCV } from './candles';

const DAY_MS = 86_400_000;

export interface OptionsContext {
    available: boolean;
    reason?: string;
    /** BTC or ETH. */
    symbol?: string;
    /** Movement the options expect over the next 30 days, in percent a year (Deribit's DVOL). */
    dvol?: number;
    /** Movement the futures price really had, in percent a year. */
    realizedVolPct?: number | null;
    realizedVolWindow?: string;
    /** `dvol` minus `realizedVolPct`. Positive when options are priced for more movement than there was. */
    vrp?: number | null;
    fetchedAt?: number;
}

/** The newest DVOL value in Deribit's answer. Rows are [time, open, high, low, close]. */
export const parseDeribitVolIndex = (payload: unknown): number | null => {
    const rows = (payload as { result?: { data?: unknown[] } } | null)?.result?.data;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const last = rows[rows.length - 1];
    const close = Array.isArray(last) ? Number(last[4]) : NaN;
    return Number.isFinite(close) && close > 0 ? close : null;
};

/** Deribit's index exists for BTC and ETH only. */
export const optionsContextGate = (symbol: string): { allowed: boolean; base: string; reason?: string } => {
    const normalized = normalizeSymbol(symbol);
    const base = normalized.replace(/USDT$/, '');
    if (base !== 'BTC' && base !== 'ETH') {
        return { allowed: false, base, reason: `options context is quoted for BTC and ETH only (got ${normalized})` };
    }
    return { allowed: true, base };
};

/** Never throws: a failure answers `available: false` with the reason. */
export const fetchDeribitOptionsContext = async (symbol: string): Promise<OptionsContext> => {
    const { allowed, base, reason } = optionsContextGate(symbol);
    if (!allowed) return { available: false, reason };

    const cacheKey = `deribit_${base}`;
    const cached = getCached<OptionsContext>(cacheKey, 60_000);
    if (cached) return cached;
    try {
        const now = Date.now();
        const response = await deribitFetch(`${DERIBIT_API_BASE}/api/v2/public/get_volatility_index_data?currency=${base}&resolution=3600&start_timestamp=${now - DAY_MS}&end_timestamp=${now}`);
        if (!response.ok) return { available: false, reason: `Deribit returned HTTP ${response.status}` };
        const dvol = parseDeribitVolIndex(await response.json());
        if (dvol === null) return { available: false, reason: 'Deribit returned no usable DVOL value' };

        // DVOL looks 30 days ahead, so it is compared with 30 days of closed daily candles.
        const daily = await fetchFuturesOHLCV(base, '1d', 60).catch(() => []);
        const closed = daily.filter(c => c.time + DAY_MS <= Date.now());
        const realized = closed.length >= 32 ? yangZhangVol(closed.slice(-32), 86_400, 30, 32) : null;
        const realizedVolPct = realized ? realized.annualizedPct : null;
        const result: OptionsContext = {
            available: true,
            symbol: base,
            dvol,
            realizedVolPct,
            realizedVolWindow: `30d daily Yang-Zhang${realized ? '' : ` (unavailable: ${closed.length} closed daily bars)`}`,
            vrp: realizedVolPct !== null ? Number((dvol - realizedVolPct).toPrecision(6)) : null,
            fetchedAt: Date.now(),
        };
        setCache(cacheKey, result);
        return result;
    } catch (error) {
        return { available: false, reason: `Deribit fetch failed: ${error instanceof Error ? error.message : String(error)}` };
    }
};
