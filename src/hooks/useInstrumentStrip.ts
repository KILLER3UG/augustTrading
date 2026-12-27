/**
 * useInstrumentStrip — the polled numbers behind the trade surface's ticker
 * row: one fetch per coin, a 15 s refresh while the socket is down, and open
 * interest on its own slow poll (it has no public stream).
 */
import { useEffect } from 'react';
import { fetchMarkIndex, fetchFuturesTicker24h, fetchDerivativesData } from '../services/analysis/MarketDataService';
import { PRICE_POLL_INTERVAL_MS } from '../services/trade/levelWatchService';
import { useSymbolState } from './useSymbolState';

export interface StripData {
    markPrice: number;
    indexPrice: number;
    lastFundingRate: number;
    nextFundingTime: number;
    changePercent24h: number;
    volume24h: number;
    oiValue: number;
    /** The 24h extremes — same perp ticker the change and volume came from. */
    high24h: number;
    low24h: number;
    /** When these prices arrived. Open interest refreshing alone does not move it. */
    pricedAt: number;
}

/** May this price be acted on? The live feed answers for its own; the fallback's
 *  is from the moment it was fetched, however long the feed has been silent. */
export const tradePriceIsFresh = (
    feed: { markIndex: unknown; markIsFresh: () => boolean },
    strip: Pick<StripData, 'pricedAt'> | null,
): boolean => (feed.markIndex ? feed.markIsFresh() : strip !== null && Date.now() - strip.pricedAt < PRICE_POLL_INTERVAL_MS);

const POLL_MS = 15_000;

/** Futures-native on purpose: mark, oracle, funding and OI are all perp-side,
 *  so the 24h change and volume must not come from the spot ticker. */
const loadStrip = async (symbol: string): Promise<StripData> => {
    const [mi, market, deriv] = await Promise.all([
        fetchMarkIndex(symbol),
        fetchFuturesTicker24h(symbol),
        fetchDerivativesData(symbol),
    ]);
    return {
        markPrice: mi.markPrice,
        indexPrice: mi.indexPrice,
        lastFundingRate: mi.lastFundingRate,
        nextFundingTime: mi.nextFundingTime,
        changePercent24h: market.priceChangePercent24h ?? 0,
        volume24h: market.volume24h ?? 0,
        oiValue: deriv.openInterestValue ?? 0,
        high24h: market.price24hHigh ?? 0,
        low24h: market.price24hLow ?? 0,
        pricedAt: Date.now(),
    };
};

export const useInstrumentStrip = (symbol: string, live: boolean): StripData | null => {
    const [strip, setStrip] = useSymbolState<StripData>(symbol);

    // One fetch for the NEW coin even while the socket is live: it re-subscribes
    // within ~1 s, and until then these are the only numbers for this coin.
    useEffect(() => {
        let cancelled = false;
        void loadStrip(symbol)
            .then(next => { if (!cancelled) setStrip(next); })
            .catch(() => { /* the socket or the poll will fill it */ });
        return () => { cancelled = true; };
    }, [symbol]);

    // Fallback refresh, only while the socket is down.
    useEffect(() => {
        if (live) return;
        let cancelled = false;
        const load = (): void => {
            void loadStrip(symbol)
                .then(next => { if (!cancelled) setStrip(next); })
                .catch(() => { /* keep the last strip on a failed poll */ });
        };
        load();
        const poll = window.setInterval(load, POLL_MS);
        return () => { cancelled = true; window.clearInterval(poll); };
    }, [symbol, live]);

    useEffect(() => {
        let cancelled = false;
        const load = (): void => {
            void fetchDerivativesData(symbol)
                .then(d => { if (!cancelled) setStrip(prev => (prev ? { ...prev, oiValue: d.openInterestValue ?? prev.oiValue } : prev)); })
                .catch(() => { /* keep last */ });
        };
        load();
        const poll = window.setInterval(load, POLL_MS);
        return () => { cancelled = true; window.clearInterval(poll); };
    }, [symbol, live]);

    return strip;
};
