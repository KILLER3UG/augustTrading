/**
 * When a trading day begins, for a market that never closes. All market tools use this:
 * - The day is the UTC day.
 * - The sessions Asia, London and New York are those of `SessionService`, with summer time.
 * - The initial balance is the first 60 minutes of the day.
 * - The week starts on Monday 00:00 UTC, the month on its first UTC day.
 */

import { getEffectiveSessions } from '../infrastructure/SessionService';

export const UTC_DAY_MS = 86_400_000;
const UTC_HOUR_MS = 3_600_000;
/** Initial balance = the first N minutes of the UTC day. */
const INITIAL_BALANCE_MINUTES = 60;

type SessionName = 'asian' | 'london' | 'new_york';

interface SessionWindow {
    session: SessionName;
    startMs: number;
    endMs: number;
}

export interface PeriodRange {
    startMs: number;
    endMs: number;
    /** Human label used in tool output (`prev_day`, `prev_week`, …). */
    label: string;
}

/** The 00:00 UTC millisecond of the day containing `ms`. */
export const utcDayStart = (ms: number): number => Math.floor(ms / UTC_DAY_MS) * UTC_DAY_MS;

/** The Monday 00:00 UTC that opens the week containing `ms` (crypto week). */
export const utcWeekStart = (ms: number): number => {
    const day = utcDayStart(ms);
    // Date.getDay(): 0 = Sunday … 6 = Saturday. Monday-open: shift Sunday back 6.
    const dow = (new Date(day).getUTCDay() + 6) % 7;
    return day - dow * UTC_DAY_MS;
};

/** The 1st 00:00 UTC of the month containing `ms`. */
export const utcMonthStart = (ms: number): number => {
    const d = new Date(ms);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};

/** The sessions of the UTC day with this time, with the summer time of that day. */
export const sessionWindowsForDay = (ms: number): SessionWindow[] => {
    const effective = getEffectiveSessions(new Date(utcDayStart(ms)));
    const day = utcDayStart(ms);
    const at = (hour: number): number => day + hour * UTC_HOUR_MS;
    return [
        { session: 'asian', startMs: at(effective.asian.start), endMs: at(effective.asian.end) },
        { session: 'london', startMs: at(effective.london.start), endMs: at(effective.london.end) },
        { session: 'new_york', startMs: at(effective.new_york.start), endMs: at(effective.new_york.end) },
    ];
};

/**
 * The session of a time, for a label. Sessions overlap: New York goes before London, London before Asia. `off_hours`
 * when there is none.
 */
export const sessionOfMs = (ms: number): SessionName | 'off_hours' => {
    const windows = sessionWindowsForDay(ms);
    if (ms >= windows[2].startMs && ms < windows[2].endMs) return 'new_york';
    if (ms >= windows[1].startMs && ms < windows[1].endMs) return 'london';
    if (ms >= windows[0].startMs && ms < windows[0].endMs) return 'asian';
    return 'off_hours';
};

/** The initial-balance window (first `INITIAL_BALANCE_MINUTES` of the UTC day). */
export const initialBalanceWindow = (ms: number): PeriodRange => {
    const start = utcDayStart(ms);
    return {
        startMs: start,
        endMs: start + INITIAL_BALANCE_MINUTES * 60_000,
        label: 'initial_balance',
    };
};

/** The UTC day/week/month period that contains `ms`, each with its range. */

/** The UTC day/week/month period BEFORE the one containing `ms`. */
export const previousPeriods = (ms: number): Record<'prev_day' | 'prev_week' | 'prev_month', PeriodRange> => {
    const day = utcDayStart(ms);
    const week = utcWeekStart(ms);
    const month = utcMonthStart(ms);
    return {
        prev_day: { startMs: day - UTC_DAY_MS, endMs: day, label: 'prev_day' },
        prev_week: { startMs: week - 7 * UTC_DAY_MS, endMs: week, label: 'prev_week' },
        prev_month: { startMs: addMonths(month, -1), endMs: month, label: 'prev_month' },
    };
};

const addMonths = (monthStartMs: number, delta: number): number => {
    const d = new Date(monthStartMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + delta, 1);
};
