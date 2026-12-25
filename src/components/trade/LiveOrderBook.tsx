/**
 * The two places the live order book is drawn: the closed drawer's one-line strip
 * and the ladder. Each subscribes to the depth feed itself, so a book update
 * re-renders this leaf and never the trade screen around it.
 */
import React, { useMemo, useSyncExternalStore } from 'react';
import type { LiveDepthFeed } from '../../services/trade/liveDepthFeed';
import OrderBookPanel from './OrderBookPanel';

const useLiveDepth = (feed: LiveDepthFeed) => useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);

/** The strip's one fact (mock v3): spread and book imbalance over the resting
 *  ladder. Imbalance is size-weighted, the same number the desk's depth tool
 *  reports — a wall of asks and a wall of bids are not equal evidence just
 *  because they have the same number of rows. */
export const OrderBookStrip: React.FC<{ feed: LiveDepthFeed }> = ({ feed }) => {
    const { depth, live } = useLiveDepth(feed);
    const metrics = useMemo(() => {
        const bids = depth?.bids ?? [];
        const asks = depth?.asks ?? [];
        if (!bids.length || !asks.length) return '';
        const spread = Math.max(0, (asks[0]?.price ?? 0) - (bids[0]?.price ?? 0));
        const bidVol = bids.reduce((n, l) => n + (l.qty || 0), 0);
        const askVol = asks.reduce((n, l) => n + (l.qty || 0), 0);
        const total = bidVol + askVol;
        const imbalance = total > 0 ? Math.round(((bidVol - askVol) / total) * 100) : 0;
        return `spread ${spread.toFixed(2)} · imbalance ${imbalance >= 0 ? '+' : ''}${imbalance}%`;
    }, [depth]);
    return (
        <>
            <span className={`beacon ${live ? '' : 'is-quiet'}`.trim()} aria-hidden="true" />
            <span className="shrink-0">Order book · <span className="text-zinc-500">live</span></span>
            <span className="truncate font-figure tabular-nums text-zinc-500" data-testid="orderbook-drawer-spread">
                {metrics || '—'}
            </span>
        </>
    );
};

export const LiveOrderBook: React.FC<{ symbol: string; feed: LiveDepthFeed }> = ({ symbol, feed }) => {
    const { depth, live } = useLiveDepth(feed);
    return <OrderBookPanel bare symbol={symbol} live={live} liveDepth={depth} />;
};
