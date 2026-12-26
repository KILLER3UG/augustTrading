/**
 * paperEarlyExitMonitor — background completed-candle invalidation sweep for
 * open paper positions that carry a `candleInvalidation` rule (e.g. "close if
 * a 1h candle closes below 1.2271"). Throttled per position+interval so the
 * 30s tick monitor never spams Binance REST.
 */
import { fetchFuturesOHLCV } from '../analysis/MarketDataService';
import type { PaperAccount, PaperOrderInput } from './paperCore';
import {
    EARLY_EXIT_INTERVAL_MS,
    evaluateCandleInvalidationTrigger,
    type ClosedBarSample,
} from './paperEarlyExit';

const lastCheckedBucket = new Map<string, number>();

export interface CandleInvalidationSweepDeps {
    fetchCandles?: (symbol: string, interval: string, limit: number) => Promise<ClosedBarSample[]>;
    submitClose: (input: PaperOrderInput) => Promise<{ ok?: boolean } | unknown>;
    nowMs?: number;
}

/**
 * Check every open position with an armed `candleInvalidation` rule against
 * completed candles. Fires at most once per newly closed candle bucket (only
 * stamping the bucket when no breach occurred or the close succeeded).
 */
export const sweepCandleInvalidations = async (
    account: Pick<PaperAccount, 'positions' | 'config'>,
    deps: CandleInvalidationSweepDeps,
): Promise<number> => {
    if (!account.config.enabled) return 0;
    const nowMs = deps.nowMs ?? Date.now();
    const fetchCandles = deps.fetchCandles
        ?? (async (sym: string, interval: string, limit: number) => {
            const klines = await fetchFuturesOHLCV(sym, interval, limit);
            return klines.map(k => ({ time: k.time, close: k.close }));
        });
    let closedCount = 0;

    for (const pos of account.positions) {
        const rule = pos.notes?.earlyExit?.candleInvalidation;
        if (!rule) continue;
        const intervalMs = EARLY_EXIT_INTERVAL_MS[rule.interval];
        if (!intervalMs) continue;
        const bucket = Math.floor(nowMs / intervalMs);
        const key = `${pos.id}|${rule.interval}|${rule.direction}|${rule.price}`;
        if (lastCheckedBucket.get(key) === bucket) continue;

        const bars = await fetchCandles(pos.symbol, rule.interval, 4).catch(() => null);
        if (!bars || bars.length === 0) continue;

        const hit = evaluateCandleInvalidationTrigger(pos, bars, nowMs);
        if (!hit) {
            lastCheckedBucket.set(key, bucket);
            continue;
        }

        const res = await deps.submitClose({
            action: 'close',
            symbol: pos.symbol,
            position_id: pos.id,
            close_pct: hit.closePct,
            clear_early_exit: 'candle_invalidation',
            notes: {
                closedBy: 'early_exit_rule',
                closeReason: hit.reason,
            },
        });
        const succeeded = !res || typeof res !== 'object' || (res as { ok?: boolean }).ok !== false;
        if (succeeded) {
            lastCheckedBucket.set(key, bucket);
            closedCount += 1;
        }
    }
    return closedCount;
};

export const __resetEarlyExitMonitorCache = (): void => {
    lastCheckedBucket.clear();
};
