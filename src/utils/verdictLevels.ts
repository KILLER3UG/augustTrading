/**
 * verdictLevels — how a plan's price levels are printed and compared.
 *
 * A level arrives as the model's own string: "84210.5", "84,200 - 84,300",
 * "94500 4h". Only a plain number is regrouped, and no digit is ever dropped:
 * `fmtPrice` stops at six decimals, which on a sub-cent coin prints the entry
 * and the stop as the same number. Anything else is shown as written, because
 * reformatting a zone would print a midpoint the plan never named.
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
 * What the verdict card prints beside a stop or a target: how far that level
 * sits from the entry, in percent. Not in R, because the card already prints
 * the R:R and the ruler ticks each R. `null` prints nothing.
 *
 * A level on the wrong side of the entry gets words instead of a number: the
 * ruler refuses to draw such a plan, and "+1.19%" beside a Long's stop would
 * read as an ordinary distance.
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
