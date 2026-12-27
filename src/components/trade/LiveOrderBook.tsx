/** The live order book, as one line and as a ladder. Each reads the feed itself, so an update does not redraw the whole page. */
import React, { useMemo, useSyncExternalStore } from 'react';
import type { LiveDepthFeed } from '../../services/trade/liveDepthFeed';
import OrderBookPanel from './OrderBookPanel';

const useLiveDepth = (feed: LiveDepthFeed) => useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);

/** The spread, and which side has more size waiting. */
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
