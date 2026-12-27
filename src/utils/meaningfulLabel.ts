/**
 * Models sometimes write 'N/A' or similar instead of leaving a field empty. This recognizes such words, so that no
 * skill about the "N/A pattern" is made.
 */

const JUNK_LABELS = new Set([
    'n/a', 'n.a.', 'n.a', 'na', 'none', 'null', 'undefined', 'nil',
    'unknown', 'tbd', 'not applicable', 'no data', 'no setup', 'nothing',
    '-', '—', '–', '...', '…', '?',
]);

/** True when `value` is a real label, not a placeholder emitted for "no value". */
export const isMeaningfulLabel = (value: string | null | undefined): boolean => {
    if (typeof value !== 'string') return false;
    const cleaned = value.replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (cleaned.length < 3) return false;
    return !JUNK_LABELS.has(cleaned);
};
