/**
 * Loads the current futures price of a coin, for price alerts and plans on coins that aren't on the chart. In a small
 * file of its own, because MarketDataService would bring much more with it. Ends after about 4 seconds; null when it
 * fails, and the caller tries again.
 */
import { BINANCE_FUTURES_REST_BASES } from '../../config/exchangeEndpoints';

export const fetchMarkPrice = async (symbol: string): Promise<number | null> => {
    try {
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(4000)
            : undefined;
        const response = await fetch(
            `${BINANCE_FUTURES_REST_BASES[0]}/fapi/v1/premiumIndex?symbol=${encodeURIComponent(symbol)}`,
            signal ? { signal } : undefined,
        );
        if (!response.ok) return null;
        const data: unknown = await response.json();
        const raw = (data as { markPrice?: unknown } | null)?.markPrice;
        const price = typeof raw === 'string' ? parseFloat(raw) : NaN;
        return Number.isFinite(price) && price > 0 ? price : null;
    } catch {
        return null;
    }
};
