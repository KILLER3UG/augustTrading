/**
 * liquidationStream — forced closes of every USDT perp, from Binance's public
 * push stream. Binance has no public history of them, so August knows only what
 * it heard itself: every reading says how many minutes that was.
 */
import { BINANCE_FUTURES_WS } from '../../config/exchangeEndpoints';

const HOUR_MS = 60 * 60_000;
/** Below this, silence says nothing about a coin. */
const MIN_WATCHED_MS = 5 * 60_000;
/** The whole market is never this quiet: the socket is dead, open or not. */
const SILENT_MS = 5 * 60_000;
/** A drop shorter than this does not restart the watched time. */
const SHORT_GAP_MS = 10_000;
const RETRY_MS = 5_000;

export interface LiquidationData {
    /** USD, over the watched minutes (one hour at most). */
    recentLongLiquidations: number;
    recentShortLiquidations: number;
    totalRecentLiquidations: number;
    /** Newest first, ten at most. */
    recentEvents: { side: 'LONG' | 'SHORT'; price: number; quantity: number; usdValue: number; timestamp: string }[];
    dominantLiquidations: 'longs' | 'shorts' | 'balanced';
    liquidationPressure: 'high' | 'medium' | 'low';
    sentiment: string;
    /** How long August has been listening, 60 at most. */
    windowMinutes: number;
    available: boolean;
    unavailableReason?: 'collecting' | 'fetch_failed';
}

interface Liquidation { symbol: string; side: 'LONG' | 'SHORT'; price: number; quantity: number; at: number }

let heard: Liquidation[] = [];
let watchedSince: number | null = null;
let lastHeardAt = 0;
/** When the connection broke; 0 while it is up. Failed retries do not move it. */
let brokeAt = 0;

/** `{ e:'forceOrder', o:{ s, S, q, ap, p, T } }`: a forced SELL closes a long. */
export const parseLiquidation = (raw: string): Liquidation | null => {
    try {
        const msg = JSON.parse(raw);
        const o = msg?.e === 'forceOrder' ? msg.o : null;
        const price = Number(o?.ap) || Number(o?.p);
        const quantity = Number(o?.q);
        const at = Number(o?.T);
        if (!o?.s || !(price > 0) || !(quantity > 0) || !(at > 0)) return null;
        return { symbol: String(o.s), side: o.S === 'SELL' ? 'LONG' : 'SHORT', price, quantity, at };
    } catch { return null; }
};

const hear = (raw: string): void => {
    const now = Date.now();
    const event = parseLiquidation(raw);
    if (!event) return;
    lastHeardAt = now;
    heard = [...heard.filter(e => e.at > now - HOUR_MS), event];
};

const span = (minutes: number): string => (minutes < 1 ? 'less than a minute' : `${minutes} min`);

const nothing = (reason: 'collecting' | 'fetch_failed', windowMinutes: number): LiquidationData => ({
    recentLongLiquidations: 0, recentShortLiquidations: 0, totalRecentLiquidations: 0, recentEvents: [],
    dominantLiquidations: 'balanced', liquidationPressure: 'low', windowMinutes,
    sentiment: reason === 'collecting'
        ? `August has listened for ${span(windowMinutes)}, too short to judge this coin. Zero here means "not known yet".`
        : 'The liquidation stream is not connected. Zero here means "no data", NOT "no liquidations happened".',
    available: false, unavailableReason: reason,
});

export const readLiquidations = (symbol: string, now = Date.now()): LiquidationData => {
    const down = (brokeAt > 0 && now - brokeAt > SHORT_GAP_MS) || now - lastHeardAt >= SILENT_MS;
    if (watchedSince === null || down) return nothing('fetch_failed', 0);
    const watchedMs = Math.min(HOUR_MS, now - watchedSince);
    const windowMinutes = Math.floor(watchedMs / 60_000);
    const events = heard.filter(e => e.symbol === symbol && e.at > now - HOUR_MS);
    const recentEvents = [...events].sort((a, b) => b.at - a.at).slice(0, 10).map(e => ({
        side: e.side, price: e.price, quantity: e.quantity, usdValue: e.price * e.quantity, timestamp: new Date(e.at).toISOString(),
    }));
    // What was heard is shown; how much it amounts to is not graded yet.
    if (watchedMs < MIN_WATCHED_MS) return { ...nothing('collecting', windowMinutes), recentEvents };
    const usd = (side: 'LONG' | 'SHORT'): number =>
        events.reduce((sum, e) => sum + (e.side === side ? e.price * e.quantity : 0), 0);
    const longs = usd('LONG');
    const shorts = usd('SHORT');
    const total = longs + shorts;
    const share = total > 0 ? longs / total : 0.5;
    const dominant = share > 0.6 ? 'longs' : share < 0.4 ? 'shorts' : 'balanced';
    const pressure = total > 10_000_000 ? 'high' : total > 1_000_000 ? 'medium' : 'low';
    const lean = { longs: 'mostly longs closed, selling pressure', shorts: 'mostly shorts closed, buying pressure', balanced: 'both sides' }[dominant];
    return {
        recentLongLiquidations: longs, recentShortLiquidations: shorts, totalRecentLiquidations: total,
        recentEvents,
        dominantLiquidations: dominant, liquidationPressure: pressure, windowMinutes, available: true,
        // Binance pushes at most one per coin per second, so a burst is undercounted.
        sentiment: `${total > 0 ? `${pressure} liquidations, ${lean}` : 'No liquidations seen'} in the ${span(windowMinutes)} August has listened (a minimum: Binance sends at most one per coin per second)`,
    };
};

let stopStream: (() => void) | null = null;

/** Listen until the returned stop is called. One stream, however often it is asked for. */
export const startLiquidationStream = (): (() => void) => {
    if (stopStream) return stopStream;
    if (typeof WebSocket === 'undefined') return () => {};
    let socket: WebSocket | null = null;
    let retry = 0;
    const drop = (): void => {
        if (!socket) return;
        const old = socket;
        socket = null;
        old.onopen = old.onmessage = old.onclose = null;
        try { old.close(); } catch { /* already closed */ }
        brokeAt ||= Date.now();
        retry = window.setTimeout(open, RETRY_MS);
    };
    const open = (): void => {
        const ws = socket = new WebSocket(`${BINANCE_FUTURES_WS}/market/ws/!forceOrder@arr`);
        ws.onopen = () => {
            const now = Date.now();
            if (watchedSince === null || (brokeAt > 0 && now - brokeAt > SHORT_GAP_MS)) { watchedSince = now; heard = []; }
            lastHeardAt = now;
            brokeAt = 0;
        };
        ws.onmessage = ev => hear(String(ev.data));
        ws.onclose = drop;
    };
    const watchdog = window.setInterval(() => {
        const silent = Date.now() - lastHeardAt > SILENT_MS;
        if (silent && watchedSince !== null) { watchedSince = null; heard = []; drop(); }
    }, 30_000);
    open();
    return stopStream = () => {
        window.clearInterval(watchdog); window.clearTimeout(retry);
        if (socket) { socket.onclose = null; socket.close(); socket = null; }
        stopStream = null; watchedSince = null; brokeAt = 0; heard = [];
    };
};
