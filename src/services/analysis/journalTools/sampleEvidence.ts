/** How much a set of trades proves: how many were really separate, and whether luck alone explains the result. */


/** From the signal to its result, in milliseconds. */
export interface SignalWindow {
    emittedAt: number;
    resolvedAt: number;
}

/** Trades open at the same time rode the same move, so six on one Bitcoin jump count as one. Each is weighted by how
 *  many it overlapped, itself included. */
export const computeNEffective = (
    windows: Array<{ emittedAt: number; resolvedAt: number }>,
): { rawN: number; nEffective: number } => {
    const rawN = windows.length;
    const isValid = (w: { emittedAt: number; resolvedAt: number } | undefined): boolean =>
        Boolean(w) && Number.isFinite(w!.emittedAt) && Number.isFinite(w!.resolvedAt) && w!.resolvedAt >= w!.emittedAt;
    let nEffective = 0;
    for (let i = 0; i < rawN; i++) {
        const a = windows[i];
        if (!isValid(a)) continue;
        let concurrent = 1;
        for (let j = 0; j < rawN; j++) {
            if (j === i) continue;
            const b = windows[j];
            if (!isValid(b)) continue;
            const overlap = Math.min(a.resolvedAt, b.resolvedAt) - Math.max(a.emittedAt, b.emittedAt);
            const zeroDur = a.emittedAt === a.resolvedAt || b.emittedAt === b.resolvedAt;
            if (zeroDur ? overlap >= 0 : overlap > 0) concurrent += 1;
        }
        nEffective += 1 / concurrent;
    }
    return { rawN, nEffective: Math.round(nEffective * 100) / 100 };
};

export interface EntrySignificance {
    available: boolean;
    reason?: string;
    entries: number;
    /** The number of separate trades that the test went by. */
    nEffective?: number;
    observedMeanR: number;
    pValue: number | null;
    iterations: number;
    meanBlockLength: number;
}

/** How likely random timing gives a mean result this good. The trades are shuffled in blocks, so winning and losing
 *  streaks survive. Under ten separate trades it refuses to say. */
export const stationaryBootstrapPValue = (
    entryReturns: number[],
    options: { iterations?: number; meanBlockLength?: number; seed?: number; nEffective?: number } = {},
): EntrySignificance => {
    const iterations = options.iterations ?? 2000;
    const entries = entryReturns.filter(r => Number.isFinite(r));
    const nEffective = Math.min(entries.length, options.nEffective ?? entries.length);
    const scaledBlock = Math.max(1, Math.min(Math.round(Math.cbrt(entries.length)), Math.floor(entries.length / 3)));
    const meanBlockLength = Math.max(1, Math.min(options.meanBlockLength ?? scaledBlock, Math.floor(entries.length / 3) || 1));
    const entries_base: Omit<EntrySignificance, 'available'> = {
        entries: entries.length,
        nEffective,
        observedMeanR: entries.length ? entries.reduce((s, x) => s + x, 0) / entries.length : 0,
        pValue: null,
        iterations,
        meanBlockLength,
    };
    const base: EntrySignificance = { available: false, ...entries_base };
    if (entries.length < 10 || nEffective < 10) {
        return { ...base, reason: `sample too thin: nEffective ${nEffective} (need >= 10) — no significance p-value is quoted` };
    }
    const observed = base.observedMeanR;
    const detrended = entries.map(r => r - observed);
    let seed = options.seed ?? 2000;
    const rng = (): number => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const n = detrended.length;
    let exceed = 0;
    for (let b = 0; b < iterations; b++) {
        let sum = 0;
        let count = 0;
        let pos = Math.floor(rng() * n);
        while (count < n) {
            sum += detrended[pos % n];
            count += 1;
            let block = 1;
            while (block < n && rng() > 1 / meanBlockLength) {
                block += 1;
                pos += 1;
            }
            pos += 1;
        }
        if (sum / n >= observed) exceed += 1;
    }
    const bootP = (exceed + 1) / (iterations + 1);
    // Blocks of a short, regular series all look alike, which makes luck seem impossible. Up to 20 trades every
    // combination of flipped signs can be counted, and the larger of the two answers is given.
    let exactP: number | null = null;
    if (n <= 20) {
        const signs = new Array<number>(n).fill(1);
        let sum = entries.reduce((s, x) => s + x, 0);
        const total = sum;
        const tol = 1e-9 * (1 + Math.abs(total));
        let exactExceed = sum >= total - tol ? 1 : 0;
        for (let g = 1; g < (1 << n); g++) {
            const bit = g & -g;
            const i = Math.round(Math.log2(bit));
            signs[i] = -signs[i];
            sum += 2 * signs[i] * entries[i];
            if (sum >= total - tol) exactExceed += 1;
        }
        exactP = exactExceed / (1 << n);
    }
    const pValue = exactP === null ? bootP : Math.max(bootP, exactP);
    return { ...base, available: true, pValue: Math.round(pValue * 10000) / 10000 };
};
