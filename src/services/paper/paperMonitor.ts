/**
 * Watches live prices for every coin any user's paper account holds, so stops, targets, funding and rules happen on
 * their own. It closes positions and fills waiting limits; it never places an order of its own. It also starts the
 * supervisor that reviews open trades (`paperTradeSupervisor.ts`).
 *
 * Two paths lead to the same check: the live stream, within moments of a price change, and a sweep every
 * 30 seconds that catches whatever the stream missed.
 */
import {
    consumePaperLiveFrame, getPaperLiveFrame, marketStreamUrl, PAPER_FRAME_FRESH_MS, publishMarketFrame, shouldOpenPaperWs,
    subscribePaperLiveTicks, unwrapCombined,
} from '../trade/futuresStreams';
import { getPaperAccount, lastSeenPaperAccount } from './paperAccountStore';
import { evaluatePaperTick, submitPaperOrder } from './PaperBrokerService';
import { sweepCandleInvalidations } from './paperEarlyExitMonitor';
import { readPaperFunding } from './paperFunding';
import { drainWsTicksForAllProfiles, sweepAllProfilePaperAccounts } from './paperMultiProfileMonitor';
import { livePaperTick, priceUpdateFrom } from './paperQuotes';
import { startPaperTradeSupervisor, stopPaperTradeSupervisor } from './paperTradeSupervisor';
import { recordLiveMarkForWatch } from './paperTradeWatchBus';

/** Price changes that arrive this close together are checked once. */
const STREAM_BATCH_MS = 150;

// ── the monitor's own price streams ─────────────────────────────────────────

/** Open sockets by coin, in lower case. A coin the chart already streams gets none (`shouldOpenPaperWs`). */
const sockets = new Map<string, WebSocket>();

const closeSocket = (key: string): void => {
    try { sockets.get(key)?.close(); } catch { /* already gone */ }
    sockets.delete(key);
};

const openSocket = (key: string, symbol: string): void => {
    let ws: WebSocket;
    try { ws = new WebSocket(marketStreamUrl(symbol)); } catch { return; }
    sockets.set(key, ws);
    ws.onmessage = ev => {
        const msg = unwrapCombined(String(ev.data));
        if (msg) publishMarketFrame(symbol, msg);
    };
    ws.onclose = () => { sockets.delete(key); };
    ws.onerror = () => { try { ws.close(); } catch { /* already closing */ } };
};

const syncSockets = (symbols: ReadonlySet<string>): void => {
    if (typeof WebSocket === 'undefined') return;
    const wanted = new Set([...symbols].map(s => s.trim().toUpperCase()));
    for (const symbol of wanted) {
        const key = symbol.toLowerCase();
        if (!shouldOpenPaperWs(key, true)) closeSocket(key);
        else if (!sockets.has(key)) openSocket(key, symbol);
    }
    for (const key of [...sockets.keys()]) {
        if (!wanted.has(key.toUpperCase())) closeSocket(key);
    }
};

// ── on every price change ───────────────────────────────────────────────────

const changedSymbols = new Set<string>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;
/** One check at a time: a live price must not overtake a sweep that is still replaying missed candles. */
let isChecking = false;

const scheduleBatch = (): void => {
    batchTimer ??= setTimeout(() => { void checkChangedSymbols(); }, STREAM_BATCH_MS);
};

const checkChangedSymbols = async (): Promise<void> => {
    batchTimer = null;
    if (changedSymbols.size === 0) return;
    if (isChecking) {
        scheduleBatch();
        return;
    }
    isChecking = true;
    const symbols = [...changedSymbols];
    changedSymbols.clear();
    try {
        await drainWsTicksForAllProfiles(symbols, {
            // The copy in memory is enough to see which coins are held, and saves a read on every price change.
            getAccount: async username => lastSeenPaperAccount(username) ?? getPaperAccount(username),
            readFunding: readPaperFunding,
            consumeFrame: symbol => consumePaperLiveFrame(symbol, PAPER_FRAME_FRESH_MS, Date.now()),
            toTick: priceUpdateFrom,
            evaluateTick: evaluatePaperTick,
        });
    } catch { /* the next price change or sweep tries again */ }
    finally { isChecking = false; }
};

// ── every 30 seconds ────────────────────────────────────────────────────────

const sweep = async (): Promise<void> => {
    if (isChecking) return;
    isChecking = true;
    try {
        await sweepAllProfilePaperAccounts({
            getAccount: getPaperAccount,
            syncWs: syncSockets,
            liveTick: livePaperTick,
            evaluateTick: evaluatePaperTick,
            sweepInvalidations: (account, submitClose) => sweepCandleInvalidations(account, { submitClose }),
            submitOrder: (order, username) => submitPaperOrder(order, { username }),
        });
    } catch { /* the next sweep tries again */ }
    finally { isChecking = false; }
};

/** BTC's price counts for every other coin's trades, so it is kept even when nobody holds BTC. */
const rememberBtcPrice = (): void => {
    const frame = getPaperLiveFrame('BTCUSDT', PAPER_FRAME_FRESH_MS);
    const price = frame?.mark ?? frame?.last;
    if (price) recordLiveMarkForWatch('BTCUSDT', price);
};

let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** Returns the function that stops it. Starting it twice changes nothing: only the first caller can stop it. */
export const startPaperTickMonitor = (intervalMs: number = 30_000): (() => void) => {
    if (sweepTimer !== null) return () => { /* the first caller stops it */ };
    startPaperTradeSupervisor({
        getAccount: getPaperAccount,
        submitOrder: (order, username, opts) => submitPaperOrder(order, { username, ...opts }),
    });
    const unsubscribe = subscribePaperLiveTicks(symbol => {
        if (symbol.toUpperCase() === 'BTCUSDT') rememberBtcPrice();
        changedSymbols.add(symbol);
        scheduleBatch();
    });
    sweepTimer = setInterval(() => { void sweep(); }, Math.max(5_000, intervalMs));
    void sweep();
    let isStopped = false;
    return () => {
        if (isStopped) return;
        isStopped = true;
        stopPaperTradeSupervisor();
        unsubscribe();
        if (batchTimer !== null) { clearTimeout(batchTimer); batchTimer = null; }
        changedSymbols.clear();
        if (sweepTimer !== null) { clearInterval(sweepTimer); sweepTimer = null; }
        for (const key of [...sockets.keys()]) closeSocket(key);
    };
};
