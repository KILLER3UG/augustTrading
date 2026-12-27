/**
 * Watches live prices for every coin the paper account holds, so stops, targets, funding and rules happen on
 * their own. It closes positions and fills waiting limits; it never places an order of its own.
 *
 * Two paths lead to the same check: the live stream, within moments of a price change, and a sweep every
 * 30 seconds that catches whatever the stream missed.
 */
import {
    consumePaperLiveFrame, marketStreamUrl, PAPER_FRAME_FRESH_MS, publishMarketFrame, shouldOpenPaperWs,
    subscribePaperLiveTicks, unwrapCombined,
} from '../trade/futuresStreams';
import { getPaperAccount, lastSeenPaperAccount } from './paperAccountStore';
import { evaluatePaperTick, submitPaperOrder } from './PaperBrokerService';
import { sweepCandleInvalidations } from './paperEarlyExitMonitor';
import { readPaperFunding } from './paperFunding';
import { heldSymbols, livePaperTick, priceUpdateFrom, type PaperPriceUpdate } from './paperQuotes';

/** Price changes that arrive this close together are checked once. */
const STREAM_BATCH_MS = 150;

const checkPrice = (symbol: string, update: PaperPriceUpdate): Promise<unknown> =>
    evaluatePaperTick(symbol, update, undefined, { captureLiveIndicators: typeof document !== 'undefined' });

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

const checkChangedSymbols = async (): Promise<void> => {
    batchTimer = null;
    if (changedSymbols.size === 0) return;
    const symbols = [...changedSymbols];
    changedSymbols.clear();
    try {
        // The copy in memory is enough to see which coins are held, and saves a read on every price change.
        const account = lastSeenPaperAccount() ?? await getPaperAccount();
        if (!account.config.enabled) return;
        const held = new Set(heldSymbols(account).map(s => s.trim().toUpperCase()));
        for (const symbol of symbols) {
            if (!held.has(symbol)) continue;
            const fundingFrames = await readPaperFunding(symbol);
            const frame = consumePaperLiveFrame(symbol, PAPER_FRAME_FRESH_MS, Date.now());
            if (frame) await checkPrice(symbol, priceUpdateFrom(frame, Date.now(), fundingFrames));
        }
    } catch { /* the next price change or sweep tries again */ }
};

// ── every 30 seconds ────────────────────────────────────────────────────────

let isSweeping = false;

const sweep = async (): Promise<void> => {
    if (isSweeping) return;
    isSweeping = true;
    try {
        const account = await getPaperAccount();
        if (!account.config.enabled) return;
        const symbols = new Set(heldSymbols(account));
        syncSockets(symbols);
        for (const symbol of symbols) {
            const tick = await livePaperTick(symbol, Date.now(), true);
            if (!tick) continue;
            const { symbol: _ignored, ...update } = tick;
            await checkPrice(symbol, update);
        }
        await sweepCandleInvalidations(await getPaperAccount(), { submitClose: order => submitPaperOrder(order) });
    } catch { /* the next sweep tries again */ }
    finally { isSweeping = false; }
};

let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** Returns the function that stops it. Starting it twice changes nothing: only the first caller can stop it. */
export const startPaperTickMonitor = (intervalMs: number = 30_000): (() => void) => {
    if (sweepTimer !== null) return () => { /* the first caller stops it */ };
    const unsubscribe = subscribePaperLiveTicks(symbol => {
        changedSymbols.add(symbol);
        batchTimer ??= setTimeout(() => { void checkChangedSymbols(); }, STREAM_BATCH_MS);
    });
    sweepTimer = setInterval(() => { void sweep(); }, Math.max(5_000, intervalMs));
    void sweep();
    let isStopped = false;
    return () => {
        if (isStopped) return;
        isStopped = true;
        unsubscribe();
        if (batchTimer !== null) { clearTimeout(batchTimer); batchTimer = null; }
        changedSymbols.clear();
        if (sweepTimer !== null) { clearInterval(sweepTimer); sweepTimer = null; }
        for (const key of [...sockets.keys()]) closeSocket(key);
    };
};
