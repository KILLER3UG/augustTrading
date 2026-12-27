/**
 * Remembers what kind of market each coin was in on each day, so August can say how long it has been ranging, for
 * example. Each analysis with fresh data adds to it.
 *
 * Prompts are built without waiting, so they read a copy in memory. `hydrateRegimeLedger` fills it when the app starts.
 */

import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { baseOf } from '../../utils/symbol';
import { phtDayKey } from '../../utils/timezone';

type LedgerRegime = 'trending' | 'ranging' | 'volatile' | 'compression';

interface RegimeDay {
    /** YYYY-MM-DD, a day in the trader's time zone (PHT). */
    date: string;
    /** Without the quote coin: BTC, not BTCUSDT. */
    coin: string;
    regime: LedgerRegime;
    source: 'hybrid' | 'inferred';
}

interface RegimeSummary {
    currentRegime: LedgerRegime | null;
    /** Days in a row, up to the last one seen, in `currentRegime`. */
    currentStreak: number;
    /** Percent of the days seen, per regime. */
    distribution: Partial<Record<LedgerRegime, number>>;
    /** How many days were seen. */
    samples: number;
}

const KEY_PREFIX = 'regime_ledger_v1_';
/** About 2 years for two coins. */
const MAX_ENTRIES = 1500;

const REGIMES: LedgerRegime[] = ['trending', 'ranging', 'volatile', 'compression'];

const keyFor = (username: string): string =>
    `${KEY_PREFIX}${(username || 'default').trim() || 'default'}`;

const normalizeLedgerCoin = (coin: string): string => baseOf(coin || '').trim();

const isLedgerRegime = (v: unknown): v is LedgerRegime =>
    typeof v === 'string' && (REGIMES as string[]).includes(v);

/** The analysis uses finer names, such as "strong_trend_up". Null when a name says nothing about the regime. */
const marketRegimeToLedger = (raw: string | undefined | null): LedgerRegime | null => {
    if (!raw) return null;
    const r = String(raw).toLowerCase();
    if (isLedgerRegime(r)) return r;
    if (r.includes('trend')) return 'trending';
    if (r.includes('volatil') || r.includes('chop')) return 'volatile';
    // ModelPerformanceService also reads "consolidating" as ranging.
    if (r.includes('rang') || r.includes('consolidat')) return 'ranging';
    if (r.includes('compress') || r.includes('squeeze')) return 'compression';
    return null;
};

let cache: RegimeDay[] = [];
let cacheUser: string | null = null;

export const hydrateRegimeLedger = async (username: string): Promise<void> => {
    try {
        const raw = await getPreferenceObject<RegimeDay[]>(keyFor(username));
        cache = Array.isArray(raw)
            ? raw.filter(e => e && typeof e.date === 'string' && typeof e.coin === 'string' && isLedgerRegime(e.regime))
            : [];
        cacheUser = username;
    } catch {
        cache = [];
        cacheUser = username;
    }
};

/** One entry per coin and day: a later one that day replaces it. A failed save is ignored, so the analysis goes on. */
export const recordRegimeDay = async (
    day: { date?: string; coin: string; regime: string; source?: 'hybrid' | 'inferred' },
    username: string,
): Promise<void> => {
    const coin = normalizeLedgerCoin(day.coin);
    if (!coin || !isLedgerRegime(day.regime)) return;
    const date = day.date || phtDayKey();
    try {
        const list = (await getPreferenceObject<RegimeDay[]>(keyFor(username))) ?? [];
        const kept = Array.isArray(list)
            ? list.filter(e => !(e.coin === coin && e.date === date))
            : [];
        kept.push({ date, coin, regime: day.regime, source: day.source ?? 'hybrid' });
        kept.sort((a, b) => a.date.localeCompare(b.date));
        await setPreferenceObject(keyFor(username), kept.slice(-MAX_ENTRIES));
        if (cacheUser === username) {
            cache = kept.slice().sort((a, b) => a.date.localeCompare(b.date)).slice(-MAX_ENTRIES);
        }
    } catch { /* best-effort */ }
};

/**
 * What the coin was doing that day, or up to `lookbackDays` earlier when that day was not seen. Null when nothing is
 * near enough, because an old regime says nothing about today.
 */
const regimeOnDay = (
    coin: string | undefined,
    dateKey: string,
    lookbackDays = 3,
): { regime: LedgerRegime; ageDays: number } | null => {
    const norm = normalizeLedgerCoin(coin || '');
    if (!norm || !dateKey) return null;
    const mine = cache
        .filter(e => e.coin === norm && e.date <= dateKey)
        .sort((a, b) => b.date.localeCompare(a.date));
    for (let age = 0; age <= lookbackDays; age++) {
        const wanted = shiftDays(dateKey, age);
        const hit = mine.find(e => e.date === wanted);
        if (hit) return { regime: hit.regime, ageDays: age };
    }
    return null;
};

/** Where a trade's regime came from, best source first. */
type RegimeSource = 'snapshot' | 'ledger' | 'analysis';

type ResolvedRegime =
    | { regime: LedgerRegime; source: RegimeSource; ledgerAgeDays?: number }
    | { regime: null; source: null };

const dayKeyOf = (timestamp: string | undefined): string => {
    if (!timestamp) return '';
    const ms = new Date(timestamp).getTime();
    return Number.isFinite(ms) ? phtDayKey(ms) : '';
};

export const resolveTradeRegime = (trade: {
    coin?: string;
    timestamp?: string;
    marketRegime?: string;
    analysis?: { coinName?: string; marketConditions?: { pattern?: string }; marketSnapshot?: unknown } | undefined;
}): ResolvedRegime => {
    const fromField = marketRegimeToLedger(trade.marketRegime);
    if (fromField) return { regime: fromField, source: 'snapshot' };

    // Some older trades have the snapshot but not the field.
    const snap = (trade.analysis?.marketSnapshot as { regime?: { regime?: string } } | undefined)?.regime?.regime;
    const fromSnap = marketRegimeToLedger(snap);
    if (fromSnap) return { regime: fromSnap, source: 'snapshot' };

    // A chat message has the coin only inside its analysis, a trade in the log has it in both.
    const hit = regimeOnDay(trade.coin || trade.analysis?.coinName, dayKeyOf(trade.timestamp));
    if (hit) return { regime: hit.regime, source: 'ledger', ledgerAgeDays: hit.ageDays };

    const fromText = marketRegimeToLedger(trade.analysis?.marketConditions?.pattern);
    if (fromText) return { regime: fromText, source: 'analysis' };

    return { regime: null, source: null };
};

const shiftDays = (isoDate: string, days: number): string => {
    // Counts in UTC, where every day has 24 hours.
    const d = new Date(`${isoDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - days);
    return phtDayKey(d.getTime());
};

/** The window ends at the coin's last seen day, not today. */
const getRegimeSummary = (coin: string, days = 90): RegimeSummary => {
    const empty: RegimeSummary = { currentRegime: null, currentStreak: 0, distribution: {}, samples: 0 };
    const norm = normalizeLedgerCoin(coin);
    if (!norm) return empty;
    const mine = cache.filter(e => e.coin === norm);
    if (mine.length === 0) return empty;
    const sorted = [...mine].sort((a, b) => a.date.localeCompare(b.date));
    const latest = sorted[sorted.length - 1];
    const cutoff = shiftDays(latest.date, days);
    const windowed = sorted.filter(e => e.date >= cutoff);

    const distribution: Partial<Record<LedgerRegime, number>> = {};
    for (const r of REGIMES) {
        const n = windowed.filter(e => e.regime === r).length;
        if (n > 0) distribution[r] = Math.round((n / windowed.length) * 100);
    }

    // A day that was not seen ends the streak.
    const byDate = new Map(windowed.map(e => [e.date, e]));
    let streak = 0;
    let cursor = latest.date;
    while (byDate.get(cursor)?.regime === latest.regime) {
        streak += 1;
        cursor = shiftDays(cursor, 1);
    }

    return { currentRegime: latest.regime, currentStreak: streak, distribution, samples: windowed.length };
};

/** Empty when nothing is known about the coin. */
export const regimeSummaryBlock = (coin: string | undefined, days = 90, max = 150): string => {
    if (!coin) return '';
    const s = getRegimeSummary(coin, days);
    if (!s.currentRegime || s.samples === 0) return '';
    const mix = Object.entries(s.distribution)
        .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
        .map(([r, pct]) => `${r} ${pct}%`)
        .join(' / ');
    const line = `REGIME LEDGER (${normalizeLedgerCoin(coin)}, last ${days}d, ${s.samples} observed days): ${s.currentRegime} now (day ${s.currentStreak} of this stretch) · mix: ${mix}`;
    return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};
