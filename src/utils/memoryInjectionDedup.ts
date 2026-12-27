/**
 * Removes a rule from the prompt when an earlier line already said it. Skills, the risk rules and the diary are written
 * separately and often repeat each other in slightly different words, so sentences are compared by the words they share.
 */

/** Shorter sentences, such as headings, are always kept and never cause another one to be removed. */
const SENTENCE_WORD_FLOOR = 5;

/**
 * Two sentences say the same when they share this much of all their words, or this much of the shorter one's words. The
 * second test finds a rule that was only padded out: "Never risk more than 1% per trade" and "Never risk more than 1% of
 * the account on one trade". A rule with a second part, such as "and stop after two losses", stays.
 */
const SENTENCE_JACCARD_DROP = 0.7;
const SENTENCE_CONTAINMENT_DROP = 0.75;

const contentWordSet = (text: string): Set<string> =>
    new Set(text.toLowerCase().split(/[^a-z0-9%]+/).filter(w => w.length > 2));

const splitSentences = (line: string): string[] =>
    line.split(/(?<=[.!?])\s+(?=[A-Z0-9“"'])/)
        .map(s => s.trim())
        .filter(Boolean);

const isSubstantive = (words: Set<string>): boolean => words.size >= SENTENCE_WORD_FLOOR;

const repeatsSeen = (words: Set<string>, seen: readonly Set<string>[]): boolean =>
    seen.some(s => {
        if (s.size === 0 || words.size === 0) return false;
        let inter = 0;
        for (const w of words) if (s.has(w)) inter += 1;
        const union = words.size + s.size - inter;
        return inter / union >= SENTENCE_JACCARD_DROP || inter / Math.min(words.size, s.size) >= SENTENCE_CONTAINMENT_DROP;
    });

/** A line may start with where it came from, such as `[skills/slug]` or `slug:`. Those words are not part of the rule. */
const POINTER_PREFIX_RE = /^(?:\[[^\]]+\]\s*|[a-z0-9-]{2,}:\s*)/i;

const sentenceWordSets = (sentence: string): { full: Set<string>; stripped: Set<string> } => ({
    full: contentWordSet(sentence),
    stripped: contentWordSet(sentence.replace(POINTER_PREFIX_RE, '')),
});

/** `feed` takes the lines in order and returns what is left of each one, or null when all of it was said before. */
const createSentenceDeduper = () => {
    const seen: Set<string>[] = [];
    let droppedSentences = 0;
    const feed = (line: string): string | null => {
        const sentences = splitSentences(line);
        if (sentences.length <= 1) {
            const { full, stripped } = sentenceWordSets(line);
            const substantive = isSubstantive(full) || isSubstantive(stripped);
            if (substantive && (repeatsSeen(full, seen) || repeatsSeen(stripped, seen))) {
                droppedSentences += 1;
                return null;
            }
            if (isSubstantive(full)) seen.push(full);
            if (isSubstantive(stripped) && stripped !== full) seen.push(stripped);
            return line;
        }
        const keptSentences: string[] = [];
        for (const sentence of sentences) {
            const { full, stripped } = sentenceWordSets(sentence);
            const substantive = isSubstantive(full) || isSubstantive(stripped);
            if (!substantive) {
                keptSentences.push(sentence);
                continue;
            }
            if (repeatsSeen(full, seen) || repeatsSeen(stripped, seen)) {
                droppedSentences += 1;
                continue;
            }
            if (isSubstantive(full)) seen.push(full);
            if (isSubstantive(stripped) && stripped !== full) seen.push(stripped);
            keptSentences.push(sentence);
        }
        return keptSentences.length > 0 ? keptSentences.join(' ') : null;
    };
    return { feed, dropped: () => droppedSentences };
};

/** Removes repeats from a list of lines. */
export const dedupeInjectionLines = (
    lines: readonly string[],
): { lines: string[]; droppedSentences: number } => {
    const deduper = createSentenceDeduper();
    const kept: string[] = [];
    for (const line of lines) {
        const keptLine = deduper.feed(line);
        if (keptLine !== null) kept.push(keptLine);
    }
    return { lines: kept, droppedSentences: deduper.dropped() };
};

/** Removes repeats across whole blocks of text. A block with nothing left is dropped. */
export const dedupeInjectionBlocks = (sections: readonly string[]): { blocks: string[]; droppedSentences: number } => {
    const deduper = createSentenceDeduper();
    const blocks: string[] = [];
    for (const section of sections) {
        if (!section?.trim()) continue;
        const kept = section.split('\n')
            .map(l => deduper.feed(l))
            .filter((l): l is string => l !== null);
        const text = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
        if (text) blocks.push(text);
    }
    return { blocks, droppedSentences: deduper.dropped() };
};
