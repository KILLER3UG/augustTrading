/**
 * Compares two texts by the words they share. Skills and saved facts both use it, so the same text counts as a copy in both.
 *
 * `overlap` divides by the shorter text, and `jaccard` by all the words of both. A short text that says only what a longer one
 * already says gets a high `overlap` but a low `jaccard`.
 */

/** Words that say nothing about the subject. With them, all skills would look alike. */
const STOPWORDS = new Set([
    'a', 'about', 'after', 'all', 'also', 'am', 'an', 'and', 'any', 'are', 'as',
    'at', 'be', 'been', 'before', 'being', 'but', 'by', 'can', 'could', 'did',
    'do', 'does', 'for', 'from', 'get', 'had', 'has', 'have', 'how', 'i', 'if',
    'in', 'into', 'is', 'it', 'its', 'not', 'of', 'on', 'once', 'only', 'or',
    'should', 'so', 'than', 'that', 'the', 'their', 'then', 'there', 'these',
    'this', 'to', 'was', 'were', 'when', 'where', 'which', 'while', 'who',
    'will', 'with', 'would', 'you', 'your',
    'use', 'used', 'uses', 'using', 'skill', 'skills', 'note', 'notes',
]);

export const contentWords = (text: string): Set<string> => {
    const out = new Set<string>();
    for (const raw of (text || '').toLowerCase().split(/[^a-z0-9%$.-]+/)) {
        const word = raw.replace(/^[.-]+|[.-]+$/g, '');
        if (word.length >= 2 && !STOPWORDS.has(word)) out.add(word);
    }
    return out;
};

export const jaccard = (a: Set<string>, b: Set<string>): number => {
    if (a.size === 0 || b.size === 0) return 0;
    let shared = 0;
    for (const word of a) if (b.has(word)) shared += 1;
    const union = a.size + b.size - shared;
    return union === 0 ? 0 : shared / union;
};

/** The part of the shorter text that the other one also has, from 0 to 1. */
export const overlap = (a: Set<string>, b: Set<string>): number => {
    if (a.size === 0 || b.size === 0) return 0;
    let shared = 0;
    for (const word of a) if (b.has(word)) shared += 1;
    return shared / Math.min(a.size, b.size);
};
