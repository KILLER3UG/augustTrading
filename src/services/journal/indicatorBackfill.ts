/**
 * indicatorBackfill — zero-lookahead historical indicator & post-exit aftermath
 * backfill for older trades and archived training records.
 *
 * STRICT HONESTY & ZERO-LOOKAHEAD RULES:
 *  - Fetches historical candles strictly ending at `asOfMs`, and passes them
 *    through `computeIndicatorSnapshotFromKlines` which discards every bar
 *    whose close time exceeds `asOfMs`.
 *  - NEVER backfills `indicatorsAtEntry` when `decision.hasEntryTimestamp === false`
 *    (a log/close timestamp must never masquerade as entry time).
 *  - Stamps `source: 'backfill_candles'` and NEVER populates live-only fields
 *    (order book imbalance, live funding rate, live OI snapshot) from current
 *    wall-clock reads.
 *  - Post-exit aftermath reads strictly closed candles AFTER `closedAt` and
 *    only re-runs when a newly elapsed horizon (+1h, +4h, +12h, +24h) is missing.
 */

import type { TradeIndicatorSnapshot } from '../../types/paper';
import type { LoggedTrade } from '../../types/trade';
import type { TradeAftermath, TradeAftermathHorizon, UnifiedTrainingRecord } from '../../types/training';
import { fetchFuturesOHLCVFromTime, type Kline } from '../analysis/MarketDataService';
import { computeIndicatorSnapshotFromKlines } from '../paper/paperIndicatorSnapshot';
import { fetchTradeAftermath } from '../paper/paperAftermath';
import { readTrainingArchive, syncTrainingArchive, upsertTrainingRecords } from '../learning/trainingData/trainingArchive';
import { getActiveUsername } from '../../utils/activeUser';
import { parsePrice } from '../../utils/parsePrice';

const LOOKBACK_BARS = 220;
const INTERVAL_MS: Record<'15m' | '1h' | '4h', number> = {
    '15m': 15 * 60_000,
    '1h': 60 * 60_000,
    '4h': 4 * 60 * 60_000,
};
const SIGNAL_BAR_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 4_000;
export const DEFAULT_BACKFILL_BATCH_LIMIT = 20;

const AFTERMATH_HORIZON_MS: ReadonlyArray<{ horizon: TradeAftermathHorizon; ms: number }> = [
    { horizon: '1h', ms: 1 * 3_600_000 },
    { horizon: '4h', ms: 4 * 3_600_000 },
    { horizon: '12h', ms: 12 * 3_600_000 },
    { horizon: '24h', ms: 24 * 3_600_000 },
];

const finitePos = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), ms);
        if (typeof (timer as { unref?: () => void }).unref === 'function') {
            (timer as { unref: () => void }).unref();
        }
    });
    return Promise.race([p.catch(() => null), timeout]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
    });
};

export interface BackfillSnapshotRequest {
    symbol: string;
    side: 'long' | 'short';
    asOfMs: number;
    refPrice?: number;
    stopLoss?: number;
    interval?: '15m' | '1h' | '4h';
    fetchCandles?: typeof fetchFuturesOHLCVFromTime;
}

/**
 * Pure-injectable zero-lookahead historical indicator snapshot builder.
 * Never reads live derivatives/book endpoints — sets `source: 'backfill_candles'`.
 */
export const backfillSnapshotAt = async (
    req: BackfillSnapshotRequest,
): Promise<TradeIndicatorSnapshot | undefined> => {
    const symbol = req.symbol.trim().toUpperCase();
    if (!symbol || !finitePos(req.asOfMs)) return undefined;
    const interval = req.interval ?? '15m';
    const fetcher = req.fetchCandles ?? fetchFuturesOHLCVFromTime;
    const isBtc = symbol === 'BTCUSDT' || symbol === 'BTC';

    const fetchTf = (sym: string, tf: '15m' | '1h' | '4h'): Promise<Kline[] | null> => {
        const start = Math.max(0, req.asOfMs - LOOKBACK_BARS * INTERVAL_MS[tf]);
        return withTimeout(fetcher(sym, tf, start, req.asOfMs), FETCH_TIMEOUT_MS);
    };

    const [primary, k1h, k4h, btc1h, btc4h] = await Promise.all([
        fetchTf(symbol, interval),
        interval === '1h' ? Promise.resolve(null) : fetchTf(symbol, '1h'),
        interval === '4h' ? Promise.resolve(null) : fetchTf(symbol, '4h'),
        !isBtc ? fetchTf('BTCUSDT', '1h') : Promise.resolve(null),
        !isBtc ? fetchTf('BTCUSDT', '4h') : Promise.resolve(null),
    ]);

    if (!primary || primary.length < 20) return undefined;
    return computeIndicatorSnapshotFromKlines({
        symbol,
        klines: primary,
        interval,
        asOfMs: req.asOfMs,
        side: req.side,
        refPrice: req.refPrice,
        stopLoss: req.stopLoss,
        source: 'backfill_candles',
        htfKlines: {
            ...(k1h && k1h.length >= 20 ? { '1h': k1h } : {}),
            ...(k4h && k4h.length >= 20 ? { '4h': k4h } : {}),
        },
        ...(!isBtc && (btc1h || btc4h) ? {
            btcContext: {
                ...(btc1h && btc1h.length >= 20 ? { klines1h: btc1h } : {}),
                ...(btc4h && btc4h.length >= 20 ? { klines4h: btc4h } : {}),
            },
        } : {}),
    });
};

export interface BackfillCorpusResult {
    scanned: number;
    entryIndicatorsFilled: number;
    exitIndicatorsFilled: number;
    aftermathsFilled: number;
    skipped: number;
}

const parsePriceOpt = (v: unknown): number | undefined => {
    if (typeof v === 'number') return finitePos(v) ? v : undefined;
    if (typeof v === 'string') {
        const p = parsePrice(v);
        return finitePos(p) ? p : undefined;
    }
    return undefined;
};

/** Resolve the true tape close timestamp (never substituting days-late grading time for signals). */
const closedAtOf = (r: UnifiedTrainingRecord): number | null => {
    if (r.outcome.resolved !== true) return null;
    if (r.recordType === 'signal') {
        const exitMs = typeof r.outcome.exitAt === 'string' ? Date.parse(r.outcome.exitAt) : NaN;
        if (Number.isFinite(exitMs) && exitMs > 0) return exitMs + SIGNAL_BAR_MS;
        const expMs = typeof r.decision.expiresAt === 'string' ? Date.parse(r.decision.expiresAt) : NaN;
        return Number.isFinite(expMs) && expMs > 0 ? expMs : null;
    }
    const iso = (r.outcome.exitAt ?? r.outcome.outcomeResolvedAt) as string | null;
    const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
    return Number.isFinite(ms) && ms > 0 ? ms : null;
};

/** True only when at least one NEW aftermath horizon has elapsed since the last measurement. */
export const hasNewlyElapsedAftermathHorizon = (
    existing: unknown,
    closedAt: number,
    nowMs: number,
): boolean => {
    const have = new Set<TradeAftermathHorizon>();
    if (existing && typeof existing === 'object' && Array.isArray((existing as TradeAftermath).points)) {
        for (const pt of (existing as TradeAftermath).points) have.add(pt.horizon);
    }
    for (const h of AFTERMATH_HORIZON_MS) {
        if (nowMs >= closedAt + h.ms && !have.has(h.horizon)) return true;
    }
    return false;
};

/**
 * Syncs live stores into the unified training archive, then backfills missing
 * historical entry/exit indicator snapshots and post-exit aftermaths up to
 * `maxRecords` items per pass (newest-first so old unfillable records never
 * starve recent trades).
 */
export const backfillTrainingCorpus = async (opts: {
    user?: string;
    trades?: readonly LoggedTrade[];
    maxRecords?: number;
    nowMs?: number;
    fetchCandles?: typeof fetchFuturesOHLCVFromTime;
    onProgress?: (done: number, total: number) => void;
} = {}): Promise<BackfillCorpusResult> => {
    const user = opts.user ?? getActiveUsername();
    const nowMs = opts.nowMs ?? Date.now();
    const limit = opts.maxRecords ?? DEFAULT_BACKFILL_BATCH_LIMIT;

    await syncTrainingArchive({ user, trades: opts.trades });
    const all = await readTrainingArchive(user);

    // Process newest-first so old records whose candles fell off exchange history never starve newer rows
    const candidates = [...all].reverse().filter(r => {
        if (r.direction === 'neutral' || !r.symbol || r.symbol === 'UNKNOWN') return false;
        const canBackfillEntry = r.decision.hasEntryTimestamp !== false && r.atMs > 0;
        const needsEntry = !r.decision.indicatorsAtEntry && canBackfillEntry;

        const closedAt = closedAtOf(r);
        const needsExit = (r.recordType === 'paper_trade' || r.recordType === 'real_trade')
            && closedAt !== null && !r.outcome.indicatorsAtExit;

        const entryPx = parsePriceOpt(r.decision.entry);
        const exitPx = parsePriceOpt(r.outcome.weightedExitPrice ?? r.outcome.exitPrice);
        const needsAftermath = (r.recordType === 'paper_trade' || r.recordType === 'real_trade' || r.recordType === 'signal')
            && closedAt !== null
            && finitePos(entryPx) && finitePos(exitPx)
            && hasNewlyElapsedAftermathHorizon(r.outcome.aftermath, closedAt, nowMs);

        return needsEntry || needsExit || needsAftermath;
    }).slice(0, limit);

    const result: BackfillCorpusResult = {
        scanned: candidates.length,
        entryIndicatorsFilled: 0,
        exitIndicatorsFilled: 0,
        aftermathsFilled: 0,
        skipped: 0,
    };
    if (candidates.length === 0) return result;

    const updated: UnifiedTrainingRecord[] = [];
    for (let i = 0; i < candidates.length; i++) {
        const r = candidates[i];
        opts.onProgress?.(i, candidates.length);
        const side: 'long' | 'short' = r.direction === 'short' ? 'short' : 'long';
        const entryPx = parsePriceOpt(r.decision.entry);
        const entryRefPx = r.recordType === 'signal'
            ? (parsePriceOpt(r.decision.markPriceAtEntry) ?? entryPx)
            : entryPx;
        const stopPx = parsePriceOpt(r.decision.stopLoss);
        const exitPx = parsePriceOpt(r.outcome.weightedExitPrice ?? r.outcome.exitPrice);
        const closedAt = closedAtOf(r);

        let changed = false;
        const nextDecision = { ...r.decision };
        const nextOutcome = { ...r.outcome };

        if (!nextDecision.indicatorsAtEntry && r.decision.hasEntryTimestamp !== false && r.atMs > 0) {
            const snap = await backfillSnapshotAt({
                symbol: r.symbol,
                side,
                asOfMs: r.atMs,
                refPrice: entryRefPx,
                stopLoss: stopPx,
                fetchCandles: opts.fetchCandles,
            });
            if (snap) {
                nextDecision.indicatorsAtEntry = snap;
                result.entryIndicatorsFilled += 1;
                changed = true;
            }
        }

        if ((r.recordType === 'paper_trade' || r.recordType === 'real_trade')
            && closedAt !== null && !nextOutcome.indicatorsAtExit) {
            const exitSnap = await backfillSnapshotAt({
                symbol: r.symbol,
                side,
                asOfMs: closedAt,
                refPrice: exitPx,
                stopLoss: stopPx,
                fetchCandles: opts.fetchCandles,
            });
            if (exitSnap) {
                nextOutcome.indicatorsAtExit = exitSnap;
                result.exitIndicatorsFilled += 1;
                changed = true;
            }
        }

        if ((r.recordType === 'paper_trade' || r.recordType === 'real_trade' || r.recordType === 'signal')
            && closedAt !== null
            && finitePos(entryPx) && finitePos(exitPx)
            && hasNewlyElapsedAftermathHorizon(nextOutcome.aftermath, closedAt, nowMs)) {
            const aftermath = await fetchTradeAftermath({
                symbol: r.symbol,
                side,
                entryPrice: entryPx,
                exitPrice: exitPx,
                stopLoss: stopPx,
                exitReason: typeof r.outcome.exitReason === 'string'
                    ? r.outcome.exitReason
                    : (typeof r.outcome.outcome === 'string' ? r.outcome.outcome : null),
                closedAt,
                nowMs,
                fetchCandles: opts.fetchCandles,
            });
            const prevPts = Array.isArray((nextOutcome.aftermath as TradeAftermath | null)?.points)
                ? (nextOutcome.aftermath as TradeAftermath).points.length : 0;
            if (aftermath && aftermath.points.length > prevPts) {
                nextOutcome.aftermath = aftermath;
                result.aftermathsFilled += 1;
                changed = true;
            }
        }

        if (changed) {
            updated.push({ ...r, decision: nextDecision, outcome: nextOutcome });
        } else {
            result.skipped += 1;
        }
    }
    opts.onProgress?.(candidates.length, candidates.length);

    if (updated.length > 0) {
        const saved = await upsertTrainingRecords(updated, user);
        // Thrown so the trader is not told that rows were filled in when none were saved.
        if (!saved.ok) throw new Error(saved.error ?? 'The training archive could not be saved.');
    }
    return result;
};
