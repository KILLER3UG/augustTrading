/**
 * The rules for the watches a model sets: a price ("tell me when BTC is above 112,000") or a time ("look again in 30
 * minutes"). Each fires at most once. watchService stores and checks them; it refuses a price that is already reached.
 * A time that passed while the app was closed still counts.
 */

import { phtClock } from '../../utils/timezone';
import { baseOf, quoteOf } from '../../utils/symbol';
import { priceArgError } from './tradePlanLevels';

/**
 * The full name of a coin: 'BTC' and 'BTC/USDT' become 'BTCUSDT'. The live prices use the full name, so a watch on
 * 'BTC' would never fire. Empty stays empty, and the caller uses the chart's coin.
 */
function normalizeWatchSymbol(value: string): string {
    const trimmed = value.trim();
    return trimmed ? `${baseOf(trimmed)}${quoteOf(trimmed)}` : trimmed;
}

/** A price condition the harness watches the live mark against. */
interface PriceWatch {
    kind: 'price';
    /** Stable id the model quotes back (w-…). */
    id: string;
    symbol: string;
    condition: 'above' | 'below';
    price: number;
    /** Why the model armed it — echoed in the fired signal ("breakout reclaim…"). */
    note: string;
    /** Epoch ms deadline; expired watches are dropped silently. */
    expiresAt: number;
    createdAt: number;
    /** The chat session that set it, so that the answer comes back there. Older watches don't have it. */
    sid?: string;
}

/** A scheduled wake-up: the model asks to re-check the chart at a time. */
interface TimeWake {
    kind: 'time';
    id: string;
    symbol: string;
    /** Epoch ms to fire at/after. */
    atMs: number;
    note: string;
    createdAt: number;
    /** See PriceWatch.sid. */
    sid?: string;
}

export type WatchItem = PriceWatch | TimeWake;

export interface WatchFired {
    watch: WatchItem;
    /** Live mark at fire time (last known for time wakes). */
    price: number | null;
    /** Epoch ms. */
    at: number;
    /** True when the time ran out before the price was reached. The session is told, without a system notification. */
    expired?: boolean;
}

/** Does this watch's condition hold RIGHT NOW? */
export const watchConditionHolds = (w: WatchItem, price: number | null, nowMs: number): boolean => {
    if (w.kind === 'time') return nowMs >= w.atMs;
    if (price === null || !Number.isFinite(price)) return false;
    return w.condition === 'above' ? price >= w.price : price <= w.price;
};

/** Is this watch past its deadline (expired silently, never fires)? */
export const watchExpired = (w: WatchItem, nowMs: number): boolean =>
    w.kind === 'price' && nowMs > w.expiresAt;

/** Reads the arguments of watch_price. Null when they are wrong; the caller tells the model why. */
export const parsePriceWatch = (args: Record<string, unknown>, defaults: {
    symbol: string; makeId: () => string; nowMs: number;
}): { watch?: PriceWatch; error?: string } => {
    const priceRaw = typeof args.price === 'number' ? args.price : Number(args.price);
    // 0 or a negative price is refused, as for the drawing tools.
    const badPrice = priceArgError(priceRaw, 'price');
    if (badPrice) return { error: badPrice };    const condition = args.condition === 'below' ? 'below' : args.condition === 'above' ? 'above' : null;
    if (!condition) return { error: 'condition must be "above" or "below"' };
    const minutesRaw = args.expiresInMinutes !== undefined ? Number(args.expiresInMinutes) : 720;
    const minutes = Number.isFinite(minutesRaw) && minutesRaw > 0 ? Math.min(minutesRaw, 7 * 24 * 60) : 720;
    return {
        watch: {
            kind: 'price', id: defaults.makeId(),
            // The full name, or the chart's coin.
            symbol: normalizeWatchSymbol(String(args.symbol ?? '')) || defaults.symbol,
            condition, price: priceRaw,
            note: String(args.note ?? 'target reached').slice(0, 200),
            expiresAt: defaults.nowMs + minutes * 60_000, createdAt: defaults.nowMs,
        },
    };
};

/** Parse + validate the wake_me tool arguments. */
export const parseTimeWake = (args: Record<string, unknown>, defaults: {
    symbol: string; makeId: () => string; nowMs: number;
}): { wake?: TimeWake; error?: string } => {
    const minutesRaw = typeof args.inMinutes === 'number' ? args.inMinutes : Number(args.inMinutes);
    if (!Number.isFinite(minutesRaw) || minutesRaw < 1) return { error: 'inMinutes must be a number ≥ 1' };
    const minutes = Math.min(minutesRaw, 7 * 24 * 60);
    return {
        wake: {
            kind: 'time', id: defaults.makeId(),
            // The full name, or the chart's coin.
            symbol: normalizeWatchSymbol(String(args.symbol ?? '')) || defaults.symbol,
            atMs: defaults.nowMs + minutes * 60_000,
            note: String(args.note ?? 'scheduled re-check').slice(0, 200), createdAt: defaults.nowMs,
        },
    };
};

/** Human summary of one watch ("BTCUSDT above 112,000 (w-4k1) until 21:31"). */
const describeWatch = (w: WatchItem, nowMs = Date.now()): string => {
    if (w.kind === 'price') {
        return `${w.symbol} ${w.condition} ${w.price} [${w.id}] (expires ${phtClock(w.expiresAt)} PHT)`;
    }
    const inMin = Math.max(0, Math.round((w.atMs - nowMs) / 60_000));
    return `${w.symbol} scheduled re-check at ${phtClock(w.atMs)} PHT, in ${inMin}m [${w.id}]`;
};

/** The watches that are set, sent with every question, so that the model doesn't set one twice. */
export const describeWatchesForModel = (watches: WatchItem[], nowMs = Date.now()): string => {
    if (watches.length === 0) return '';
    return [
        `[ARMED HARNESSES — watches YOU set with watch_price/wake_me; the harness fires one [HARNESS TRIGGER] signal each, then they lapse]`,
        ...watches.map(w => `- ${describeWatch(w, nowMs)} — note: "${w.note}"`),
        'Do not re-arm an existing watch for the same condition; cancel_watch first if the reason changed.',
    ].join('\n');
};

/** The watch's own end time. It can be long before it was noticed, for example while the app was closed. */
const watchDeadline = (w: WatchItem): number => (w.kind === 'price' ? w.expiresAt : w.atMs);

/** The text for the model when a watch fired or ran out. */
export const formatWatchFiredForModel = (fired: WatchFired, armedCount: number): string => {
    const { watch, price } = fired;
    const when = phtClock(fired.at);
    if (fired.expired) {
        // Only a price watch can run out.
        const cond = watch.kind === 'price'
            ? `${watch.symbol} ${watch.condition} ${watch.price}`
            : describeWatch(watch, fired.at);
        const event = [
            `[HARNESS TRIGGER — a watch lapsed, not the user] Watch ${watch.id}: ${cond} never printed before its ${phtClock(watchDeadline(watch))} PHT deadline.`,
            `The note you attached when arming it: "${watch.note}".`,
            armedCount > 0 ? `Still armed after this: ${armedCount} watch(es).` : 'No other watches are armed.',
        ].join(' ');
        return `${event}
Close the loop in one short line: tell the user the watch lapsed without the level being met. Do not run a fresh analysis for this, and do not re-arm the same watch on your own.`;
    }
    const cond = watch.kind === 'price'
        ? `${watch.symbol} printed ${price ?? '—'}, ${watch.condition} the watched ${watch.price}`
        : `the scheduled ${watch.symbol} re-check time arrived (${phtClock(watch.atMs)} PHT)${price !== null ? ` with mark ${price}` : ''}`;
    // The instruction goes on a second line: the chat shows only the first.
    const event = [
        `[HARNESS TRIGGER — scheduled watch fired, not the user] Watch ${watch.id}: ${cond}. Time ${when} PHT.`,
        `The note you attached when arming it: "${watch.note}".`,
        armedCount > 0 ? `Still armed after this: ${armedCount} watch(es).` : 'No other watches are armed.',
    ].join(' ');
    return `${event}
Act on it now: pull a fresh read (desk tools), tell the user whether their awaited condition is here and whether the setup is ready to trade or not, and arm a new watch only if there is a specific reason to.`;
};

/** Several watches that ran out together become one text. The queue holds only 8. */
export const formatWatchesLapsedForModel = (fireds: WatchFired[], armedCount: number): string => {
    const lines = fireds.map(f => {
        const w = f.watch;
        const cond = w.kind === 'price'
            ? `${w.symbol} ${w.condition} ${w.price}`
            : `${w.symbol} scheduled re-check`;
        return `- ${cond} [${w.id}] — note: "${w.note}" (deadline ${phtClock(watchDeadline(w))} PHT)`;
    });
    const event = [
        `[HARNESS TRIGGER — ${fireds.length} watch(es) lapsed, not the user] Their deadlines passed without the conditions ever holding:`,
        ...lines,
        armedCount > 0 ? `Still armed after this: ${armedCount} watch(es).` : 'No other watches are armed.',
    ].join('\n');
    return `${event}
Close the loop in one short line per watch: tell the user each wait ended without its level printing. Do not run fresh analyses for these, and do not re-arm the same watches on your own.`;
};

/** The watch had to make room for a newer one. The text says that, because its time wasn't over. */
export const formatWatchEvictedForModel = (watch: WatchItem, armedCount: number): string => {
    const cond = watch.kind === 'price'
        ? `${watch.symbol} ${watch.condition} ${watch.price}`
        : `the scheduled ${watch.symbol} re-check at ${phtClock(watch.atMs)} PHT`;
    const event = [
        `[HARNESS TRIGGER — a watch was dropped, not the user] Watch ${watch.id}: ${cond} was evicted to make room for a newer watch before its ${phtClock(watchDeadline(watch))} PHT deadline. It will never fire.`,
        `The note you attached when arming it: "${watch.note}".`,
        armedCount > 0 ? `Still armed after this: ${armedCount} watch(es).` : 'No other watches are armed.',
    ].join(' ');
    return `${event}
Close the loop in one short line: tell the user that wait was dropped without a result. Do not re-arm it on your own unless the user asks for it again.`;
};
