/**
 * Times are shown in the Philippines' time zone, to the trader and to the models. Only the text changes: every stored
 * time stays a normal timestamp.
 */

/** UTC+8 all year. */
const PHT_ZONE = 'Asia/Manila';

const clockFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: PHT_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const clockSecFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: PHT_ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: PHT_ZONE, month: 'short', day: 'numeric' });
const dayYearFmt = new Intl.DateTimeFormat('en-US', { timeZone: PHT_ZONE, month: 'short', day: 'numeric', year: 'numeric' });
const dayTimeFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: PHT_ZONE, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const fullFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: PHT_ZONE, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
// This locale writes `YYYY-MM-DD`.
const phtDayKeyFmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: PHT_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});

const dateOf = (at: Date | number | string): Date | null => {
    const d = at instanceof Date ? at : new Date(at);
    return Number.isFinite(d.getTime()) ? d : null;
};

/** `HH:mm`. */
export const phtClock = (at: Date | number | string): string => {
    const d = dateOf(at);
    return d ? clockFmt.format(d) : '—';
};

/** `HH:mm:ss`. */
export const phtClockSeconds = (at: Date | number | string): string => {
    const d = dateOf(at);
    return d ? clockSecFmt.format(d) : '—';
};

/** Such as `Sep 11 21:08`. */
export const phtStamp = (at: Date | number | string): string => {
    const d = dateOf(at);
    return d ? dayTimeFmt.format(d) : '—';
};

/** Such as `Sep 11 21:08:30`. */
export const phtFullStamp = (at: Date | number | string): string => {
    const d = dateOf(at);
    return d ? fullFmt.format(d) : '—';
};

/** Such as `Sep 11`. */
export const phtDay = (at: Date | number | string): string => {
    const d = dateOf(at);
    return d ? dayFmt.format(d) : '—';
};

/** Such as `Sep 11, 2026`. */
export const phtDayYear = (at: Date | number | string): string => {
    const d = dateOf(at);
    return d ? dayYearFmt.format(d) : '—';
};

/**
 * `YYYY-MM-DD` in the Philippines. Everything that groups by day uses this. A UTC day would split an evening of trading
 * in two. Empty for a time that isn't a number.
 */
export const phtDayKey = (ms?: number): string => {
    const d = ms === undefined ? new Date() : new Date(ms);
    return Number.isFinite(d.getTime()) ? phtDayKeyFmt.format(d) : '';
};

/** The labels on the time axis of the chart. The time is in seconds. */
export const phtAxisTick = (timeSeconds: number, granularity: 'time' | 'day' | 'full' = 'time'): string => {
    const d = dateOf(timeSeconds * 1000);
    if (!d) return '';
    if (granularity === 'time') return clockFmt.format(d);
    if (granularity === 'day') return dayFmt.format(d);
    return dayTimeFmt.format(d);
};
