/**
 * marketVenue — which public tape the desk reads, as a preference.
 *
 * Lives in `utils` (not the adapter service) because the market-data choke
 * points (`MarketDataService`, `KlineService`) must be able to ask the
 * question WITHOUT importing the adapter that answers it — the adapter calls
 * those same services for Binance, and a static cycle between them is exactly
 * the kind of edge `check:boundaries` exists to refuse.
 *
 * A leaf: no network, no DOM, nothing but the stored string.
 */

import { getActiveUsername } from './activeUser';

export type MarketVenue = 'binance' | 'okx' | 'bybit' | 'hyperliquid';

/** Scoped per trader — two profiles on one machine may watch different tapes. */
export const MARKET_VENUE_KEY_PREFIX = 'august_market_venue_v1_';

export const MARKET_VENUE_OPTIONS: ReadonlyArray<{ value: MarketVenue; label: string }> = [
    { value: 'binance', label: 'Binance USD-M' },
    { value: 'okx', label: 'OKX Perps' },
    { value: 'bybit', label: 'Bybit Linear' },
    { value: 'hyperliquid', label: 'Hyperliquid' },
];

export const isMarketVenue = (value: unknown): value is MarketVenue =>
    value === 'binance' || value === 'okx' || value === 'bybit' || value === 'hyperliquid';

export const marketVenueStorageKey = (username?: string): string => {
    const user = (username || getActiveUsername() || 'default').trim() || 'default';
    return `${MARKET_VENUE_KEY_PREFIX}${user.toLowerCase()}`;
};

/** The trader's chosen public feed. Defaults to Binance — the venue every
 *  existing analysis path already reads, so nothing changes for anyone who
 *  never picks one. */
export const getSelectedMarketVenue = (username?: string): MarketVenue => {
    try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(marketVenueStorageKey(username)) : null;
        return isMarketVenue(raw) ? raw : 'binance';
    } catch {
        return 'binance';
    }
};

export const setSelectedMarketVenue = (venue: MarketVenue, username?: string): void => {
    if (!isMarketVenue(venue)) return;
    try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(marketVenueStorageKey(username), venue);
    } catch { /* quota / private mode — the caller keeps the in-memory choice */ }
};
