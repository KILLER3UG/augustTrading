/**
 * searchSynonyms — the trading-vocabulary bridge for past-chat search.
 *
 * Both chat indexes (`services/trade/sessionSearchTool.ts` for the dock and
 * `services/infrastructure/sessionSearch.ts` for the Chat surface) match words.
 * A trader who asks "what did we say about ether?" gets nothing back from a
 * chat that only ever said "ETH". Claude's chat search is retrieval-augmented;
 * August stays zero-LLM and local, so the step up is a small, explicit lexicon
 * rather than embeddings: each query term also matches its listed synonyms.
 *
 * Two rules keep this from making search worse:
 *   - a synonym match scores at `SYNONYM_WEIGHT` of an exact match, so a chat
 *     that used the trader's own words still ranks first;
 *   - a group is looked up by the WHOLE query token after the tokenizer has
 *     run, so typing "ethics" never pulls in the ETH group. (Matching inside
 *     the transcript stays the substring count both indexes always used.)
 *
 * Whether it earns its place is measured, not assumed: `search.query` and
 * `search.synonym_hit` (learning/featureUsage) feed the keep/cut line in
 * docs/engineering/benchmarks.md.
 *
 * Pure. No storage, no DOM.
 */

export interface WeightedTerm {
    term: string;
    weight: number;
    /** True for a term the trader did not type. */
    synonym: boolean;
}

/** An exact term is worth 1; a synonym is worth half. */
export const SYNONYM_WEIGHT = 0.5;

/**
 * Each row is ONE meaning. Write every entry lower-case, the way the
 * tokenizers emit it (they split on anything but `a-z 0-9 % $ .` and drop
 * tokens under 3 characters), so a multi-word idea needs its single-word forms.
 */
// TODO(human): fill in the synonym groups the trader actually uses.
export const SYNONYM_GROUPS: readonly (readonly string[])[] = [
];

/** Expand tokenized query terms. Order: the typed terms first (deduped), then
 *  each synonym once. A term that is both typed and a synonym of another stays
 *  exact — the trader's own word never loses weight. */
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

/** Score `lower` (already lower-cased text) against weighted terms: each term
 *  counts its occurrences up to 4, times its weight — the formula both indexes
 *  already used, with the weight added. `exactScore` is the typed terms' part,
 *  so a caller can tell a hit that exists ONLY through a synonym. */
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
        // Typed terms come first in the list, so the excerpt centres on the
        // trader's own word whenever it is present.
        if (matched === null) matched = t.term;
    }
    return { score, exactScore, matched };
};
