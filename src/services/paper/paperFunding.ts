/**
 * The funding settlements Binance made for a coin, with each one's own time, rate and price. A coin settles
 * every 1, 4 or 8 hours and Binance can change that while a position is open, so nothing here predicts one.
 */

import { fetchFundingRateHistory } from '../analysis/MarketDataService';
import type { PaperFundingFrame } from './paperFundingCharge';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** While the list is out of date, ask at most this often per coin. */
const RETRY_MS = 5_000;
/** A request without an answer after this long is given up. */
const GIVE_UP_MS = 60_000;
/** The longest a price update waits for the list, because a stop may be waiting behind it. */
const MAX_WAIT_MS = 2_000;
const hourOf = (at: number): number => Math.floor(at / HOUR_MS);

interface FundingList {
    frames: PaperFundingFrame[];
    /** The last hour whose settlement is sure to be in `frames`. */
    coveredHour: number;
    askedAt: number;
    pending: Promise<void> | null;
}
const lists = new Map<string, FundingList>();

const load = async (symbol: string, list: FundingList): Promise<void> => {
    const { askedAt } = list;
    // The most Binance gives is 500 rows, 20 days for a coin that settles every hour.
    const rows = await fetchFundingRateHistory(symbol, 1000, 0).catch(() => []);
    if (rows.length === 0 || list.askedAt !== askedAt) return;
    list.frames = rows.map(row => ({
        // Binance stamps a settlement a few milliseconds past the hour.
        slotMs: Math.floor(row.t / MINUTE_MS) * MINUTE_MS,
        rate: row.rate,
        markPrice: row.mark,
    }));
    list.coveredHour = hourOf(askedAt - MINUTE_MS);
};

/**
 * Settlements land on whole hours, so a list asked for more than a minute into the hour is good until the next
 * one. When Binance does not answer, the list may be missing one. The position then still owes it, and pays on
 * the first price update that has it.
 */
export const readPaperFunding = async (symbol: string): Promise<PaperFundingFrame[]> => {
    const key = symbol.toUpperCase();
    const list = lists.get(key) ?? { frames: [], coveredHour: 0, askedAt: 0, pending: null };
    lists.set(key, list);
    const now = Date.now();
    if (list.coveredHour >= hourOf(now)) return list.frames;
    if (now - list.askedAt >= (list.pending ? GIVE_UP_MS : RETRY_MS)) {
        list.askedAt = now;
        list.pending = load(key, list).finally(() => { if (list.askedAt === now) list.pending = null; });
    }
    const wait = list.askedAt + MAX_WAIT_MS - now;
    if (list.pending && wait > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([list.pending, new Promise<void>(done => { timer = setTimeout(done, wait); })]);
        clearTimeout(timer);
    }
    return list.frames;
};

/** For tests. */
export const resetPaperFunding = (): void => lists.clear();
