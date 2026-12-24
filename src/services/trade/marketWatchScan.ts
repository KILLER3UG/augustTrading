/**
 * marketWatchScan — one scan of every USDT perpetual per closed candle, for
 * the `market_scan` standing trigger. The trigger clock ticks every 15s and
 * must not wait two minutes for a scan, so `latestMarketScan` starts one in
 * the background and answers with it only once it is finished.
 */
import { fetchAllFuturesSymbols } from '../analysis/MarketDataService';
import { measureRow } from './screener';
import { eachLimit, fetchScanKlines } from './scanFeed';
import {
    isBlind, judgeCoin, MARKET_SCAN_BARS, MARKET_SCAN_BAR_MS,
    type MarketScanResult, type MarketScanSpec, type TradableSetup,
} from './marketWatchCore';

/** The exchange needs a moment to settle the candle that just closed. */
const SETTLE_MS = 20_000;
const RETRY_BLIND_MS = 5 * 60_000;
/** A blind scan is tried this many times per candle, then the next one's turn. */
const MAX_TRIES = 3;
/** A scan takes about 2 minutes. One still running after this is given up as blind. */
const DEADLINE_MS = 10 * 60_000;
const WIDTH = 5;

export const lastClosedBar = (interval: MarketScanSpec['interval'], nowMs: number): number => {
    const size = MARKET_SCAN_BAR_MS[interval];
    return Math.floor((nowMs - SETTLE_MS) / size) * size - size;
};

export const scanMarket = async (spec: MarketScanSpec, bar: number, signal?: AbortSignal): Promise<MarketScanResult> => {
    const coins = await fetchAllFuturesSymbols();
    const setups: TradableSetup[] = [];
    let read = 0;
    await eachLimit(coins, WIDTH, async (meta) => {
        try {
            const { candles, source } = await fetchScanKlines(meta.symbol, spec.interval, MARKET_SCAN_BARS, 'watch');
            if (source !== 'futures') return;
            read += 1;
            const closed = candles.filter(c => c.time <= bar);
            // A new listing is too short, a halted coin stopped printing.
            if (closed.length < 130 || closed[closed.length - 1].time !== bar) return;
            const row = measureRow({
                symbol: meta.symbol, baseAsset: meta.baseAsset, price: meta.lastPrice,
                change24h: meta.changePercent24h, quoteVolume: meta.quoteVolume,
            }, closed, '');
            const setup = judgeCoin(row, closed, spec);
            if (setup) setups.push(setup);
        } catch { /* one coin that fails is counted as unread */ }
    }, signal);
    return { bar, at: Date.now(), listed: coins.length, read, setups };
};

interface Run { bar: number; startedAt: number; tries: number; result: MarketScanResult | null; stop: AbortController }
const runs = new Map<string, Run>();

/** The finished scan of the newest closed candle, or null while it runs. */
export const latestMarketScan = (spec: MarketScanSpec, nowMs: number, scan = scanMarket): MarketScanResult | null => {
    const key = JSON.stringify([spec.interval, spec.side ?? '', spec.minScore, spec.minVolumeUsd]);
    const bar = lastClosedBar(spec.interval, nowMs);
    const run = runs.get(key);
    const failed = (forBar: number): MarketScanResult => ({ bar: forBar, at: nowMs, listed: 0, read: 0, setups: [] });
    if (run && !run.result) {
        if (nowMs - run.startedAt < DEADLINE_MS) return null;
        run.stop.abort();
        run.result = failed(run.bar);
        return run.result;
    }
    const tries = run?.bar === bar ? run.tries : 0;
    const retry = run?.result && isBlind(run.result) && tries < MAX_TRIES && nowMs - run.startedAt >= RETRY_BLIND_MS;
    if (run?.bar === bar && !retry) return run.result;
    const started: Run = { bar, startedAt: nowMs, tries: tries + 1, result: null, stop: new AbortController() };
    runs.set(key, started);
    void scan(spec, bar, started.stop.signal).catch(() => failed(bar)).then(result => { started.result ??= result; });
    return null;
};

export const __resetMarketScansForTests = (): void => runs.clear();
