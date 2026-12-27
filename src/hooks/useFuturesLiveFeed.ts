/**
 * Live data for one coin: the mark price, the 24h figures, the order book and the candles, each over a websocket. When
 * a socket is silent or closed, normal requests take over every 5 seconds.
 * A socket can connect and then never send anything, so only a message counts as "live".
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    parseDepth, parseKline, unwrapCombined, publishMarketFrame, registerLivePaperFeed,
    marketStreamUrl, depthStreamUrl, klineStreamUrl,
    type LiveMarkIndex, type LiveTicker, type LiveKline,
} from '../services/trade/futuresStreams';
import { fetchMarkIndex, fetchFuturesTicker24h } from '../services/analysis/MarketDataService';
import { PRICE_POLL_INTERVAL_MS } from '../services/trade/levelWatchService';
import { createLiveDepthFeed, type LiveDepthFeed } from '../services/trade/liveDepthFeed';
import { useSymbolState } from './useSymbolState';

type FeedStatus = 'connecting' | 'live' | 'polling';

/** Where the prices come from now. Only for finding faults. */
type PollSource = 'ws' | 'rest' | 'live';

/** Opening the socket and hearing the first frame. The handshake alone can take
 *  5 s, and a quiet coin's candle sends nothing between trades. */
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 10000;

/**
 * The mark price comes every second. After this much silence the connection is dead even when it looks open, and it is
 * closed.
 */
const STALL_MS = 8000;
const STALL_CHECK_MS = 5000;

/** How recently a depth20 frame must have arrived for the ladder to count as
 *  pushed rather than polled. Checked on the STALL_CHECK_MS cadence, so a dead
 *  stream is caught within ~one tick. */
const DEPTH_LIVE_FRESH_MS = 4000;

/** REST polling cadence once the arming threshold has been crossed. 5 s
 *  matches the STALL_CHECK_MS so the strip never goes more than one poll
 *  window without a fresh mark number. */
const POLL_INTERVAL_MS = 5000;

/** How long to wait for the first message before normal requests start. */
const POLL_ARM_MS = 2000;

export interface FuturesLiveFeed {
    markIndex: LiveMarkIndex | null;
    ticker: LiveTicker | null;
    /** The order book, as a store its own components subscribe to: ten pushes a
     *  second must not re-render whoever holds this feed. */
    depthFeed: LiveDepthFeed;
    kline: LiveKline | null;
    status: FeedStatus;
    /**
     * Since when the order book is silent. Null when it is fresh or was never seen. Normal requests don't bring an
     * order book.
     */
    depthStaleSince: number | null;
    /** For finding faults. */
    pollSource: PollSource;
    /** Did `markIndex` arrive recently enough to act on? The alert services poll
     *  a price themselves once theirs is this old, so an older one handed to
     *  them would undo a newer print. Asked at use time, not at render. */
    markIsFresh: () => boolean;
}

export const useFuturesLiveFeed = (symbol: string, interval: string): FuturesLiveFeed => {
    // Kept across a timeframe change on purpose: it is the same market, and the
    // caller's fallback is a price from whenever the coin was opened.
    const [markIndex, setMarkIndex] = useSymbolState<LiveMarkIndex>(symbol);
    const [ticker, setTicker] = useSymbolState<LiveTicker>(symbol);
    // Keyed by the coin: a new one gets a new, empty book in the same render.
    const depthFeed = useMemo(createLiveDepthFeed, [symbol]);
    const [kline, setKline] = useState<LiveKline | null>(null);
    const [status, setStatus] = useState<FeedStatus>('connecting');
    const [depthStaleSince, setDepthStaleSince] = useState<number | null>(null);
    const [pollSource, setPollSource] = useState<PollSource>('live');
    const markSeenAt = useRef(0);
    const markIsFresh = useCallback(() => Date.now() - markSeenAt.current < PRICE_POLL_INTERVAL_MS, []);

    useEffect(() => {
        const s = symbol.toLowerCase();
        // One mounted Trade/Desk feed owns this symbol's socket. The paper
        // broker publishes into the SAME frame cache and therefore never opens
        // a duplicate combined socket while this feed is live.
        const releaseFeedOwner = registerLivePaperFeed(s);
        setKline(null);
        setStatus('connecting');
        setDepthStaleSince(null);
        setPollSource('live');
        depthFeed.setLive(false);

        let closed = false;
        const sockets = new Set<WebSocket>();

        // Shared by the sockets and the requests below. `lastMarkOrTickerAt` changes only with a price, not with the
        // order book. `pollInFlight` allows one request at a time.
        const lastMarkOrTickerAt = { current: 0 };
        const pollHandle = { current: 0 };
        const pollInFlight = { current: false };
        const depthSeenAt = { current: 0 };
        const latestStatus = { current: 'connecting' as FeedStatus };

        // Mirror React state into a mutable cell so the long-lived arming
        // watcher (a setInterval that outlives any single re-render) can see
        // the most recent status without stale-closure blindness.
        const setFeedStatus = (next: FeedStatus): void => {
            latestStatus.current = next;
            setStatus(next);
        };

        // Each socket watches and reopens itself, so a busy one can't hide that another is dead. Only the market socket
        // sets `status`. A quiet coin's candle socket may be silent.
        const open = (url: string, kind: 'market' | 'depth' | 'candle', onData: (payload: unknown) => void): void => {
            let attempt = 0;
            let retryTimer = 0;
            let gotMessage = false;
            let lastMessageAt = 0;
            let stallTimer = 0;
            let ws: WebSocket;

            const scheduleRetry = (): void => {
                if (closed) return;
                if (kind === 'market') setFeedStatus('polling');
                gotMessage = false;
                window.clearInterval(stallTimer);
                const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
                attempt += 1;
                window.clearTimeout(retryTimer);
                retryTimer = window.setTimeout(() => { if (!closed) connect(); }, backoff);
            };

            const connect = (): void => {
                if (closed) return;
                try { ws = new WebSocket(url); } catch { scheduleRetry(); return; }
                sockets.add(ws);
                const connectTimer = window.setTimeout(() => {
                    // This socket opened but stayed silent (or never opened):
                    // treat it as dead so it reconnects and REST takes over.
                    if (ws.readyState !== WebSocket.OPEN || !gotMessage) { try { ws.close(); } catch { /* already gone */ } }
                }, CONNECT_TIMEOUT_MS);
                ws.onopen = () => { attempt = 0; };
                ws.onmessage = ev => {
                    const payload = unwrapCombined(String(ev.data));
                    if (payload) {
                        gotMessage = true;
                        lastMessageAt = Date.now();
                        // The silence check takes over after the first message.
                        window.clearTimeout(connectTimer);
                        if (kind !== 'candle' && stallTimer === 0) {
                            // After sleep or a change of network a dead connection is never reported as closed. Closing
                            // it starts the normal requests.
                            stallTimer = window.setInterval(() => {
                                if (closed) { window.clearInterval(stallTimer); stallTimer = 0; return; }
                                if (gotMessage && Date.now() - lastMessageAt > STALL_MS
                                    && ws.readyState === WebSocket.OPEN) {
                                    try { ws.close(); } catch { /* onclose drives the retry */ }
                                }
                            }, STALL_CHECK_MS);
                        }
                        // `onData` notes the time, because an order book message must not count as a price.
                        onData(payload);
                    }
                };
                ws.onclose = () => { window.clearTimeout(connectTimer); window.clearInterval(stallTimer); stallTimer = 0; sockets.delete(ws); scheduleRetry(); };
                ws.onerror = () => { try { ws.close(); } catch { /* close fires onerror too */ } };
            };
            connect();
        };

        open(marketStreamUrl(symbol), 'market', msg => {
            const { mark, ticker: tk } = publishMarketFrame(symbol, msg);
            if (mark) { markSeenAt.current = Date.now(); setMarkIndex(mark); }
            if (tk) setTicker(tk);
            if (!mark && !tk) return;
            lastMarkOrTickerAt.current = Date.now();
            setFeedStatus('live');
            if (pollHandle.current) {
                window.clearInterval(pollHandle.current);
                pollHandle.current = 0;
            }
            setPollSource('ws');
            setDepthStaleSince(null);
        });
        open(depthStreamUrl(symbol), 'depth', msg => {
            const dp = parseDepth(msg); if (dp) {
                depthFeed.publish(dp);
                // For the note on how old the order book is. It says nothing about the price.
                depthSeenAt.current = Date.now();
                setDepthStaleSince(null);
            }
        });
        open(klineStreamUrl(symbol, interval), 'candle', msg => {
            const kl = parseKline(msg); if (kl) setKline(kl);
        });

        // Fetches the mark price and the 24h figures every 5 seconds while the socket is silent. The order book keeps
        // its last state.
        const runPollOnce = async (): Promise<void> => {
            if (closed || pollInFlight.current) return;
            pollInFlight.current = true;
            try {
                // One may fail without the other.
                const [mi, tk] = await Promise.all([
                    fetchMarkIndex(symbol).catch(() => null),
                    fetchFuturesTicker24h(symbol).catch(() => null),
                ]);
                if (closed) return;
                // The socket spoke while this was in flight: its price is newer.
                if (Date.now() - lastMarkOrTickerAt.current <= POLL_ARM_MS) return;
                if (mi && (mi.available || mi.markPrice > 0 || mi.indexPrice > 0)) {
                    markSeenAt.current = Date.now();
                    setMarkIndex({
                        markPrice: mi.markPrice,
                        indexPrice: mi.indexPrice,
                        fundingRate: mi.lastFundingRate,
                        nextFundingTime: mi.nextFundingTime,
                    });
                }
                if (tk && Number.isFinite(tk.currentPrice) && tk.currentPrice > 0) {
                    setTicker({
                        lastPrice: tk.currentPrice,
                        changePercent24h: tk.priceChangePercent24h,
                        quoteVolume24h: tk.volume24h,
                    });
                }
                setPollSource('rest');
                // Marks the order book as old when none has come yet. The next message clears it.
                if (depthSeenAt.current === 0) {
                    setDepthStaleSince(Date.now());
                } else {
                    setDepthStaleSince(depthSeenAt.current);
                }
            } finally {
                pollInFlight.current = false;
            }
        };

        // A timeframe change keeps the mark but restarts these timers: with a
        // dead socket the kept one would stand until the watcher below arms.
        if (markIndex && !markIsFresh()) void runPollOnce();

        // Arming watcher: every STALL_CHECK_MS, decide whether to start the
        // poll interval. Independent of the per-socket stall watchdogs (those
        // close dead sockets; this one mounts the REST fallback).
        const armTimer = window.setInterval(() => {
            if (closed) return;
            // Depth liveness is answered here rather than by `status`: this
            // watcher runs whether or not the mark/ticker path ever goes live.
            depthFeed.setLive(depthSeenAt.current > 0
                && Date.now() - depthSeenAt.current < DEPTH_LIVE_FRESH_MS);
            if (pollHandle.current) return;
            // The socket works.
            if (lastMarkOrTickerAt.current > 0
                && Date.now() - lastMarkOrTickerAt.current <= POLL_ARM_MS) return;
            // Start when no price ever came, or when the socket has gone silent. `latestStatus` is read, because this
            // timer outlives a render.
            const elapsedSinceMarkOrTicker = lastMarkOrTickerAt.current > 0
                ? Date.now() - lastMarkOrTickerAt.current
                : Date.now(); // never produced: pretend mount = 0
            const wantArm = (lastMarkOrTickerAt.current === 0 && elapsedSinceMarkOrTicker >= POLL_ARM_MS)
                || (lastMarkOrTickerAt.current > 0 && elapsedSinceMarkOrTicker > POLL_ARM_MS
                    && latestStatus.current === 'polling');
            if (!wantArm) return;
            // First poll fires immediately so a freshly-mounted user with a
            // dead WS sees a live number within ~50 ms rather than waiting
            // the full POLL_INTERVAL_MS for the first tick.
            void runPollOnce();
            pollHandle.current = window.setInterval(() => { void runPollOnce(); }, POLL_INTERVAL_MS);
        }, STALL_CHECK_MS);

        return () => {
            closed = true;
            releaseFeedOwner();
            window.clearInterval(armTimer);
            if (pollHandle.current) {
                window.clearInterval(pollHandle.current);
                pollHandle.current = 0;
            }
            sockets.forEach(ws => { try { ws.close(); } catch { /* already closed */ } });
            sockets.clear();
        };
    }, [symbol, interval]);

    return { markIndex, ticker, depthFeed, kline, status, depthStaleSince, pollSource, markIsFresh };
};
