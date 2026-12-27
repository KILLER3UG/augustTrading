/**
 * The order book: asks above the spread, bids below. Total is the size stacked from the spread out to that price, and the
 * bar behind a row shows it.
 *
 * Walls are bold and not coloured, because red and green already mean the side.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { fetchOrderBookDepth, type OrderBookData } from '../../services/analysis/MarketDataService';
import { fmtPercent, fmtPrice } from '../../utils/formatters';
import { DONE, toneClass } from '../../utils/runStatus';
import type { LiveDepth } from '../../services/trade/futuresStreams';

interface OrderBookPanelProps {
    symbol: string;
    /** The book comes from the live stream. Without it, the panel asks every 5 seconds. */
    live?: boolean;
    liveDepth?: LiveDepth | null;
    /** Only the rows, without a frame. */
    bare?: boolean;
}

const fmtQty = (n: number): string => n >= 1000 ? `${(n / 1000).toFixed(1)}K` : n.toFixed(n >= 10 ? 1 : 3);

/** Rows per side. They fill the panel without scrolling. */
const LADDER_DEPTH = 12;

/** One grid for the header, the rows and the spread, so the columns line up. */
const GRID = 'grid grid-cols-[minmax(0,1fr)_4.5rem_4.5rem] gap-x-1 px-2';

interface LadderLevel {
    price: number;
    qty: number;
    /** The size from the spread out to this price. */
    total: number;
}

/** `levels` starts next to the spread. */
const withCumulative = (levels: { price: number; qty: number }[]): LadderLevel[] => {
    const out: LadderLevel[] = [];
    let run = 0;
    for (const l of levels) {
        run += l.qty;
        out.push({ price: l.price, qty: l.qty, total: run });
    }
    return out;
};

/** Prices with at least three times the average size shown. */
const wallPrices = (levels: { price: number; qty: number }[]): Set<number> => {
    if (levels.length === 0) return new Set();
    const avg = levels.reduce((s, l) => s + l.qty, 0) / levels.length;
    return new Set(levels.filter(l => l.qty >= avg * 3).map(l => l.price));
};

const Row: React.FC<{ side: 'bid' | 'ask'; level: LadderLevel; maxTotal: number; wall: boolean }> = ({ side, level, maxTotal, wall }) => (
    <div
        data-testid="orderbook-row"
        className={`relative ${GRID} items-center py-[1.5px] font-figure text-ui-xs tabular-nums`}
    >
        <span
            aria-hidden
            className={`absolute inset-y-0 left-0 rounded-control ${side === 'bid' ? toneClass('positive', 'surface') : toneClass('negative', 'surface')}`}
            style={{ width: `${maxTotal > 0 ? Math.min(100, (level.total / maxTotal) * 100) : 0}%` }}
        />
        <span className={`relative truncate ${side === 'bid' ? toneClass('positive') : toneClass('negative')} ${wall ? 'font-bold' : ''}`} title={fmtPrice(level.price)}>{fmtPrice(level.price)}</span>
        <span className={`relative text-right text-zinc-400 ${wall ? 'font-bold text-zinc-200' : ''}`}>{fmtQty(level.qty)}</span>
        <span className="relative text-right text-zinc-500">{fmtQty(level.total)}</span>
    </div>
);

/** Holds the place of a row while the book loads. */
const SkeletonRow: React.FC<{ side: 'bid' | 'ask' }> = ({ side }) => (
    <div className={`${GRID} items-center py-[1.5px]`}>
        <span className={`h-3 w-2/3 animate-pulse rounded-control ${side === 'bid' ? toneClass('positive', 'surface') : toneClass('negative', 'surface')}`} />
        <span className="ml-auto h-3 w-10 animate-pulse rounded-control bg-zinc-800/80" />
        <span className="ml-auto h-3 w-8 animate-pulse rounded-control bg-zinc-800/80" />
    </div>
);

const OrderBookPanel: React.FC<OrderBookPanelProps> = ({ symbol, live = false, liveDepth, bare = false }) => {
    const [book, setBook] = useState<OrderBookData | null>(null);
    const [bookFailed, setBookFailed] = useState(false);

    useEffect(() => {
        if (live) return;
        let cancelled = false;
        let timer = 0;
        setBookFailed(false);
        const load = async (): Promise<void> => {
            try {
                const next = await fetchOrderBookDepth(symbol);
                if (!cancelled) {
                    setBook(next);
                    setBookFailed(false);
                }
            } catch {
                // The last book stays on screen, with a note that the updates fail.
                if (!cancelled) setBookFailed(true);
            }
            if (!cancelled) timer = window.setTimeout(() => void load(), 5000);
        };
        void load();
        return () => { cancelled = true; window.clearTimeout(timer); };
    }, [symbol, live]);

    const usingLive = live && !!liveDepth;
    const bookLoading = !usingLive && !book && !bookFailed;
    const asks = usingLive ? liveDepth!.asks : book?.asks ?? [];
    const bids = usingLive ? liveDepth!.bids : book?.bids ?? [];
    // Asks arrive with the best one first, so take the near ones before turning the list around.
    const asksCum = withCumulative(asks.slice(0, LADDER_DEPTH));
    const bidsCum = withCumulative(bids.slice(0, LADDER_DEPTH));
    const asksView = asksCum.slice().reverse();
    const bidsView = bidsCum;
    // One scale for both sides, so the trader can compare them.
    const maxTotal = Math.max(
        1e-9,
        asksCum[asksCum.length - 1]?.total ?? 0,
        bidsCum[bidsCum.length - 1]?.total ?? 0,
    );
    const sellWalls = useMemo(() => wallPrices(asksView), [asksView]);
    const buyWalls = useMemo(() => wallPrices(bidsView), [bidsView]);
    const bestBid = bidsView[0]?.price ?? book?.bestBid ?? 0;
    const bestAsk = asksView[asksView.length - 1]?.price ?? book?.bestAsk ?? 0;
    const spreadValue = bestAsk && bestBid ? bestAsk - bestBid : 0;
    const spreadPercent = bestAsk && bestBid ? (spreadValue / bestAsk) * 100 : 0;
    // A spread below 0.001% needs more decimals, or it shows as "0.000%", which looks like no spread.
    const spreadPctText = fmtPercent(
        spreadPercent,
        spreadPercent > 0 && spreadPercent < 0.001 ? 4 : 3,
    );
    const askDepth = asksCum[asksCum.length - 1]?.total ?? 0;
    const bidDepth = bidsCum[bidsCum.length - 1]?.total ?? 0;
    const dominant: 'buyers' | 'sellers' | 'balanced' = usingLive
        ? (bidDepth > askDepth * 1.15 ? 'buyers' : askDepth > bidDepth * 1.15 ? 'sellers' : 'balanced')
        : book?.dominantSide ?? 'balanced';

    return (
        <div className={`flex h-full min-h-0 flex-col ${bare ? '' : 'border-l border-hairline'}`}>
            {!bare && (
            <div className="flex shrink-0 items-center justify-between border-b border-hairline px-3 py-2.5">
                <h2 className="ui-kicker">Order Book</h2>
                <span className={`text-ui-xs ${usingLive ? DONE.text : asksView.length || bidsView.length ? 'text-zinc-600' : bookFailed ? toneClass('negative') : 'text-zinc-600 animate-pulse'}`} title={usingLive ? 'depth20@100ms websocket' : 'REST poll every 5s'}>
                    {usingLive ? 'live' : asksView.length || bidsView.length ? `${dominant}` : bookFailed ? 'offline' : book ? 'empty' : 'loading'}
                </span>
            </div>
            )}
            <div
                data-testid="orderbook-header"
                className={`${GRID} shrink-0 items-center py-1 font-figure text-ui-2xs first-letter:uppercase text-zinc-500`}
            >
                <span>Price</span>
                <span className="text-right">Size</span>
                <span className="text-right">Total</span>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
                {bookLoading ? (
                    <div data-testid="orderbook-empty">
                        <p className="sr-only">Loading book…</p>
                        {Array.from({ length: LADDER_DEPTH }, (_, i) => <SkeletonRow key={`sa${i}`} side="ask" />)}
                    </div>
                ) : asksView.length === 0 && bidsView.length === 0 ? (
                    <p
                        data-testid={bookFailed ? 'orderbook-error' : 'orderbook-empty-book'}
                        className="px-2 py-3 text-ui-dense leading-5 text-zinc-500"
                    >
                        {bookFailed
                            ? 'Book unavailable — the exchange is not answering. Retrying every 5s.'
                            : 'No depth data in the book.'}
                    </p>
                ) : asksView.map(a => (
                    <Row key={`a${a.price}`} side="ask" level={a} maxTotal={maxTotal} wall={sellWalls.has(a.price)} />
                ))}
                <div
                    data-testid="orderbook-spread"
                    className={`${GRID} my-1 items-center border-y border-hairline py-1 font-figure text-ui-xs tabular-nums text-zinc-400`}
                >
                    <span className={spreadPercent > 0.05 ? 'text-zinc-400' : 'text-zinc-500'}>spread</span>
                    <span className="text-right text-zinc-300">{bestAsk && bestBid ? fmtPrice(spreadValue) : '—'}</span>
                    <span className={`text-right ${spreadPercent > 0.05 ? 'text-zinc-400' : ''}`}>{spreadPctText}</span>
                </div>
                {bookLoading ? (
                    <div aria-hidden>
                        {Array.from({ length: LADDER_DEPTH }, (_, i) => <SkeletonRow key={`sb${i}`} side="bid" />)}
                    </div>
                ) : bidsView.map(b => (
                    <Row key={`b${b.price}`} side="bid" level={b} maxTotal={maxTotal} wall={buyWalls.has(b.price)} />
                ))}
            </div>
        </div>
    );
};

export default React.memo(OrderBookPanel);
