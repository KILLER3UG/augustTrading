/**
 * paperCandleCatchup — replays missed closed Binance Futures 1m/5m candles for
 * open paper positions and pending limit orders across ALL profiles.
 *
 * WHY THIS EXISTS:
 * Real-time WS ticks only fire while the app is open and connected, and the
 * 30s REST fallback synthesizes `high = low = last`. If price spiked through a
 * TP, SL, or resting limit while the app was closed, restarting, sleeping, or
 * reconnecting WS, the fill was silently missed even though the chart candles
 * clearly crossed the level.
 *
 * ZERO-LOOKAHEAD GUARANTEES:
 * - Only CLOSED candles (`barOpenMs + barMs <= nowMs`) are replayed.
 * - Every tick carries `barOpenMs`, and `paperCore.evaluatePaperTick` skips
 *   any position/order whose `openedAt`/`createdAt > barOpenMs` OR whose
 *   `notes.changes[].at > barOpenMs` (so neither pre-entry wicks nor bars prior
 *   to a `modify_sl_tp` adjustment can ever retroactively trigger an exit).
 * - Stop-first precedence and strict-cross TP/limit rules come straight from
 *   `evaluatePaperTick` (one engine, zero duplicate fill logic).
 */

import type { Kline } from '../../types/message';
import { fetchFuturesOHLCVFromTime } from '../analysis/MarketDataService';
import type { PaperAccount, PaperPosition } from './paperCore';
import type { PaperFundingFrame } from './paperFundingCharge';
import type { PaperTick } from './paperTick';
import { readPaperFunding } from './paperFunding';

const ONE_MIN_MS = 60_000;
const FIVE_MIN_MS = 300_000;
const MAX_1M_WINDOW_MS = 23 * 3_600_000;
const MAX_CATCHUP_WINDOW_MS = 5 * 24 * 3_600_000;

const lastReplayedCloseMs = new Map<string, number>();

const toMs = (t: number): number => (t > 0 && t < 1e12 ? t * 1000 : t);
const cursorKey = (username: string, symbol: string): string => `${username}:${symbol}`;

const positionEffectiveStartMs = (p: PaperPosition): number => {
    const latestChange = (p.notes?.changes ?? []).reduce((m, c) => (c.at > m ? c.at : m), 0);
    return Math.max(p.openedAt, latestChange);
};

export const __resetCatchupCursorsForTests = (): void => {
    lastReplayedCloseMs.clear();
};

export interface CandleCatchupDeps {
    nowMs?: number;
    fetchCandles?: (symbol: string, timeframe: string, startTime: number, endTime?: number) => Promise<Kline[]>;
    readFunding?: (symbol: string) => Promise<PaperFundingFrame[]>;
    evaluateTick: (
        symbol: string,
        tick: Omit<PaperTick, 'symbol'>,
        username: string,
        opts: { captureLiveIndicators: boolean },
    ) => Promise<unknown>;
}

interface ProfileSymbolWindow {
    username: string;
    symbol: string;
    tf: '1m' | '5m';
    fromMs: number;
}

/**
 * Replay missed closed candles chronologically for every profile with open
 * positions or pending orders. Groups fetches by `(symbol, tf)` so a multi-day
 * position on one profile never downgrades another profile's recent 1m catch-up.
 */
export const catchUpMissedPaperCandles = async (
    accounts: ReadonlyArray<{ username: string; account: PaperAccount }>,
    deps: CandleCatchupDeps,
): Promise<number> => {
    const nowMs = deps.nowMs ?? Date.now();
    const fetchCandles = deps.fetchCandles ?? fetchFuturesOHLCVFromTime;
    const windows: ProfileSymbolWindow[] = [];
    const fetchEarliest = new Map<string, { symbol: string; tf: '1m' | '5m'; earliestMs: number }>();
    const activeKeys = new Set<string>();

    for (const { username, account } of accounts) {
        if (!account.config.enabled) continue;
        const earliestBySym = new Map<string, number>();
        for (const p of account.positions) {
            const sym = p.symbol.trim().toUpperCase();
            const startMs = positionEffectiveStartMs(p);
            const cur = earliestBySym.get(sym);
            if (cur === undefined || startMs < cur) earliestBySym.set(sym, startMs);
        }
        for (const o of account.pendingOrders) {
            const sym = o.symbol.trim().toUpperCase();
            const cur = earliestBySym.get(sym);
            if (cur === undefined || o.createdAt < cur) earliestBySym.set(sym, o.createdAt);
        }
        for (const [symbol, itemStartMs] of earliestBySym) {
            const key = cursorKey(username, symbol);
            activeKeys.add(key);
            const prevCursor = lastReplayedCloseMs.get(key);
            const clampedStart = Math.max(itemStartMs, nowMs - MAX_CATCHUP_WINDOW_MS);
            const fromMs = prevCursor !== undefined ? Math.max(clampedStart, prevCursor) : clampedStart;
            if (nowMs - fromMs < ONE_MIN_MS) continue;
            const tf: '1m' | '5m' = nowMs - fromMs <= MAX_1M_WINDOW_MS ? '1m' : '5m';
            windows.push({ username, symbol, tf, fromMs });
            const fKey = `${symbol}:${tf}`;
            const cur = fetchEarliest.get(fKey);
            if (!cur || fromMs < cur.earliestMs) fetchEarliest.set(fKey, { symbol, tf, earliestMs: fromMs });
        }
    }

    // Prune cursors for symbols no longer held so future trades start fresh.
    for (const key of Array.from(lastReplayedCloseMs.keys())) {
        if (!activeKeys.has(key)) lastReplayedCloseMs.delete(key);
    }
    if (windows.length === 0) return 0;

    const readFunding = deps.readFunding ?? readPaperFunding;
    const fundingCache = new Map<string, PaperFundingFrame[]>();
    let replayedBars = 0;

    for (const { symbol, tf, earliestMs } of fetchEarliest.values()) {
        const barMs = tf === '1m' ? ONE_MIN_MS : FIVE_MIN_MS;
        let candles: Kline[];
        try {
            candles = await fetchCandles(symbol, tf, earliestMs, nowMs);
        } catch {
            continue;
        }
        if (candles.length === 0) continue;

        const closed = candles
            .map(c => ({ ...c, openMs: toMs(c.time), closeMs: toMs(c.time) + barMs }))
            .filter(c => c.closeMs <= nowMs && Number.isFinite(c.open) && Number.isFinite(c.high)
                && Number.isFinite(c.low) && Number.isFinite(c.close))
            .sort((a, b) => a.openMs - b.openMs);
        if (closed.length === 0) continue;

        let fundingFrames = fundingCache.get(symbol);
        if (fundingFrames === undefined) {
            fundingFrames = await readFunding(symbol).catch(() => [] as PaperFundingFrame[]);
            fundingCache.set(symbol, fundingFrames);
        }

        const holders = windows.filter(w => w.symbol === symbol && w.tf === tf);
        for (const { username, fromMs } of holders) {
            const key = cursorKey(username, symbol);
            let maxClose = lastReplayedCloseMs.get(key) ?? 0;
            let cleared = false;
            for (const bar of closed) {
                if (bar.openMs < fromMs) continue;
                const outcome = await deps.evaluateTick(
                    symbol,
                    {
                        timestamp: bar.closeMs,
                        barOpenMs: bar.openMs,
                        open: bar.open,
                        high: bar.high,
                        low: bar.low,
                        price: bar.close,
                        markPrice: bar.close,
                        ...(fundingFrames.length > 0 ? { fundingFrames } : {}),
                    },
                    username,
                    { captureLiveIndicators: false },
                );
                replayedBars += 1;
                if (bar.closeMs > maxClose) maxClose = bar.closeMs;
                const acct = (outcome as { account?: PaperAccount } | null | undefined)?.account;
                if (acct && !acct.positions.some(p => p.symbol.trim().toUpperCase() === symbol)
                    && !acct.pendingOrders.some(o => o.symbol.trim().toUpperCase() === symbol)) {
                    lastReplayedCloseMs.delete(key);
                    cleared = true;
                    break;
                }
            }
            if (!cleared && maxClose > 0) lastReplayedCloseMs.set(key, maxClose);
        }
    }
    return replayedBars;
};
