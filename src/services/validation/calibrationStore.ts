/** How often trades won at each confidence level, from the last 90 days. Also counted per coin, pattern and so on. */
import type {
    ConfidenceCalibration, ConfidenceCalibrationStats, GranularCalibration, GranularCalibrationEntry, TradingSession,
} from '../../types';
import { getEffectiveSessions } from '../infrastructure/SessionService';

const MAX_AGE_MS = 90 * 24 * 3_600_000;
/** With fewer trades than this, a win rate would be luck. */
const MIN_TRADES = 10;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const emptyCalibration = (): ConfidenceCalibration => ({
    high: { wins: 0, losses: 0, total: 0 },
    medium: { wins: 0, losses: 0, total: 0 },
    low: { wins: 0, losses: 0, total: 0 },
    avoid: { wins: 0, losses: 0, total: 0 },
    lastUpdated: new Date().toISOString(),
});

/** Percent, or null with too few trades. */
export const highConfidenceWinRate = ({ high }: ConfidenceCalibration): number | null =>
    high.total < MIN_TRADES ? null : Math.round((high.wins / high.total) * 100);

/** London from its open to the New York open, `overlap` until London closes, then New York. The rest is Asian. */
export const detectTradingSession = (timestamp?: string): TradingSession => {
    const date = timestamp ? new Date(timestamp) : new Date();
    if (Number.isNaN(date.getTime())) return 'asian';
    const hour = date.getUTCHours();
    const { london, new_york: newYork } = getEffectiveSessions(date);
    if (hour >= newYork.start && hour < london.end) return 'overlap';
    if (hour >= london.start && hour < newYork.start) return 'london';
    if (hour >= london.end && hour < newYork.end) return 'new_york';
    return 'asian';
};

/** Drops old entries, and those whose date can't be read. */
const keepRecent = <T extends { timestamp: string }>(entries: T[]): T[] =>
    entries.filter(e => Date.parse(e.timestamp) >= Date.now() - MAX_AGE_MS);

const countBy = <T extends { outcome: 'WIN' | 'LOSS' }>(
    entries: T[], keyOf: (entry: T) => string | undefined,
): Record<string, ConfidenceCalibrationStats> => {
    const counts: Record<string, ConfidenceCalibrationStats> = {};
    for (const entry of entries) {
        const key = keyOf(entry);
        if (!key) continue;
        const stats = counts[key] ??= { wins: 0, losses: 0, total: 0 };
        stats.total += 1;
        if (entry.outcome === 'WIN') stats.wins += 1;
        else stats.losses += 1;
    }
    return counts;
};

const countGranular = (entries: GranularCalibrationEntry[]): GranularCalibration => ({
    byCoin: countBy(entries, e => e.coin),
    byPattern: countBy(entries, e => e.pattern),
    byTimeframe: countBy(entries, e => e.timeframe),
    byRegime: countBy(entries, e => e.regime),
    byProvider: countBy(entries, e => e.provider),
    bySession: countBy(entries, e => e.session || detectTradingSession(e.timestamp)),
    byDayOfWeek: countBy(entries, e => DAYS[new Date(e.timestamp).getUTCDay()]),
});

/** Counts again from the entries that are left, so a trade stops counting everywhere once it is too old. */
export const addCalibrationEntry = (
    current: ConfidenceCalibration, entry: GranularCalibrationEntry,
): ConfidenceCalibration => {
    const { confidence, outcome } = entry;
    const level = confidence.toLowerCase() as 'high' | 'medium' | 'low' | 'avoid';
    const now = new Date().toISOString();
    const entries = keepRecent([...(current.entries || []), { timestamp: now, confidence, outcome }]);
    const granularEntries = keepRecent([...(current.granularEntries || []), entry]);
    return {
        ...current,
        // Only this level: saved records from before 'entries' existed hold the other counts and nothing else.
        [level]: countBy(entries, e => e.confidence?.toLowerCase())[level],
        entries,
        granular: countGranular(granularEntries),
        granularEntries,
        lastUpdated: now,
    };
};
