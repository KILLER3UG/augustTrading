/** What `get_indicators` and `get_key_levels` have in common. */

/** Enough candles for the slowest study, for the last full day and for a real swing. */
export const STUDY_CANDLES = 250;
export const MIN_STUDY_CANDLES = 30;

export type StudyInterval = '5m' | '15m' | '1h' | '4h' | '1d';

/** The interval when these tools support it, else one hour. */
export const studyIntervalOf = (interval: string): StudyInterval =>
    (['5m', '15m', '1h', '4h', '1d'].includes(interval) ? interval : '1h') as StudyInterval;

/** The two Fibonacci levels that setups are judged against. The others would only take up room. */
export const isMainFibLevel = (level: { ratio: string }): boolean =>
    level.ratio === '0.5' || level.ratio === '0.618';
