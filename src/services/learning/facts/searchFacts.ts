/** Finds facts by the words they share with a question or with a new fact. No model is used. */

import { contentWords, jaccard, overlap } from '../../../utils/textOverlap';
import { isOpen, slugify, type ProfileMemoryEntry, type ProfileMemoryKind } from './fact';
import { memorySectionOf, normalizeMemorySection } from './factSections';
import { listProfileMemories } from './readFacts';

const DAY_MS = 86_400_000;
const DEFAULT_LIMIT = 12;

const slugWords = (slug: string): Set<string> => contentWords(slug.replace(/-/g, ' '));
const countShared = (a: Set<string>, b: Set<string>): number => [...a].filter(word => b.has(word)).length;
const round = (score: number): number => Math.round(score * 100) / 100;

type MatchedField = 'slug' | 'title' | 'description' | 'alias' | 'body';

interface SearchHit {
    entry: ProfileMemoryEntry;
    score: number;
    /** Where the words were found. */
    matchedIn: MatchedField[];
}

interface SearchOptions {
    /** Without it, every fact matches. */
    query?: string;
    section?: string;
    kind?: ProfileMemoryKind;
    limit?: number;
    /** Also private facts, and ones that the trader never said themselves. */
    includeRestricted?: boolean;
}

/** Points for each field that shares words with the question. The name counts most, and the body least. */
const scoreFields = (entry: ProfileMemoryEntry, words: Set<string>, querySlug: string): Array<[MatchedField, number]> => {
    const isNamed = words.has(slugify(entry.slug)) || entry.slug === querySlug;
    const aliases = (entry.aliases ?? []).reduce((sum, alias) => {
        const text = alias.trim().toLowerCase();
        return sum + (text && words.has(text) ? 3 : countShared(words, contentWords(alias)));
    }, 0);
    const scores: Array<[MatchedField, number]> = [
        ['slug', (isNamed ? 1000 : 0) + countShared(words, slugWords(entry.slug)) * 40],
        ['alias', aliases * 25],
        ['title', countShared(words, contentWords(entry.title ?? '')) * 20],
        ['description', countShared(words, contentWords(entry.description)) * 12],
        ['body', Math.min(10, countShared(words, contentWords(entry.body))) * 3],
    ];
    return scores.filter(([, score]) => score > 0);
};

/** At most 5 points, so a newer fact only wins when both match about equally. */
const newnessPoints = (entry: ProfileMemoryEntry, now: number): number => {
    const days = Math.max(0, (now - Date.parse(entry.updatedAt || entry.createdAt || '')) / DAY_MS);
    return Math.max(0, 5 - days / 30);
};

/** The best matches first. */
export const searchProfileMemories = (options: SearchOptions = {}, username?: string): SearchHit[] => {
    const query = (options.query ?? '').trim();
    const words = contentWords(query);
    const section = normalizeMemorySection(options.section)?.toLowerCase();
    const now = Date.now();
    const hits = listProfileMemories(username).flatMap((entry): SearchHit[] => {
        if (!options.includeRestricted && !isOpen(entry)) return [];
        if (options.kind && entry.kind !== options.kind) return [];
        if (section && memorySectionOf(entry).toLowerCase() !== section) return [];
        const fields = scoreFields(entry, words, slugify(query));
        if (words.size > 0 && fields.length === 0) return [];
        const points = words.size > 0 ? fields.reduce((sum, [, score]) => sum + score, 0) : 1;
        return [{ entry, score: round(points + newnessPoints(entry, now)), matchedIn: words.size > 0 ? fields.map(([field]) => field) : [] }];
    });
    return hits
        .sort((a, b) => b.score - a.score || String(b.entry.updatedAt).localeCompare(String(a.entry.updatedAt)))
        .slice(0, Math.max(1, Math.min(200, options.limit ?? DEFAULT_LIMIT)));
};

export const MEMORY_DUPLICATE_SCORE_MIN = 0.62;

interface SimilarFact {
    slug: string;
    title?: string;
    description: string;
    score: number;
    reason: string;
}

/** The saved fact that already says about the same, if there is one. Then that one should be changed. */
export const findSimilarMemory = (
    candidate: { title?: string; description: string; body: string }, username?: string, excludeSlug?: string,
): SimilarFact | null => {
    const description = contentWords(candidate.description);
    const title = contentWords(candidate.title ?? '');
    const body = contentWords(candidate.body);
    let best: { fact: ProfileMemoryEntry; score: number; reason: string } | null = null;
    for (const fact of listProfileMemories(username)) {
        if (excludeSlug && fact.slug === excludeSlug) continue;
        const descriptionScore = overlap(description, contentWords(fact.description));
        const bodyScore = overlap(body, contentWords(fact.body));
        const titleScore = jaccard(title, fact.title === undefined ? slugWords(fact.slug) : contentWords(fact.title));
        const score = descriptionScore * 0.5 + bodyScore * 0.35 + titleScore * 0.15;
        if (score < MEMORY_DUPLICATE_SCORE_MIN || (best && score <= best.score)) continue;
        const reason = descriptionScore >= 0.6 ? 'the description names the same fact'
            : bodyScore >= 0.6 ? 'the body already carries this'
                : 'the title and description overlap';
        best = { fact, score, reason };
    }
    if (!best) return null;
    const { fact, score, reason } = best;
    return { slug: fact.slug, ...(fact.title ? { title: fact.title } : {}), description: fact.description, score: round(score), reason };
};
