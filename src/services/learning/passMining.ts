/**
 * Finds out what became of the trades the trader skipped, so the journal can show if skipping them was right.
 *
 * It looks up the candles after the skip and checks what the skipped plan hit first. The stop means a correct pass,
 * the target a missed opportunity, and neither means it is checked again later. The result is only a number in the
 * journal: August must not learn from it to take more trades.
 */

import type { LoggedTrade } from '../../types';
import { TradeOutcome } from '../../types/enums';
import { getPreferenceArray, setPreferenceObject } from '../infrastructure/PreferencesService';
import { scanTradeOutcome, resolveOutcomeFromScan } from '../backtesting/outcomeEngine';
import { parsePrice } from '../../utils/parsePrice';
import { nearestTargetPrice } from '../../utils/riskReward';
import type { Kline } from '../../types/message';

/** A failed request does not count. */
export const PASS_MINING_MAX_FETCHES_PER_SWEEP = 5;
/** Older skips would need more candles than one request brings. */
const PASS_MINING_LOOKBACK_DAYS = 30;
/** About 12 days of candles. */
const PASS_KLINE_INTERVAL = '1h';
const PASS_KLINE_LIMIT = 300;

export type PassResolution = 'CORRECT_PASS' | 'MISSED_OPPORTUNITY' | 'OPEN' | 'NO_PLAN';

export interface PassRecord {
    /** The id of the skipped trade. */
    tradeId: string;
    coin?: string;
    direction?: string;
    family?: string;
    regime?: string;
    skipReason: string;
    skippedAt: string;
    resolution: PassResolution;
    resolvedAt: string;
}

const KEY_PREFIX = 'pass_mining_v1_';
const MAX_RECORDS = 300;

const keyFor = (username: string): string =>
    `${KEY_PREFIX}${(username || 'default').trim() || 'default'}`;

const RESOLUTIONS: readonly PassResolution[] = ['CORRECT_PASS', 'MISSED_OPPORTUNITY', 'OPEN', 'NO_PLAN'];

const isPassRecord = (item: unknown): item is PassRecord => {
    const r = item as Partial<PassRecord> | null;
    return !!r && typeof r === 'object'
        && typeof r.tradeId === 'string'
        && typeof r.resolution === 'string'
        && RESOLUTIONS.includes(r.resolution as PassResolution);
};

export const loadPassRecords = async (username: string): Promise<PassRecord[]> =>
    getPreferenceArray<PassRecord>(keyFor(username), isPassRecord);

const savePassRecords = async (username: string, recs: PassRecord[]): Promise<void> =>
    setPreferenceObject(keyFor(username), recs.slice(-MAX_RECORDS));

/** Uses the same fill rules as the backtests: the entry has to be touched first, then the first level hit decides. */
export const resolvePassOutcome = (
    klines: Kline[],
    skippedAtMs: number,
    entry: number,
    stopLoss: number,
    takeProfit: number,
    isLong: boolean,
): PassResolution => {
    if (!Number.isFinite(entry) || !Number.isFinite(stopLoss) || !Number.isFinite(takeProfit)
        || entry <= 0 || stopLoss <= 0 || takeProfit <= 0) return 'NO_PLAN';
    const after = klines.filter(k => k.time >= skippedAtMs);
    if (after.length === 0) return 'OPEN';
    const scan = scanTradeOutcome(after, entry, stopLoss, [takeProfit], isLong);
    if (!scan.entryTriggered) return 'OPEN';
    const res = resolveOutcomeFromScan(scan);
    if (res.outcome === 'WIN') return 'MISSED_OPPORTUNITY';
    if (res.outcome === 'LOSS') return 'CORRECT_PASS';
    return 'OPEN';
};

export const missedOpportunityCount = (records: PassRecord[]): number =>
    records.filter(r => r.resolution === 'MISSED_OPPORTUNITY').length;

export const correctPassCount = (records: PassRecord[]): number =>
    records.filter(r => r.resolution === 'CORRECT_PASS').length;

/** Null when the plan has no entry, stop or target, or has one on the wrong side of the entry. */
const planOf = (t: LoggedTrade): { entry: number; sl: number; tp: number; isLong: boolean } | null => {
    const a = t.analysis;
    if (!a) return null;
    const num = (v: unknown): number => parsePrice(String(v ?? '')) || 0;
    const entry = num(a.entryPoints?.[0]?.price) || num(t.correctedEntry);
    const sl = num(a.stopLoss);
    // The nearest target is the one the trader saw. A far one may never fill, and the skip would look right.
    const tp = nearestTargetPrice(entry || 0, (a.takeProfit ?? []).map(t => num(t?.price)));
    const isLong = a.direction === 'Long';
    if (!entry || !sl || !tp) return null;
    if (isLong && !(sl < entry && tp > entry)) return null;
    if (!isLong && !(sl > entry && tp < entry)) return null;
    return { entry, sl, tp, isLong };
};

export interface PassMiningSweepResult {
    resolved: number;
    correctPasses: number;
    missed: number;
}

/** Checks a few recent skips and saves what became of them. Each one is looked up again until it has an answer. */
export const runPassMiningSweep = async (
    trades: LoggedTrade[],
    username: string,
    fetchKlines: (symbol: string, interval: string, limit: number) => Promise<Kline[]>,
): Promise<PassMiningSweepResult> => {
    const result: PassMiningSweepResult = { resolved: 0, correctPasses: 0, missed: 0 };
    const records = await loadPassRecords(username);
    const known = new Map(records.map(r => [r.tradeId, r]));

    const cutoff = Date.now() - PASS_MINING_LOOKBACK_DAYS * 86_400_000;
    const candidates = trades.filter(t => {
        if (t.outcome !== TradeOutcome.SKIPPED) return false;
        if (!t.skipReason || !t.skipReason.trim()) return false;
        const ts = Date.parse(t.timestamp || '');
        if (!Number.isFinite(ts) || ts < cutoff) return false;
        const existing = known.get(t.id);
        if (existing && existing.resolution !== 'OPEN') return false;
        return planOf(t) !== null;
    });

    let fetches = 0;
    for (const t of candidates) {
        if (fetches >= PASS_MINING_MAX_FETCHES_PER_SWEEP) break;
        const plan = planOf(t);
        if (!plan) continue;
        const skippedAt = Date.parse(t.timestamp || '');
        let resolution: PassResolution;
        try {
            const symbol = (t.analysis?.coinName || '').toUpperCase();
            const klines = await fetchKlines(symbol.endsWith('USDT') ? symbol : `${symbol}USDT`, PASS_KLINE_INTERVAL, PASS_KLINE_LIMIT);
            fetches += 1;
            resolution = resolvePassOutcome(klines, skippedAt, plan.entry, plan.sl, plan.tp, plan.isLong);
        } catch {
            continue; // network failure — retry on a later sweep
        }
        const rec: PassRecord = {
            tradeId: t.id,
            coin: t.analysis?.coinName,
            direction: t.analysis?.direction === 'Long' || t.analysis?.direction === 'Short'
                ? t.analysis.direction : undefined,
            family: t.analysis?.detectedPatternFamily,
            regime: t.marketRegime,
            skipReason: t.skipReason!.trim(),
            skippedAt: t.timestamp,
            resolution,
            resolvedAt: new Date().toISOString(),
        };
        const idx = records.findIndex(r => r.tradeId === t.id);
        if (idx >= 0) records.splice(idx, 1);
        records.push(rec);
        known.set(t.id, rec);
        if (resolution !== 'OPEN') {
            result.resolved += 1;
            if (resolution === 'CORRECT_PASS') result.correctPasses += 1;
            if (resolution === 'MISSED_OPPORTUNITY') result.missed += 1;
        }
    }

    await savePassRecords(username, records);
    return result;
};
