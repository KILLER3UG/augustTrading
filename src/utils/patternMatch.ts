/**
 * Do two names of patterns mean the same setup? Compared word by word. A word such as "fake" on only one side means
 * they don't.
 */

const NEGATORS = new Set([
    'fake', 'false', 'failed', 'failure', 'exhausted', 'inverted', 'rejection', 'rejected',
]);

/**
 * Words that name nothing by themselves. Without this, "Family Z" and "Family A" would match. Only removed at the
 * start, and only if something remains.
 */
const LABEL_PREFIXES = new Set(['family', 'pattern', 'setup', 'class', 'type']);

const segmentsOf = (value: string): string[] => {
    const segs = value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    while (segs.length > 1 && LABEL_PREFIXES.has(segs[0])) segs.shift();
    return segs;
};

/**
 * True when they share a word and neither has a "no" word the other lacks:
 * familiesRelate('breakout', 'fake-breakout')   → false
 * familiesRelate('breakout retest', 'breakout') → true
 * familiesRelate('fake-breakout', 'Fake Breakout') → true
 */
export const familiesRelate = (a: string, b: string): boolean => {
    const sa = segmentsOf(a);
    const sb = segmentsOf(b);
    if (sa.length === 0 || sb.length === 0) return false;
    if (!sa.some(s => sb.includes(s))) return false;
    const negated = (segs: string[], other: string[]): boolean =>
        segs.some(s => NEGATORS.has(s) && !other.includes(s));
    return !negated(sa, sb) && !negated(sb, sa);
};
