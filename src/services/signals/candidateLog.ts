/**
 * candidateLog — the scheduled candidate scan (open-items O-51 / E-35), and
 * the scanner's own track record.
 *
 * WHY. The desk learns from what price did, not from what the trader logged
 * (docs/product/focus.md). The screener already ranks the market with one
 * traceable confluence score (`services/trade/bestSetups`), but it only ran
 * when someone asked, and nobody ever checked whether a high score meant
 * anything. This module runs that SAME ranking on a clock, writes down what it
 * named, and later grades every row against the tape: the signed move in the
 * named direction 4h and 24h after the scan. That turns "the scanner liked
 * SOL long" into a number the desk can read back — does a score of 8 beat a
 * score of 4, or is the score noise?
 *
 * WHAT IT IS NOT. No model call, no order, no signal row, no journal row. A
 * candidate is a SHADOW: it never reaches the signal ledger's hit rate or the
 * trader's stats. Paused autonomy skips the scan (it still spends exchange
 * requests), and a failed universe fetch writes nothing — a blind scan is not
 * an empty market.
 *
 * STORAGE. `candidate_log_v1:<user>` in localStorage, one JSON envelope with
 * compact rows, pruned to 365 days and a byte cap. The owner's design named a
 * `userData/candidates/` file; this ships the same 365-day log through the
 * store every other ledger here uses (and the backup/export prefix lists), so
 * it works in the browser build too. Moving it to a file is a storage swap,
 * not a format change.
 *
 * The pure half (pick, grade, score) is exported for the contracts.
 */

import { getActiveUsername } from '../../utils/activeUser';
import { rankBestSetups, type RankedSetup } from '../trade/bestSetups';
import { fetchKlines } from '../analysis/KlineService';

export const CANDIDATE_LOG_KEY = 'candidate_log_v1';
/** How often the clock scans. Four hours: six reads a day is enough to grade
 *  a 4h and a 24h horizon without spending the exchange budget. */
export const CANDIDATE_SCAN_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** Rows kept per scan — the head of the ranking, not the whole table. */
export const CANDIDATES_PER_SCAN = 3;
/** The scan's own floor: the same default `find_best_setups` uses. */
export const CANDIDATE_MIN_SCORE = 3;
export const CANDIDATE_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
export const CANDIDATE_LOG_BYTE_CAP = 480 * 1024;
/** Grades per run, oldest first — each one is a kline fetch. */
export const MAX_GRADES_PER_RUN = 12;
export const HORIZONS_MS = { h4: 4 * 60 * 60 * 1000, h24: 24 * 60 * 60 * 1000 } as const;

export interface CandidateRow {
    id: string;
    /** Scan time, epoch ms. */
    at: number;
    symbol: string;
    dir: 'long' | 'short';
    score: number;
    /** The first reasons the score printed, clipped — enough to audit a row. */
    why: string[];
    /** Last price the screener measured. */
    px: number;
    /** The screener's EMA regime for the row (up/down/range) — the situation
     *  key the case book matches on. Absent on rows from before it shipped. */
    rg?: string;
    /** Signed % move IN `dir` from `px` to the close nearest at+4h / at+24h.
     *  undefined = not due or not graded yet; null = the tape could not be read. */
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

/** Age first, then bytes, oldest out. Pure. */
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

/** The head of a ranking, as candidate rows. Pure. */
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

/** A grading bar must open within this of the horizon, or the row grades
 *  null: a fetch window that starts after the horizon (the app was shut for
 *  days) must not grade a 24h call on a bar from day three. */
export const GRADE_BAR_TOLERANCE_MS = 2 * 60 * 60 * 1000;

/** When a horizon can be graded. The grading bar is the first 1h bar to OPEN at
 *  or after it, up to an hour later, and it needs another hour to close. Asked
 *  sooner, that bar is missing or half-finished, and the grade is final. */
const isGradeable = (row: CandidateRow, horizonMs: number, now: number): boolean => now >= row.at + horizonMs + 2 * 60 * 60 * 1000;

/** Signed % move in the candidate's direction from `px` to the first close at
 *  or after `targetMs`. null when no bar lands within the tolerance. Pure. */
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
    /** Score band label, e.g. "3-4". */
    band: string;
    n: number;
    /** Mean signed move at 4h / 24h, %; null when no graded row. */
    mean4h: number | null;
    mean24h: number | null;
    /** Share of graded rows that moved the named way at 24h. */
    hit24h: number | null;
}

export interface CandidateScorecard {
    scans: number;
    graded24h: number;
    buckets: CandidateBucket[];
    /** Does a higher score buy a better 24h move? 'thin' below the sample floor. */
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

/** Score bands vs graded outcomes. Pure. */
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

/** One plain paragraph for a model or a panel. Pure. */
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

/** Grade due rows oldest first, then scan when the clock says so. Every
 *  dependency is injected so the contracts drive it without a network. */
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
            // The tape read failed: leave the row ungraded, the next run retries.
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

/** The production wiring: the screener + bestSetups ranking, 1h klines for
 *  grading, and the autonomy switch. The screener and the autonomy switch load
 *  lazily so the pure half stays importable from the contracts. */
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
            // 1h bars covering scan → +24h (plus slack); a row older than the
            // window simply grades null rather than reading a wrong bar.
            const bars = await fetchKlines(symbol, '1h', 60);
            return bars.filter(b => b.time >= sinceMs).map(b => ({ time: b.time, close: b.close }));
        },
    }, user);
};
