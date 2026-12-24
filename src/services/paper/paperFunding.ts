/**
 * The funding Binance settled, as the paper account pays it: each coin's own
 * times, rates and marks. A coin settles every 1, 4 or 8 hours and Binance can
 * change that while a position is open, so nothing here predicts a schedule.
 */

import { fetchFundingRateHistory } from '../analysis/MarketDataService';
import type { PaperFundingFrame } from './paperCore';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** One request per coin at most this often while the list is not up to date. */
const RETRY_MS = 5_000;
/** A request older than this is given up on: a reply can stall and never end. */
const GIVE_UP_MS = 60_000;
/** A stop waits behind a request, so no tick waits longer than this for one. */
const MAX_WAIT_MS = 2_000;
const hourOf = (at: number): number => Math.floor(at / HOUR_MS);

interface FundingList {
    frames: PaperFundingFrame[];
    /** The last hour whose settlement `frames` is sure to hold. */
    coveredHour: number;
    askedAt: number;
    pending: Promise<void> | null;
}
const lists = new Map<string, FundingList>();

const load = async (symbol: string, list: FundingList): Promise<void> => {
    const { askedAt } = list;
    // Everything the endpoint gives: 500 rows, 20 days of an hourly coin.
    const rows = await fetchFundingRateHistory(symbol, 1000, 0).catch(() => []);
    if (rows.length === 0 || list.askedAt !== askedAt) return;
    list.frames = rows.map(row => ({
        // Binance stamps a settlement some milliseconds past the hour.
        slotMs: Math.floor(row.t / MINUTE_MS) * MINUTE_MS,
        rate: row.rate,
        markPrice: row.mark,
    }));
    list.coveredHour = hourOf(askedAt - MINUTE_MS);
};

/**
 * The coin's settlements. They land on whole hours, so a list asked for more than
 * a minute into the hour holds until the next one. When Binance does not answer,
 * this is what is known: a settlement not listed yet stays owed by the open
 * position, and is charged on the first tick that sees it.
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

/** Test hook. */
export const resetPaperFunding = (): void => lists.clear();
