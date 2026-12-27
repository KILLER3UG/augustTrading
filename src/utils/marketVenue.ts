/**
 * Which exchange the market data comes from, as the trader chose. In a file without imports, because both the data
 * services and the exchange adapter need it.
 */

import { getActiveUsername } from './activeUser';

export type MarketVenue = 'binance' | 'okx' | 'bybit' | 'hyperliquid';

/** Scoped per trader — two profiles on one machine may watch different tapes. */
const MARKET_VENUE_KEY_PREFIX = 'august_market_venue_v1_';

export const MARKET_VENUE_OPTIONS: ReadonlyArray<{ value: MarketVenue; label: string }> = [
    { value: 'binance', label: 'Binance USD-M' },
    { value: 'okx', label: 'OKX Perps' },
    { value: 'bybit', label: 'Bybit Linear' },
    { value: 'hyperliquid', label: 'Hyperliquid' },
];

export const isMarketVenue = (value: unknown): value is MarketVenue =>
    value === 'binance' || value === 'okx' || value === 'bybit' || value === 'hyperliquid';

const marketVenueStorageKey = (username?: string): string => {
    const user = (username || getActiveUsername() || 'default').trim() || 'default';
    return `${MARKET_VENUE_KEY_PREFIX}${user.toLowerCase()}`;
};

/** Binance when nothing was chosen. */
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
