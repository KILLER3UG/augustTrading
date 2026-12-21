/**
 * marketReadCache — the short-lived (5m TTL), zero-network memory of market reads
 * a tool already computed: regime per symbol and timeframe, spot-vs-perp flow,
 * and the setup-replay base rate. Writers record; scoped rules and the paper
 * broker read. A leaf, so both of those can read it without importing each other.
 */

import type { SpotVsPerpRegime } from '../market/spotVsPerpCore';
import type { ProposalReplayBaseRateInput } from './proposalConflictSensorCore';

export type CachedRegimeTf = '15m' | '1h' | '4h';

const cachedRegimeBySymbol = new Map<string, { regime: string; atMs: number }>();
const cachedRegimeBySymbolTf = new Map<string, Partial<Record<CachedRegimeTf, { regime: string; atMs: number }>>>();
const cachedSpotVsPerpBySymbol = new Map<string, { regime: SpotVsPerpRegime; atMs: number }>();
const cachedReplayStatsBySymbol = new Map<string, { stats: ProposalReplayBaseRateInput; atMs: number }>();
const REGIME_CACHE_TTL_MS = 5 * 60_000;

export const normalizeCachedTf = (raw?: string | null): CachedRegimeTf | null => {
    const tf = (raw ?? '').trim().toLowerCase();
    return tf === '15m' || tf === '1h' || tf === '4h' ? tf : null;
};

/** Record an already-computed regime read for a symbol (and optional TF, zero network). */
export const recordCachedRegime = (
    symbol: string,
    regime: string,
    tfOrAtMs?: string | number,
    atMsArg?: number,
): void => {
    const key = symbol.trim().toUpperCase();
    const cleanRegime = regime.trim();
    if (!key || !cleanRegime) return;
    const tf = typeof tfOrAtMs === 'string' ? normalizeCachedTf(tfOrAtMs) : null;
    const atMs = typeof tfOrAtMs === 'number' ? tfOrAtMs : (atMsArg ?? Date.now());
    cachedRegimeBySymbol.set(key, { regime: cleanRegime, atMs });
    if (tf) {
        const prev = cachedRegimeBySymbolTf.get(key) ?? {};
        cachedRegimeBySymbolTf.set(key, { ...prev, [tf]: { regime: cleanRegime, atMs } });
    }
};

export const getCachedRegime = (symbol: string, nowMs = Date.now()): string | null => {
    const key = symbol.trim().toUpperCase();
    const hit = key ? cachedRegimeBySymbol.get(key) : undefined;
    if (!hit) return null;
    if (nowMs - hit.atMs > REGIME_CACHE_TTL_MS) return null;
    return hit.regime;
};

export const getCachedRegimesByTf = (
    symbol: string,
    nowMs = Date.now(),
): Partial<Record<CachedRegimeTf, string>> => {
    const key = symbol.trim().toUpperCase();
    const bucket = key ? cachedRegimeBySymbolTf.get(key) : undefined;
    if (!bucket) return {};
    const out: Partial<Record<CachedRegimeTf, string>> = {};
    for (const tf of ['15m', '1h', '4h'] as const) {
        const entry = bucket[tf];
        if (entry && nowMs - entry.atMs <= REGIME_CACHE_TTL_MS) {
            out[tf] = entry.regime;
        }
    }
    return out;
};

/** Record an already-computed `spot_vs_perp` flow regime (5m TTL, zero network). */
export const recordCachedSpotVsPerp = (
    symbol: string,
    regime: SpotVsPerpRegime | 'unavailable',
    atMs = Date.now(),
): void => {
    const key = symbol.trim().toUpperCase();
    if (!key || !regime || regime === 'unavailable') return;
    cachedSpotVsPerpBySymbol.set(key, { regime, atMs });
};

export const getCachedSpotVsPerp = (
    symbol: string,
    nowMs = Date.now(),
): SpotVsPerpRegime | null => {
    const key = symbol.trim().toUpperCase();
    const hit = key ? cachedSpotVsPerpBySymbol.get(key) : undefined;
    if (!hit) return null;
    if (nowMs - hit.atMs > REGIME_CACHE_TTL_MS) return null;
    return hit.regime;
};

/** Record an already-computed `setup_replay` base-rate summary (5m TTL, zero network). */
export const recordCachedReplayStats = (
    symbol: string,
    stats: ProposalReplayBaseRateInput,
    atMs = Date.now(),
): void => {
    const key = symbol.trim().toUpperCase();
    if (!key || !Number.isFinite(stats.sampleCount) || stats.sampleCount <= 0) return;
    cachedReplayStatsBySymbol.set(key, { stats, atMs });
};

export const getCachedReplayStats = (
    symbol: string,
    nowMs = Date.now(),
): ProposalReplayBaseRateInput | null => {
    const key = symbol.trim().toUpperCase();
    const hit = key ? cachedReplayStatsBySymbol.get(key) : undefined;
    if (!hit) return null;
    if (nowMs - hit.atMs > REGIME_CACHE_TTL_MS) return null;
    return hit.stats;
};

export const clearCachedRegimesForTests = (): void => {
    cachedRegimeBySymbol.clear();
    cachedRegimeBySymbolTf.clear();
    cachedSpotVsPerpBySymbol.clear();
    cachedReplayStatsBySymbol.clear();
};
