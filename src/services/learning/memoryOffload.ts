/**
 * Keeps the notebook files about each coin up to date, without a model. It runs after a trade closes, after signals are
 * resolved, and once after each trading day, when it also writes a short diary entry per coin traded that day.
 *
 * Paper trades are left out: what is written here describes the real market.
 */

import { LoggedTrade, TradeOutcome } from '../../types';
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { readSignals } from '../signals/signalLedger';
import { baseOf } from '../../utils/symbol';
import { appendDiaryNote } from './notebook/tradeDiary';
import { syncRecurringMistakes } from './notebook/tradeLessons';
import {
    collectMarketSchemaFacts,
    learnedSchemaTraps,
    syncMarketSchema,
} from './MarketSchemaService';
import { currentSessionDateKey } from '../trade/sessionPlan';

const KEY_PREFIX = 'memory_offload_v1_';

/** Often enough. Switching windows back and forth must not start it each time. */
export const OFFLOAD_INTERVAL_MS = 15 * 60_000;
/** The rest wait for the next run. */
export const OFFLOAD_MAX_COINS = 6;

export interface MemoryOffloadState {
    lastPassAt: string;
    /** Signals resolved up to this time (ms) are done. */
    lastSignalResolutionAt: number;
    /** The last day (UTC) that was summed up. */
    lastSessionKey: string;
}

const emptyState = (): MemoryOffloadState => ({
    lastPassAt: new Date(0).toISOString(),
    lastSignalResolutionAt: 0,
    lastSessionKey: '',
});

const keyFor = (username: string): string => `${KEY_PREFIX}${username}`;

const loadState = async (username: string): Promise<MemoryOffloadState> => {
    try {
        const s = await getPreferenceObject<MemoryOffloadState>(keyFor(username));
        return s && typeof s.lastPassAt === 'string' ? { ...emptyState(), ...s } : emptyState();
    } catch {
        return emptyState();
    }
};

const saveState = async (username: string, state: MemoryOffloadState): Promise<void> => {
    await setPreferenceObject(keyFor(username), state);
};

/** The files are named after the pair, such as BTCUSDT.md. */
const canonicalCoin = (coin: string): string => {
    const clean = (coin || '').replace(/[^A-Za-z0-9_-]/g, '').toUpperCase();
    if (!clean) return '';
    return clean.endsWith('USDT') ? clean : `${clean}USDT`;
};

/** Updates a coin's file. False when that failed, so the caller tries the same signals again later. */
const refreshCoinSchema = async (coin: string, trades: LoggedTrade[], username: string): Promise<boolean> => {
    const canonical = canonicalCoin(coin);
    if (!canonical) return false;
    try {
        const facts = await collectMarketSchemaFacts(canonical);
        facts.traps = learnedSchemaTraps(canonical, trades);
        await syncMarketSchema(canonical, facts, username);
        return true;
    } catch (e) {
        console.warn('[MemoryOffload] schema refresh failed for', canonical, e instanceof Error ? e.message : e);
        return false;
    }
};

/** Called when a trade closes, after its diary entry is written. */
export const offloadOnTradeResolution = async (
    trade: LoggedTrade,
    allTrades: LoggedTrade[],
    username: string,
): Promise<void> => {
    if (!username) return;
    if (trade.simulated === true) return;
    if (trade.outcome !== TradeOutcome.WIN && trade.outcome !== TradeOutcome.LOSS) return;
    const coin = trade.analysis?.coinName;
    if (typeof coin !== 'string' || !coin) return;
    await refreshCoinSchema(coin, allTrades, username);
};

/** The day (UTC) the result became known. */
const resolutionSessionKey = (t: LoggedTrade): string => {
    const iso = t.outcomeResolvedAt ?? t.timestamp ?? '';
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? currentSessionDateKey(ms) : '';
};

/** The diary entry about one coin's day. A new chat reads it to know how the last day went. */
export const buildSessionDigestBody = (
    coin: string,
    sessionKey: string,
    sessionTrades: LoggedTrade[],
): string => {
    const real = sessionTrades.filter(t => t.simulated !== true
        && (t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS));
    const wins = real.filter(t => t.outcome === TradeOutcome.WIN).length;
    const losses = real.length - wins;
    // The lesson of the first losing trade that has one.
    let lesson = '';
    for (const t of real) {
        if (t.outcome !== TradeOutcome.LOSS) continue;
        const pm = t.postMortem ?? '';
        const m = pm.match(/(?:lesson|takeaway)\s*[:\-–]\s*([^\n]{10,})/i);
        if (m) { lesson = m[1].replace(/[*_]/g, '').trim().slice(0, 160); break; }
    }
    const lines = [
        `${sessionKey} · session digest · ${coin} · ${real.length} real trade${real.length === 1 ? '' : 's'} (${wins}W/${losses}L)`,
        `What I learned: ${lesson || 'no single lesson named — the rows behind this entry carry the detail'}`,
    ];
    return lines.join('\n');
};

/** Null when it is not time yet, or nothing was done. */
export const runMemoryOffloadIfDue = async (
    username: string,
    trades: LoggedTrade[] = [],
    now: number = Date.now(),
): Promise<{ signalCoins: number; sessionKey: string | null; digestCoins: number } | null> => {
    if (!username) return null;
    const state = await loadState(username);
    const last = Date.parse(state.lastPassAt);
    if (Number.isFinite(last) && now - last < OFFLOAD_INTERVAL_MS) return null;
    state.lastPassAt = new Date(now).toISOString();

    const out = { signalCoins: 0, sessionKey: null as string | null, digestCoins: 0 };
    /**
     * Coins to update, with the time of their oldest open signal. The oldest go first, or a coin that keeps waiting
     * would block `lastSignalResolutionAt` for good.
     */
    const touched = new Map<string, number>();
    const pendingByCoin = new Map<string, number[]>();

    // 1. Signals resolved since the last run. They count as done only after the file is written.
    try {
        const rows = readSignals(username);
        for (const row of rows) {
            const r = row.resolution;
            if (!r || r.at <= state.lastSignalResolutionAt) continue;
            const coin = canonicalCoin(row.signal.coin);
            if (!coin) continue;
            touched.set(coin, Math.min(touched.get(coin) ?? Infinity, r.at));
            pendingByCoin.set(coin, [...(pendingByCoin.get(coin) ?? []), r.at]);
        }
    } catch (e) {
        console.warn('[MemoryOffload] signal fold failed:', e instanceof Error ? e.message : e);
    }

    // 2. A new day (UTC) has begun since the last diary entries.
    const todayKey = currentSessionDateKey(now);
    const closingKey = state.lastSessionKey && state.lastSessionKey < todayKey ? state.lastSessionKey : null;
    if (closingKey) {
        out.sessionKey = closingKey;
        const byCoin = new Map<string, LoggedTrade[]>();
        for (const t of trades ?? []) {
            if (t.simulated === true) continue;
            if (t.outcome !== TradeOutcome.WIN && t.outcome !== TradeOutcome.LOSS) continue;
            if (resolutionSessionKey(t) !== closingKey) continue;
            const coin = canonicalCoin(t.analysis?.coinName ?? '');
            if (!coin) continue;
            byCoin.set(coin, [...(byCoin.get(coin) ?? []), t]);
        }
        try {
            await syncRecurringMistakes(trades ?? [], username);
        } catch (e) {
            console.warn('[MemoryOffload] registry refresh failed:', e instanceof Error ? e.message : e);
        }
        let digestsOk = true;
        for (const [coin, coinTrades] of byCoin) {
            try {
                const body = buildSessionDigestBody(coin, closingKey, coinTrades);
                await appendDiaryNote(coin, `session-${closingKey}-${baseOf(coin)}`, body, username);
                out.digestCoins += 1;
                // A coin with an open signal keeps that signal's older time.
                if (!touched.has(coin)) touched.set(coin, now);
            } catch (e) {
                digestsOk = false;
                console.warn('[MemoryOffload] session digest failed for', coin, e instanceof Error ? e.message : e);
            }
        }
        // After a failure the day is tried again. An entry that exists already is not written twice.
        if (digestsOk) state.lastSessionKey = todayKey;
    } else if (!state.lastSessionKey) {
        // The first run ever starts in the middle of a day, so there is nothing to sum up yet.
        state.lastSessionKey = todayKey;
    }

    // 3. Update the files of the coins, oldest first.
    const coins = [...touched.entries()]
        .sort((a, b) => a[1] - b[1])
        .slice(0, OFFLOAD_MAX_COINS)
        .map(([coin]) => coin);
    const refreshed = new Set<string>();
    for (const coin of coins) {
        if (await refreshCoinSchema(coin, trades ?? [], username)) refreshed.add(coin);
    }
    out.signalCoins = refreshed.size;

    // 4. Move the time forward, but stop at the first signal whose coin was not updated.
    if (pendingByCoin.size > 0) {
        const pending = [...pendingByCoin.entries()]
            .flatMap(([coin, ats]) => ats.map(at => ({ coin, at })))
            .sort((a, b) => a.at - b.at);
        let next = state.lastSignalResolutionAt;
        for (const p of pending) {
            if (!refreshed.has(p.coin)) break;
            next = Math.max(next, p.at);
        }
        state.lastSignalResolutionAt = next;
    }

    await saveState(username, state);
    if (out.signalCoins === 0 && out.sessionKey === null) return null;
    return out;
};