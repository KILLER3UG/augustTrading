/**
 * How long ago something was. Only `ageMinutes` reads the clock, and all labels take minutes. Each label states how it
 * rounds.
 */

const MINUTE_MS = 60_000;

/** Changes once a minute. Read it once per render, so that all rows agree. */

/** With decimals. Negative for a time in the future, NaN for a missing one, which the labels show as nothing. */
export const ageMinutes = (at: number, now: number = Date.now()): number =>
    (!at || !Number.isFinite(at) || !Number.isFinite(now))
        ? NaN
        : (now - at) / MINUTE_MS;

type Rounding = 'round' | 'floor';

interface Ladder {
    /** The same for minutes, hours and days. */
    rounding: Rounding;
    /** `45m` instead of `45m ago`. */
    terse?: boolean;
    /** Without it, days are the longest unit. */
    weeks?: boolean;
    /** Instead of `now`. */
    justNow?: boolean;
    /** With `hours`, two days read as `48h`. */
    maxUnit?: 'hours' | 'days';
    /** For a time in the future. */
    future: 'now' | '';
}

const label = (mins: number, opts: Ladder): string => {
    if (!Number.isFinite(mins)) return '';
    if (mins < 0) return opts.future;
    const round = opts.rounding === 'floor' ? Math.floor : Math.round;
    const m = round(mins);
    if (m < 1) return opts.justNow ? 'just now' : 'now';
    if (m < 60) return opts.terse ? `${m}m` : `${m}m ago`;
    const hours = round(m / 60);
    if (opts.maxUnit === 'hours' || hours < 24) {
        return opts.terse ? `${hours}h` : `${hours}h ago`;
    }
    const days = round(hours / 24);
    if (opts.weeks && days >= 7) return `${Math.round(days / 7)} wk ago`;
    if (opts.terse) return `${days}d`;
    if (opts.weeks) return `${days} ${days === 1 ? 'day' : 'days'} ago`;
    return `${days}d ago`;
};

/** `now`, `45m ago`, `6h ago`, `3 days ago`, `2 wk ago`. Rounded. */
export const agoLabel = (mins: number): string =>
    label(mins, { rounding: 'round', weeks: true, future: 'now' });

/** `now`, `45m`, `6h`, `8d`. Rounded, and empty for a time in the future. */
export const shortAgeLabel = (mins: number): string =>
    label(mins, { rounding: 'round', terse: true, future: '' });

/** `now`, `45m`, `6h`, `8d`. Rounded down, so `1m` is at least a minute. */
export const floorShortAgeLabel = (mins: number): string =>
    label(mins, { rounding: 'floor', terse: true, future: 'now' });

/** `just now`, `45m ago`, `6h ago`, `48h ago`. */
export const healthLabel = (mins: number): string =>
    label(mins, { rounding: 'round', justNow: true, maxUnit: 'hours', future: 'now' });

/** `now`, `45m ago`, `6h ago`, `8d ago`. Rounded down. */
export const floorAgoLabel = (mins: number): string =>
    label(mins, { rounding: 'floor', future: '' });

/** `now`, `45m ago`, `6h ago`, `8d ago`. Rounded. */
export const roundAgoDaysLabel = (mins: number): string =>
    label(mins, { rounding: 'round', future: '' });

/** `now`, `45m ago`, `6h ago`, `48h ago`. Rounded. */
export const roundAgoHoursLabel = (mins: number): string =>
    label(mins, { rounding: 'round', maxUnit: 'hours', future: '' });
