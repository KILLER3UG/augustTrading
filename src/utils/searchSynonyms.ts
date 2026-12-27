/**
 * Words with the same meaning for the search in old chats, so that "ether" also finds "ETH". A match through such a
 * word counts half, so the trader's own words come first.
 */

export interface WeightedTerm {
    term: string;
    weight: number;
    /** The trader didn't type it. */
    synonym: boolean;
}

/** A typed word counts 1. */
export const SYNONYM_WEIGHT = 0.5;

/**
 * Each row is ONE meaning. Write every entry lower-case, the way the
 * tokenizers emit it (they split on anything but `a-z 0-9 % $ .` and drop
 * tokens under 3 characters), so a multi-word idea needs its single-word forms.
 */
// TODO(human): fill in the synonym groups the trader actually uses.
export const SYNONYM_GROUPS: readonly (readonly string[])[] = [
];

/** The typed words first, then the others. A typed word keeps its full weight. */
export const expandSearchTerms = (
    terms: readonly string[],
    groups: readonly (readonly string[])[] = SYNONYM_GROUPS,
): WeightedTerm[] => {
    const exact = [...new Set(terms.map(t => t.toLowerCase()).filter(Boolean))];
    const out: WeightedTerm[] = exact.map(term => ({ term, weight: 1, synonym: false }));
    const seen = new Set(exact);
    for (const term of exact) {
        for (const group of groups) {
            if (!group.includes(term)) continue;
            for (const alt of group) {
                if (seen.has(alt)) continue;
                seen.add(alt);
                out.push({ term: alt, weight: SYNONYM_WEIGHT, synonym: true });
            }
        }
    }
    return out;
};

/**
 * Counts each word up to four times, times its weight. The text must be in lower case. `exactScore` holds only the
 * typed words.
 */
export const scoreWeightedTerms = (
    lower: string,
    terms: readonly WeightedTerm[],
): { score: number; exactScore: number; matched: string | null } => {
    let score = 0;
    let exactScore = 0;
    let matched: string | null = null;
    for (const t of terms) {
        const occurrences = lower.split(t.term).length - 1;
        if (occurrences <= 0) continue;
        const part = Math.min(occurrences, 4) * t.weight;
        score += part;
        if (!t.synonym) exactScore += part;
        // The typed words come first in the list, so the excerpt shows one of them if it can.
        if (matched === null) matched = t.term;
    }
    return { score, exactScore, matched };
};
