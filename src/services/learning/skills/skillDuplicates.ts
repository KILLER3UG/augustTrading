/** Finds skills that say the same thing. A second copy is refused, so that the model improves the first one. */

import { contentWords, jaccard, overlap } from '../../../utils/textOverlap';
import { skillLibraryVersion, type SkillFile } from './skillFiles';

/** From this score up, two skills count as the same one in other words. */
export const DUPLICATE_SCORE_MIN = 0.5;
const MAX_CACHED_VERSIONS = 4;

export interface DuplicateMatch {
    slug: string;
    name: string;
    description: string;
    score: number;
    reason: string;
}

interface SkillText {
    name: string;
    description: string;
    body: string;
}
type SkillWords = Record<keyof SkillText, Set<string>>;
type Tokenizer = (text: string) => Set<string>;

const wordsOf = ({ name, description, body }: SkillText, tokenize: Tokenizer = contentWords): SkillWords =>
    ({ name: tokenize(name), description: tokenize(description), body: tokenize(body || '') });

/** The words of every skill, by library version. One turn compares with the same library several times. */
const cache = new Map<string, ReadonlyMap<string, SkillWords>>();

const libraryWords = (skills: readonly SkillFile[], version: string, tokenize?: Tokenizer): ReadonlyMap<string, SkillWords> => {
    const cached = cache.get(version);
    if (cached) return cached;
    const words = new Map(skills.map(skill => [skill.slug, wordsOf(skill, tokenize)]));
    cache.set(version, words);
    for (const old of [...cache.keys()].slice(0, -MAX_CACHED_VERSIONS)) cache.delete(old);
    return words;
};

const reasonFor = (description: number, body: number): string => {
    if (description >= 0.5) return 'the description names the same trigger';
    return body >= 0.5 ? 'the procedure is the same work' : 'the name and trigger overlap';
};

/** The skills that are too much like this one, the closest first. The description counts most, because it says when to use it. */
export const nearDuplicates = (
    candidate: SkillText,
    existing: SkillFile[],
    excludeSlug?: string,
    /** Only for tests, to count how often the library is read. */
    deps?: { tokenize?: Tokenizer; version?: string },
): DuplicateMatch[] => {
    const words = wordsOf(candidate);
    const library = libraryWords(existing, deps?.version ?? skillLibraryVersion(existing), deps?.tokenize);
    return existing
        .filter(skill => !excludeSlug || skill.slug !== excludeSlug)
        .map(skill => {
            const other = library.get(skill.slug) ?? wordsOf(skill);
            const description = overlap(words.description, other.description);
            const body = overlap(words.body, other.body);
            const score = description * 0.55 + body * 0.25 + jaccard(words.name, other.name) * 0.2;
            return { slug: skill.slug, name: skill.name, description: skill.description, score, reason: reasonFor(description, body) };
        })
        .filter(match => match.score >= DUPLICATE_SCORE_MIN)
        .sort((a, b) => b.score - a.score);
};
