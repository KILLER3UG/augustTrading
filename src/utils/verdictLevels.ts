/**
 * How the levels of a plan are written and compared. They come as the model wrote them, such as "84,200 - 84,300". Only
 * a plain number is formatted, with all its digits, because very cheap coins need them. Anything else stays as it is.
 */

import { formatDist } from './formatters';

const PLAIN_NUMBER = /^\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

export const formatLevel = (raw: string | number | null | undefined): string => {
    const text = String(raw ?? '').trim();
    if (!text) return '—';
    if (!PLAIN_NUMBER.test(text)) return text;
    const [whole, decimals = ''] = text.replace(/[$,\s]/g, '').split('.');
    return `${whole.replace(/\B(?=(\d{3})+$)/g, ',')}.${decimals.padEnd(2, '0')}`;
};

/**
 * How far a stop or target is from the entry, in percent. `null` shows nothing. For a level on the wrong side it gives
 * words instead of a number.
 */
export const describeLevelDistance = (
    direction: string | undefined,
    entry: number,
    level: number,
    kind: 'stop' | 'target',
): string | null => {
    if (direction !== 'Long' && direction !== 'Short') return null;
    if (!Number.isFinite(entry) || !Number.isFinite(level) || entry <= 0 || level <= 0) return null;
    if (level === entry) return 'at entry';
    const belongsAbove = (direction === 'Long') === (kind === 'target');
    if ((level > entry) !== belongsAbove) return 'wrong side';
    // Two decimals would round this to "−0.00%", which reads as no distance.
    if (Math.abs(level - entry) / entry < 0.00005) return 'under 0.01%';
    return formatDist(level, entry);
};
