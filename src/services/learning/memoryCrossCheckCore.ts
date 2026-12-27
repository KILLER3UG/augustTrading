/**
 * Finds facts about the trader that also stand in USER.md or MEMORY.md. It only reports them: which copy to keep is the
 * trader's choice.
 */

import { contentWords, overlap } from '../../utils/textOverlap';

export interface CrossStoreFact {
    slug: string;
    title?: string;
    description: string;
    body: string;
}

export interface CrossStoreDuplicate {
    factSlug: string;
    /** The line in USER.md or MEMORY.md. */
    curatedLine: string;
    /** Share of the shorter one's words that are also in the other, 0 to 1. */
    containment: number;
    sharedWords: string[];
}

/** Below this, two texts may only share a coin or the word "risk". */
export const CROSS_STORE_MIN_SHARED = 3;
export const CROSS_STORE_MIN_CONTAINMENT = 0.6;

const bulletLines = (curatedText: string): string[] =>
    (curatedText || '')
        .split(/\r?\n/)
        .map(line => /^\s*[-*]\s+(.+)$/.exec(line)?.[1]?.trim() ?? '')
        .filter(line => line.length >= 10);

export const findCrossStoreMemoryDuplicates = (
    facts: readonly CrossStoreFact[],
    curatedText: string,
): CrossStoreDuplicate[] => {
    const bullets = bulletLines(curatedText);
    if (bullets.length === 0) return [];
    const bulletWords = bullets.map(line => ({ line, words: contentWords(line) }));
    const out: CrossStoreDuplicate[] = [];
    const seen = new Set<string>();
    for (const fact of facts) {
        const factWords = contentWords(
            [fact.title ?? '', fact.description ?? '', fact.body ?? ''].join(' ').trim(),
        );
        if (factWords.size < CROSS_STORE_MIN_SHARED) continue;
        for (const bullet of bulletWords) {
            if (bullet.words.size < CROSS_STORE_MIN_SHARED) continue;
            const shared = [...factWords].filter(word => bullet.words.has(word)).sort();
            if (shared.length < CROSS_STORE_MIN_SHARED) continue;
            const containment = overlap(factWords, bullet.words);
            if (containment < CROSS_STORE_MIN_CONTAINMENT) continue;
            const key = `${fact.slug}\u0000${bullet.line}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({
                factSlug: fact.slug,
                curatedLine: bullet.line,
                containment,
                sharedWords: shared,
            });
        }
    }
    return out.sort((a, b) => b.containment - a.containment || a.factSlug.localeCompare(b.factSlug));
};

/** For the weekly report. */
export const formatCrossStoreDuplicatesForReport = (
    duplicates: readonly CrossStoreDuplicate[],
    limit = 5,
): string[] =>
    duplicates.slice(0, Math.max(0, limit)).map(d =>
        `- "${d.factSlug}" overlaps USER.md/MEMORY.md: "${d.curatedLine.slice(0, 120)}" `
        + `(${Math.round(d.containment * 100)}% shared: ${d.sharedWords.slice(0, 6).join(', ')})`,
    );
