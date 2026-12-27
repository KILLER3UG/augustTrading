/** The exchanges August can trade on, with the texts shown when the trader adds a connection. */

import type { ExchangeVenue } from '../../types/exchange';

interface ExchangeVenueMetadata {
    id: ExchangeVenue;
    name: string;
    shortName: string;
    requiresPassphrase: boolean;
    minApiBalanceNote: string;
    demoNote: string;
    liveHost: string;
    demoHost: string;
}

export const EXCHANGE_VENUES: Readonly<Record<ExchangeVenue, ExchangeVenueMetadata>> = Object.freeze({
    bitget: {
        id: 'bitget',
        name: 'Bitget (USDT-M Futures)',
        shortName: 'Bitget',
        requiresPassphrase: true,
        minApiBalanceNote: '$0 minimum balance to create trading API keys',
        demoNote: 'Create keys inside Bitget Demo Trading (uses paptrading: 1 header)',
        liveHost: 'api.bitget.com',
        demoHost: 'api.bitget.com (Demo)',
    },
    binance: {
        id: 'binance',
        name: 'Binance (USDT-M Futures)',
        shortName: 'Binance',
        requiresPassphrase: false,
        minApiBalanceNote: '$0 minimum balance to create trading API keys',
        demoNote: 'Uses Binance Futures Demo (demo-fapi.binance.com)',
        liveHost: 'fapi.binance.com',
        demoHost: 'demo-fapi.binance.com',
    },
    okx: {
        id: 'okx',
        name: 'OKX (USDT Perpetual Swaps)',
        shortName: 'OKX',
        requiresPassphrase: true,
        minApiBalanceNote: 'OKX requires $100 equity for live trading API keys ($0 for Demo)',
        demoNote: 'Create keys inside OKX Demo Trading (uses x-simulated-trading: 1)',
        liveHost: 'www.okx.com',
        demoHost: 'www.okx.com (Demo)',
    },
});

export const EXCHANGE_VENUE_LIST: readonly ExchangeVenue[] = Object.freeze(['bitget', 'binance', 'okx']);
