/**
 * futuresStreams — pure parsers for the Binance FUTURES websocket payloads
 * the trade surface consumes (wss://fstream.binance.com). Kept pure +
 * exported so the wire contract is unit-tested against recorded payloads
 * without opening a socket. All numeric fields arrive as strings.
 */

import { BINANCE_FUTURES_WS } from '../../config/exchangeEndpoints';
import { mapBinanceInterval } from '../analysis/KlineService';

// Prices, candles and tickers are served under /market and the order book under
// /public. The address without either still connects, and then sends only the
// book. Futures candles start at 1m: a `kline_1s` stream never sends.
export const marketStreamUrl = (symbol: string): string => {
    const s = symbol.toLowerCase();
    return `${BINANCE_FUTURES_WS}/market/stream?streams=${s}@markPrice@1s/${s}@ticker/${s}@kline_1m`;
};
export const depthStreamUrl = (symbol: string): string =>
    `${BINANCE_FUTURES_WS}/public/ws/${symbol.toLowerCase()}@depth20@100ms`;
export const klineStreamUrl = (symbol: string, interval: string): string =>
    `${BINANCE_FUTURES_WS}/market/ws/${symbol.toLowerCase()}@kline_${mapBinanceInterval(interval)}`;

export interface LiveMarkIndex {
    markPrice: number;
    indexPrice: number;
    fundingRate: number;
    nextFundingTime: number;
}

export interface LiveTicker {
    lastPrice: number;
    changePercent24h: number;
    quoteVolume24h: number;
}

export interface LiveLevel { price: number; qty: number }
export interface LiveDepth { bids: LiveLevel[]; asks: LiveLevel[] }

export interface LiveKline {
    openTime: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    closed: boolean;
}

const num = (v: unknown): number => {
    const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN;
    return Number.isFinite(n) ? n : NaN;
};

/** One decoded frame from the futures combined stream. Every field is read
 *  through `num()`, so each stays unknown until it is. */
type StreamFrame = {
    e?: unknown; p?: unknown; i?: unknown; P?: unknown; r?: unknown; T?: unknown; c?: unknown; q?: unknown;
    b?: unknown; a?: unknown;
    k?: { t?: unknown; o?: unknown; h?: unknown; l?: unknown; c?: unknown; v?: unknown; x?: unknown };
} | null | undefined;

/** markPrice@1s: { e:'markPriceUpdate', p: mark, i: index, r: funding, T: next }; `P` is the
 *  estimated settle price */
export const parseMarkPrice = (frame: unknown): LiveMarkIndex | null => {
    const msg = frame as StreamFrame;
    if (!msg || msg.e !== 'markPriceUpdate') return null;
    const markPrice = num(msg.p);
    if (!Number.isFinite(markPrice)) return null;
    return { markPrice, indexPrice: num(msg.i), fundingRate: num(msg.r), nextFundingTime: num(msg.T) };
};

/** 24hrTicker: { e:'24hrTicker', c: last, P: pct, q: quoteVolume } */
export const parseTicker = (frame: unknown): LiveTicker | null => {
    const msg = frame as StreamFrame;
    if (!msg || msg.e !== '24hrTicker') return null;
    const lastPrice = num(msg.c);
    if (!Number.isFinite(lastPrice)) return null;
    return { lastPrice, changePercent24h: num(msg.P), quoteVolume24h: num(msg.q) };
};

const toLevels = (rows: unknown): LiveLevel[] => Array.isArray(rows)
    ? rows.map(r => ({ price: num(Array.isArray(r) ? r[0] : NaN), qty: num(Array.isArray(r) ? r[1] : NaN) }))
        .filter(l => Number.isFinite(l.price) && Number.isFinite(l.qty))
    : [];

/** depth20@100ms (diff-style update): { e:'depthUpdate', b: bids, a: asks } —
 *  a zero qty means "remove that level" and is filtered out. */
export const parseDepth = (frame: unknown): LiveDepth | null => {
    const msg = frame as StreamFrame;
    if (!msg || msg.e !== 'depthUpdate') return null;
    const bids = toLevels(msg.b).filter(l => l.qty > 0);
    const asks = toLevels(msg.a).filter(l => l.qty > 0);
    if (bids.length === 0 && asks.length === 0) return null;
    return { bids, asks };
};

/** kline_<interval>: { e:'kline', k: { t,o,h,l,c,v,x } } */
export const parseKline = (frame: unknown): LiveKline | null => {
    const msg = frame as StreamFrame;
    const k = msg?.k;
    if (!msg || msg.e !== 'kline' || !k) return null;
    const open = num(k.o), close = num(k.c);
    if (!Number.isFinite(open) || !Number.isFinite(close)) return null;
    return {
        openTime: num(k.t),
        open,
        high: num(k.h),
        low: num(k.l),
        close,
        volume: num(k.v),
        closed: !!k.x,
    };
};

/** Combined-stream envelope: { stream, data } → the inner payload; a bare one as it is. */
export const unwrapCombined = (raw: string): unknown => {
    try {
        const parsed = JSON.parse(raw);
        return parsed && parsed.data !== undefined ? parsed.data : parsed;
    } catch { return null; }
};

// ── shared live-frame cache (paper tick monitor) ────────────────────────────
//
// The Trade surface already owns a combined futures socket. Its parsed frames
// are published here so the paper broker can settle SL/TP/liquidation from the
// SAME intra-window high/low instead of a 30 s REST poll that synthesizes
// high=low=last (and therefore misses every wick that would have filled an
// order). This is pure module state: no socket, no timer, no network.

/** How old a cached frame may be before the paper monitor treats it as stale. */
export const PAPER_FRAME_FRESH_MS = 3000;

const keyOf = (symbol: string): string => symbol.trim().toLowerCase();

export interface PaperLiveFrame {
    symbol: string;
    mark: number | null;
    fundingRate: number | null;
    /** Highest and lowest trade since the last consumed tick — the wicks REST cannot see. */
    high: number | null;
    low: number | null;
    last: number | null;
    /** Epoch ms of the LAST published frame of any kind. */
    at: number;
}

interface PaperFrameEntry {
    frame: PaperLiveFrame;
    /** The candle last published, to tell a new extreme from an old one. */
    candle: LiveKline | null;
    /** Highs and lows from before this moment do not count. */
    since: number;
}

const paperFrameCache = new Map<string, PaperFrameEntry>();
/** Refcount: how many mounted Trade/Desk feeds own a live symbol socket. */
const liveFeedOwners = new Map<string, number>();
const liveTickListeners = new Set<(symbol: string) => void>();

const notifyLiveTick = (symbol: string): void => {
    const upper = symbol.trim().toUpperCase();
    for (const listener of liveTickListeners) {
        try { listener(upper); } catch { /* listener errors stay isolated */ }
    }
};

export const subscribePaperLiveTicks = (listener: (symbol: string) => void): (() => void) => {
    liveTickListeners.add(listener);
    return () => { liveTickListeners.delete(listener); };
};

/** After a silence this long the old prices are dropped: a frame carries one
 *  price, and the others beside it would be from before the silence. The candle
 *  stays, so a stop its range reached meanwhile still counts. */
const FEED_GAP_MS = 10_000;

const entryFor = (symbol: string, at: number): PaperFrameEntry => {
    const key = keyOf(symbol);
    let entry = paperFrameCache.get(key);
    if (!entry) {
        entry = {
            frame: { symbol: key, mark: null, fundingRate: null, high: null, low: null, last: null, at: 0 },
            candle: null,
            since: at,
        };
        paperFrameCache.set(key, entry);
    } else if (at - entry.frame.at > FEED_GAP_MS) {
        entry.frame.mark = entry.frame.last = entry.frame.fundingRate = null;
    }
    return entry;
};

/** markPrice@1s frame. */
export const publishPaperMark = (
    symbol: string,
    markPrice: number,
    fundingRate: number | null,
    at: number = Date.now(),
): void => {
    if (!Number.isFinite(markPrice) || markPrice <= 0) return;
    const entry = entryFor(symbol, at);
    entry.frame.mark = markPrice;
    if (entry.frame.last === null) entry.frame.last = markPrice;
    if (fundingRate !== null && Number.isFinite(fundingRate)) {
        entry.frame.fundingRate = fundingRate;
    }
    entry.frame.at = at;
    notifyLiveTick(symbol);
};

/** kline_1m frame: accumulate the high/low envelope so wicks between ticks are
 *  never lost. A candle carries its whole minute, so only what it gained since
 *  its last frame counts. A candle that was already running when this feed or an
 *  order began counts as its close alone at first. */
export const publishPaperKline = (
    symbol: string,
    kline: LiveKline,
    at: number = Date.now(),
): void => {
    if (!kline || !Number.isFinite(kline.high) || !Number.isFinite(kline.low)) return;
    const entry = entryFor(symbol, at);
    const seen = entry.candle;
    const isNext = seen !== null && kline.openTime > seen.openTime && kline.openTime >= entry.since;
    const isSame = seen !== null && kline.openTime === seen.openTime;
    const high = isNext || (isSame && kline.high > seen.high) ? kline.high : kline.close;
    const low = isNext || (isSame && kline.low < seen.low) ? kline.low : kline.close;
    entry.candle = kline;
    entry.frame.high = Math.max(entry.frame.high ?? high, high);
    entry.frame.low = Math.min(entry.frame.low ?? low, low);
    entry.frame.last = kline.close;
    entry.frame.at = at;
    notifyLiveTick(symbol);
};

/** 24hrTicker frame: last traded price. */
export const publishPaperTicker = (
    symbol: string,
    lastPrice: number,
    at: number = Date.now(),
): void => {
    if (!Number.isFinite(lastPrice) || lastPrice <= 0) return;
    const entry = entryFor(symbol, at);
    entry.frame.last = lastPrice;
    entry.frame.at = at;
    notifyLiveTick(symbol);
};

/** Parse one /market frame, share it with the paper broker, and hand it back. */
export const publishMarketFrame = (
    symbol: string,
    msg: unknown,
    at: number = Date.now(),
): { mark: LiveMarkIndex | null; ticker: LiveTicker | null } => {
    const mark = parseMarkPrice(msg);
    if (mark) publishPaperMark(symbol, mark.markPrice, mark.fundingRate, at);
    const ticker = parseTicker(msg);
    if (ticker) publishPaperTicker(symbol, ticker.lastPrice, at);
    const kline = parseKline(msg);
    if (kline) publishPaperKline(symbol, kline, at);
    return { mark, ticker };
};

/** A copy of the newest frame, or null once it is older than `maxAgeMs`. */
export const getPaperLiveFrame = (
    symbol: string,
    maxAgeMs: number = PAPER_FRAME_FRESH_MS,
    nowMs: number = Date.now(),
): PaperLiveFrame | null => {
    const frame = paperFrameCache.get(keyOf(symbol))?.frame;
    if (!frame || frame.at <= 0) return null;
    const age = nowMs - frame.at;
    if (!Number.isFinite(age) || age < -1000 || age > maxAgeMs) return null;
    return { ...frame };
};

/** Consume the accumulated high/low wick envelope for one tick evaluation,
 *  leaving the latest mark/last/funding intact while resetting pending wicks. */
export const consumePaperLiveFrame = (
    symbol: string,
    maxAgeMs: number = PAPER_FRAME_FRESH_MS,
    nowMs: number = Date.now(),
): PaperLiveFrame | null => {
    const entry = paperFrameCache.get(keyOf(symbol));
    const frame = entry?.frame;
    if (!entry || !frame || frame.at <= 0) return null;
    const age = nowMs - frame.at;
    if (!Number.isFinite(age) || age < -1000 || age > maxAgeMs) return null;
    const snapshot: PaperLiveFrame = { ...frame };
    frame.high = null;
    frame.low = null;
    return snapshot;
};

/** Consume the frame and start its highs and lows over, for an order about to be
 *  placed: a feed runs with nothing at risk too, and an order must not be filled
 *  or stopped by a move from before it existed. */
export const cutPaperLiveFrame = (symbol: string, nowMs: number = Date.now()): PaperLiveFrame | null => {
    const frame = consumePaperLiveFrame(symbol, PAPER_FRAME_FRESH_MS, nowMs);
    const entry = paperFrameCache.get(keyOf(symbol));
    if (!frame) paperFrameCache.delete(keyOf(symbol));
    else if (entry) { entry.candle = null; entry.since = nowMs; }
    return frame;
};

/** A mounted Trade/Desk feed registers once per symbol (refcounted). */
export const registerLivePaperFeed = (symbol: string): (() => void) => {
    const key = keyOf(symbol);
    liveFeedOwners.set(key, (liveFeedOwners.get(key) ?? 0) + 1);
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const n = (liveFeedOwners.get(key) ?? 1) - 1;
        if (n <= 0) liveFeedOwners.delete(key); else liveFeedOwners.set(key, n);
    };
};

export const hasLivePaperFeed = (symbol: string): boolean =>
    (liveFeedOwners.get(keyOf(symbol)) ?? 0) > 0;

/** The broker opens its OWN combined socket ONLY when real exposure exists
 *  AND no Trade-surface feed already owns that symbol. Never a permanently
 *  open socket with nothing at risk. */
export const shouldOpenPaperWs = (symbol: string, hasExposure: boolean): boolean =>
    hasExposure && !hasLivePaperFeed(symbol);

/** Test hook — clears frame state and feed registrations between cases. */
export const resetPaperFrameCache = (): void => {
    paperFrameCache.clear();
    liveFeedOwners.clear();
};
