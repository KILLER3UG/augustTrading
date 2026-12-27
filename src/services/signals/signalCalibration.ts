/**
 * Checks two things about the graded signals: whether a higher conviction has really meant a better result, and how far the
 * real prices were from the assumed ones. Both say nothing until there are enough signals, and neither blocks a signal.
 */

import type { SignalRow } from '../../types/signal';

/** With fewer signals that have a conviction, there is no answer. */
export const MIN_CALIBRATION_SAMPLE = 10;
/** From this correlation up the answer is positive, or inverse when it is negative. Below it, flat. */
export const CALIBRATION_IC_THRESHOLD = 0.2;

const rankOf = (values: readonly number[]): number[] => {
    const indexed = values.map((value, index) => ({ value, index }));
    indexed.sort((a, b) => a.value - b.value);
    const ranks = new Array<number>(values.length);
    for (let i = 0; i < indexed.length; i += 1) {
        // Equal values share their average rank.
        let j = i;
        while (j + 1 < indexed.length && indexed[j + 1].value === indexed[i].value) j += 1;
        const mean = (i + j) / 2 + 1;
        for (let k = i; k <= j; k += 1) ranks[indexed[k].index] = mean;
        i = j;
    }
    return ranks;
};

/** The Spearman rank correlation. Null with fewer than 2 pairs, or when all values on one side are equal. */
export const spearmanRankIC = (pairs: readonly { x: number; y: number }[]): number | null => {
    if (pairs.length < 2) return null;
    const rx = rankOf(pairs.map(p => p.x));
    const ry = rankOf(pairs.map(p => p.y));
    const mx = rx.reduce((a, b) => a + b, 0) / rx.length;
    const my = ry.reduce((a, b) => a + b, 0) / ry.length;
    let cov = 0;
    let vx = 0;
    let vy = 0;
    for (let i = 0; i < rx.length; i += 1) {
        cov += (rx[i] - mx) * (ry[i] - my);
        vx += (rx[i] - mx) ** 2;
        vy += (ry[i] - my) ** 2;
    }
    if (vx === 0 || vy === 0) return null;
    return cov / Math.sqrt(vx * vy);
};

export interface CalibrationVerdict {
    /** Entered signals with a conviction and a result. */
    n: number;
    rankIC: number | null;
    verdict: 'insufficient' | 'positive' | 'flat' | 'inverse';
}

export const calibrationVerdict = (rows: readonly SignalRow[]): CalibrationVerdict => {
    const pairs = rows
        .filter(r => (r.status === 'won' || r.status === 'lost' || r.status === 'expired'))
        .map(r => ({ x: r.signal.conviction, y: r.resolution?.outcomeR }))
        .filter((p): p is { x: number; y: number } =>
            typeof p.x === 'number' && Number.isFinite(p.x)
            && typeof p.y === 'number' && Number.isFinite(p.y));
    const ic = spearmanRankIC(pairs);
    if (pairs.length < MIN_CALIBRATION_SAMPLE || ic === null) {
        return { n: pairs.length, rankIC: ic, verdict: 'insufficient' };
    }
    return {
        n: pairs.length,
        rankIC: ic,
        verdict: ic >= CALIBRATION_IC_THRESHOLD ? 'positive'
            : ic <= -CALIBRATION_IC_THRESHOLD ? 'inverse'
                : 'flat',
    };
};

export interface FillRealism {
    /** Entered signals with a measured entry. */
    n: number;
    /** The average distance in R between the assumed entry and the open of the bar that reached it. */
    meanAbsEntryR: number | null;
    /** The same for the exit. */
    meanAbsExitR: number | null;
}

export const fillRealismSummary = (rows: readonly SignalRow[]): FillRealism => {
    const fills = rows.filter(r => r.status === 'won' || r.status === 'lost' || r.status === 'expired');
    const entries = fills
        .map(r => r.resolution?.entryOpenR)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const exits = fills
        .map(r => r.resolution?.exitOpenR)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const meanAbs = (xs: readonly number[]): number | null =>
        xs.length === 0 ? null : xs.reduce((a, b) => a + Math.abs(b), 0) / xs.length;
    return {
        n: entries.length,
        meanAbsEntryR: meanAbs(entries),
        meanAbsExitR: meanAbs(exits),
    };
};

const meanOf = (xs: readonly number[]): number | null =>
    xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length;

const medianOf = (xs: readonly number[]): number | null => {
    if (xs.length === 0) return null;
    const sorted = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export interface ExcursionSummary {
    /** Entered signals with a measured best and worst point. */
    n: number;
    meanMfeR: number | null;
    medianMfeR: number | null;
    meanMaeR: number | null;
    medianMaeR: number | null;
}

export const excursionSummary = (rows: readonly SignalRow[]): ExcursionSummary => {
    const fills = rows.filter(r => r.status === 'won' || r.status === 'lost' || r.status === 'expired');
    const mfes = fills
        .map(r => r.resolution?.mfeR)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const maes = fills
        .map(r => r.resolution?.maeR)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    return {
        n: Math.min(mfes.length, maes.length),
        meanMfeR: meanOf(mfes),
        medianMfeR: medianOf(mfes),
        meanMaeR: meanOf(maes),
        medianMaeR: medianOf(maes),
    };
};

export type TriStateTag = 'yes' | 'no' | 'unknown';

export interface SignalCalibrationBucket {
    key: string;
    skillSlug: string;
    marketRegime: string;
    htfAligned: TriStateTag;
    hadUserDrawings: TriStateTag;
    fills: number;
    wins: number;
    losses: number;
    expired: number;
    hitRate: number | null;
    expectancyR: number | null;
    meanMfeR: number | null;
    medianMfeR: number | null;
    meanMaeR: number | null;
    medianMaeR: number | null;
}

const triState = (value: boolean | undefined): TriStateTag =>
    value === true ? 'yes' : value === false ? 'no' : 'unknown';

/** Results by playbook, market regime, trend agreement and whether the trader had drawings on the chart. */
export const calibrateByDimensions = (rows: readonly SignalRow[]): SignalCalibrationBucket[] => {
    const fills = rows.filter(r => r.status === 'won' || r.status === 'lost' || r.status === 'expired');
    const groups = new Map<string, {
        skillSlug: string;
        marketRegime: string;
        htfAligned: TriStateTag;
        hadUserDrawings: TriStateTag;
        rows: SignalRow[];
    }>();

    for (const row of fills) {
        const skillSlug = (row.signal.skillSlug ?? '').trim() || 'untagged';
        const marketRegime = (row.signal.marketRegime ?? '').trim() || 'unknown';
        const htfAligned = triState(row.signal.htfAligned);
        const hadUserDrawings = triState(row.signal.hadUserDrawings);
        const key = `${skillSlug}|${marketRegime}|${htfAligned}|${hadUserDrawings}`;
        let group = groups.get(key);
        if (!group) {
            group = { skillSlug, marketRegime, htfAligned, hadUserDrawings, rows: [] };
            groups.set(key, group);
        }
        group.rows.push(row);
    }

    const buckets: SignalCalibrationBucket[] = [];
    for (const [key, g] of groups.entries()) {
        const wins = g.rows.filter(r => r.status === 'won').length;
        const losses = g.rows.filter(r => r.status === 'lost').length;
        const expired = g.rows.filter(r => r.status === 'expired').length;
        const rs = g.rows
            .map(r => r.resolution?.outcomeR)
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        const exc = excursionSummary(g.rows);
        buckets.push({
            key,
            skillSlug: g.skillSlug,
            marketRegime: g.marketRegime,
            htfAligned: g.htfAligned,
            hadUserDrawings: g.hadUserDrawings,
            fills: g.rows.length,
            wins,
            losses,
            expired,
            hitRate: g.rows.length > 0 ? wins / g.rows.length : null,
            expectancyR: meanOf(rs),
            meanMfeR: exc.meanMfeR,
            medianMfeR: exc.medianMfeR,
            meanMaeR: exc.meanMaeR,
            medianMaeR: exc.medianMaeR,
        });
    }

    return buckets.sort((a, b) => (b.fills - a.fills) || a.key.localeCompare(b.key));
};

