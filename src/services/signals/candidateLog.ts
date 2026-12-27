/**
 * Tests the market scanner. Every few hours it saves the scanner's best coins, then checks what their price did 4 and 24
 * hours later. That shows whether a higher score means a better move.
 *
 * No model is called and no order, signal or trade is made, so nothing here touches the trader's results. It does not scan
 * while the background work is paused, and a failed scan saves nothing.
 *
 * Saved in localStorage under `candidate_log_v1:<user>`, for at most 365 days.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { rankBestSetups, type RankedSetup } from '../trade/bestSetups';
import { fetchKlines } from '../analysis/KlineService';

export const CANDIDATE_LOG_KEY = 'candidate_log_v1';
/** Often enough to check the moves after 4 and 24 hours without many exchange requests. */
export const CANDIDATE_SCAN_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** How many of the best coins are saved per scan. */
export const CANDIDATES_PER_SCAN = 3;
/** Lower scores are not saved. The same default as `find_best_setups`. */
export const CANDIDATE_MIN_SCORE = 3;
export const CANDIDATE_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
export const CANDIDATE_LOG_BYTE_CAP = 480 * 1024;
/** Each check is one request to an exchange. */
export const MAX_GRADES_PER_RUN = 12;
export const HORIZONS_MS = { h4: 4 * 60 * 60 * 1000, h24: 24 * 60 * 60 * 1000 } as const;

export interface CandidateRow {
    id: string;
    /** Time of the scan, in ms. */
    at: number;
    symbol: string;
    dir: 'long' | 'short';
    score: number;
    /** The first reasons for the score, shortened. */
    why: string[];
    /** The price at the scan. */
    px: number;
    /** The trend at the scan (up, down or range). The case book matches on it. Missing on older rows. */
    rg?: string;
    /** The move in % in the named direction after 4 and 24 hours. Undefined: not checked yet. Null: no price was found. */
    r4h?: number | null;
    r24h?: number | null;
}

interface CandidateEnvelope {
    v: 1;
    lastScanAt: number;
    rows: CandidateRow[];
}

export const candidateLogKey = (user: string = getActiveUsername()): string =>
    `${CANDIDATE_LOG_KEY}:${(user || 'default').trim() || 'default'}`;

const emptyEnvelope = (): CandidateEnvelope => ({ v: 1, lastScanAt: 0, rows: [] });

export const readCandidateEnvelope = (user: string = getActiveUsername()): CandidateEnvelope => {
    try {
        const raw = globalThis.localStorage?.getItem(candidateLogKey(user));
        if (!raw) return emptyEnvelope();
        const parsed = JSON.parse(raw) as Partial<CandidateEnvelope>;
        if (parsed?.v !== 1 || !Array.isArray(parsed.rows)) return emptyEnvelope();
        return {
            v: 1,
            lastScanAt: Number.isFinite(parsed.lastScanAt) ? Number(parsed.lastScanAt) : 0,
            rows: parsed.rows.filter((r): r is CandidateRow =>
                Boolean(r) && typeof r.symbol === 'string' && (r.dir === 'long' || r.dir === 'short')
                && Number.isFinite(r.at) && Number.isFinite(r.px) && r.px > 0),
        };
    } catch {
        return emptyEnvelope();
    }
};

export const readCandidates = (user: string = getActiveUsername()): CandidateRow[] =>
    readCandidateEnvelope(user).rows;

/** Drops rows that are too old, then the oldest until it fits the size limit. */
export const pruneCandidates = (rows: readonly CandidateRow[], nowMs: number, byteCap: number = CANDIDATE_LOG_BYTE_CAP): CandidateRow[] => {
    const kept = rows.filter(r => nowMs - r.at <= CANDIDATE_RETENTION_MS).sort((a, b) => a.at - b.at);
    let bytes = JSON.stringify(kept).length;
    while (kept.length > 0 && bytes > byteCap) {
        const dropped = kept.shift();
        bytes -= JSON.stringify(dropped).length + 1;
    }
    return kept;
};

const writeEnvelope = (env: CandidateEnvelope, user: string, nowMs: number): boolean => {
    try {
        const rows = pruneCandidates(env.rows, nowMs);
        globalThis.localStorage?.setItem(candidateLogKey(user), JSON.stringify({ ...env, rows }));
        return true;
    } catch (e) {
        console.warn('[CandidateLog] write FAILED — this scan is not recorded:', e instanceof Error ? e.message : e);
        return false;
    }
};

/** The best coins of a ranking, as rows to save. */
export const pickCandidates = (ranked: readonly RankedSetup[], nowMs: number, max: number = CANDIDATES_PER_SCAN): CandidateRow[] =>
    ranked
        .filter(r => Number.isFinite(r.price) && r.price > 0 && Number.isFinite(r.score))
        .slice(0, Math.max(0, max))
        .map((r, i) => ({
            id: `cand-${nowMs}-${i}`,
            at: nowMs,
            symbol: r.symbol.toUpperCase(),
            dir: r.direction,
            score: r.score,
            why: r.reasons.slice(0, 3).map(s => (s.length > 80 ? `${s.slice(0, 79)}…` : s)),
            px: r.price,
            ...(r.regime ? { rg: r.regime } : {}),
        }));

/** The bar used for the check must open within this time after the 4 or 24 hours. Otherwise the result is null, because a
 *  price from days later says nothing about 24 hours. */
export const GRADE_BAR_TOLERANCE_MS = 2 * 60 * 60 * 1000;

/** Whether the check can be done yet. It uses the first 1-hour bar that opens after the 4 or 24 hours, and that bar must be closed. */
const isGradeable = (row: CandidateRow, horizonMs: number, now: number): boolean => now >= row.at + horizonMs + 2 * 60 * 60 * 1000;

/** The move in % in the named direction, up to the first close at or after `targetMs`. Null when no bar is close enough. */
export const directionalMovePct = (
    row: Pick<CandidateRow, 'px' | 'dir'>,
    candles: readonly { time: number; close: number }[],
    targetMs: number,
    toleranceMs: number = GRADE_BAR_TOLERANCE_MS,
): number | null => {
    const bar = candles.find(c => c.time >= targetMs && Number.isFinite(c.close) && c.close > 0);
    if (!bar || bar.time - targetMs > toleranceMs || !(row.px > 0)) return null;
    const raw = ((bar.close - row.px) / row.px) * 100;
    const signed = row.dir === 'long' ? raw : -raw;
    return Math.round(signed * 1000) / 1000;
};

export interface CandidateBucket {
    /** The range of scores, such as "3-4". */
    band: string;
    n: number;
    /** The average move in %. Null when nothing was checked. */
    mean4h: number | null;
    mean24h: number | null;
    /** The share that moved the named way after 24 hours. */
    hit24h: number | null;
}

export interface CandidateScorecard {
    scans: number;
    graded24h: number;
    buckets: CandidateBucket[];
    /** Whether a higher score meant a better move after 24 hours. `thin` means too few rows to say. */
    verdict: 'thin' | 'score_tracks' | 'score_flat' | 'score_inverts';
}

export const CANDIDATE_MIN_GRADED = 30;
const BANDS: { band: string; lo: number; hi: number }[] = [
    { band: '3-4', lo: 3, hi: 4 },
    { band: '5-6', lo: 5, hi: 6 },
    { band: '7+', lo: 7, hi: Infinity },
];

const mean = (xs: number[]): number | null =>
    xs.length === 0 ? null : Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000;

/** The results by range of scores. */
export const candidateScorecard = (rows: readonly CandidateRow[]): CandidateScorecard => {
    const scans = new Set(rows.map(r => r.at)).size;
    const graded = rows.filter(r => typeof r.r24h === 'number');
    const buckets = BANDS.map(({ band, lo, hi }) => {
        const inBand = rows.filter(r => r.score >= lo && r.score <= hi);
        const g4 = inBand.map(r => r.r4h).filter((x): x is number => typeof x === 'number');
        const g24 = inBand.map(r => r.r24h).filter((x): x is number => typeof x === 'number');
        return {
            band,
            n: inBand.length,
            mean4h: mean(g4),
            mean24h: mean(g24),
            hit24h: g24.length === 0 ? null : Math.round((g24.filter(x => x > 0).length / g24.length) * 1000) / 1000,
        };
    });
    let verdict: CandidateScorecard['verdict'] = 'thin';
    const lowBand = buckets[0].mean24h;
    const highBand = [buckets[2].mean24h, buckets[1].mean24h].find((x): x is number => typeof x === 'number') ?? null;
    if (graded.length >= CANDIDATE_MIN_GRADED && lowBand !== null && highBand !== null) {
        const gap = highBand - lowBand;
        verdict = gap > 0.25 ? 'score_tracks' : gap < -0.25 ? 'score_inverts' : 'score_flat';
    }
    return { scans, graded24h: graded.length, buckets, verdict };
};

/** The results in one paragraph, for a model or the screen. */
export const candidateScorecardLine = (card: CandidateScorecard): string => {
    if (card.graded24h === 0) return `Scanner track record: ${card.scans} scheduled scan(s), nothing graded at 24h yet.`;
    const parts = card.buckets
        .filter(b => b.mean24h !== null)
        .map(b => `score ${b.band}: ${b.mean24h! >= 0 ? '+' : ''}${b.mean24h}% avg 24h, ${Math.round((b.hit24h ?? 0) * 100)}% moved the named way`);
    const read = card.verdict === 'thin'
        ? `thin (${card.graded24h}/${CANDIDATE_MIN_GRADED} graded) — not evidence yet`
        : card.verdict === 'score_tracks' ? 'higher scores have moved further the named way'
            : card.verdict === 'score_inverts' ? 'higher scores have done WORSE — do not lean on the score'
                : 'the score has not separated outcomes';
    return `Scanner track record (${card.graded24h} graded): ${parts.join('; ')}. Read: ${read}.`;
};

export interface CandidateScanDeps {
    scan: () => Promise<{ ranked: RankedSetup[]; universeFailed: boolean }>;
    fetchCandles: (symbol: string, sinceMs: number) => Promise<{ time: number; close: number }[]>;
    paused: () => boolean;
    now?: () => number;
}

export interface CandidateRunResult {
    scanned: boolean;
    recorded: number;
    graded: number;
    skipped?: 'paused' | 'not_due' | 'universe_failed';
}

/** Checks the rows that are due, oldest first, then scans when it is time. */
export const runCandidateCycle = async (deps: CandidateScanDeps, user: string = getActiveUsername()): Promise<CandidateRunResult> => {
    const now = (deps.now ?? Date.now)();
    if (deps.paused()) return { scanned: false, recorded: 0, graded: 0, skipped: 'paused' };
    const env = readCandidateEnvelope(user);

    let graded = 0;
    const due = env.rows
        .filter(r => (r.r4h === undefined && isGradeable(r, HORIZONS_MS.h4, now))
            || (r.r24h === undefined && isGradeable(r, HORIZONS_MS.h24, now)))
        .sort((a, b) => a.at - b.at)
        .slice(0, MAX_GRADES_PER_RUN);
    for (const row of due) {
        try {
            const candles = await deps.fetchCandles(row.symbol, row.at);
            if (row.r4h === undefined && isGradeable(row, HORIZONS_MS.h4, now)) row.r4h = directionalMovePct(row, candles, row.at + HORIZONS_MS.h4);
            if (row.r24h === undefined && isGradeable(row, HORIZONS_MS.h24, now)) row.r24h = directionalMovePct(row, candles, row.at + HORIZONS_MS.h24);
            graded += 1;
        } catch {
        // No prices this time. The next run tries again.
        }
    }

    let recorded = 0;
    let skipped: CandidateRunResult['skipped'];
    let scanned = false;
    if (now - env.lastScanAt >= CANDIDATE_SCAN_INTERVAL_MS) {
        const scan = await deps.scan();
        if (scan.universeFailed) {
            skipped = 'universe_failed';
        } else {
            scanned = true;
            const picked = pickCandidates(scan.ranked, now);
            env.rows.push(...picked);
            env.lastScanAt = now;
            recorded = picked.length;
        }
    } else if (graded === 0) {
        skipped = 'not_due';
    }

    if (graded > 0 || scanned) writeEnvelope(env, user, now);
    return { scanned, recorded, graded, ...(skipped ? { skipped } : {}) };
};

/** The same with the real scanner and prices. Both load only when needed. */
export const runCandidateScanIfDue = async (user: string = getActiveUsername(), trades: unknown[] = []): Promise<CandidateRunResult> => {
    const [{ runScreenerWithStatus }, { getAutonomyMode }] = await Promise.all([
        import('../trade/screener'),
        import('../trade/autonomySettings'),
    ]);
    return runCandidateCycle({
        paused: () => getAutonomyMode(user) === 'paused',
        scan: async () => {
            const res = await runScreenerWithStatus({ limit: 60, interval: '15m', trades: trades as never[] });
            return {
                universeFailed: res.universeFailed,
                ranked: res.universeFailed ? [] : rankBestSetups(res.rows, { limit: CANDIDATES_PER_SCAN, minScore: CANDIDATE_MIN_SCORE }).ranked,
            };
        },
        fetchCandles: async (symbol, sinceMs) => {
            // 60 bars cover the 24 hours after a recent scan. A much older row gets null.
            const bars = await fetchKlines(symbol, '1h', 60);
            return bars.filter(b => b.time >= sinceMs).map(b => ({ time: b.time, close: b.close }));
        },
    }, user);
};
