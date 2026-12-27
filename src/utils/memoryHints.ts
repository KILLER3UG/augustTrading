/**
 * Finds memories and skills that match the trader's message by its words, and attaches them. A model may not think of
 * looking them up itself. A memory comes with its text, two at most and never a sensitive one. A skill comes only by
 * name.
 */

/** Words of four letters or more. `user-btc-scalps` counts as three words. */
const tokensOf = (text: string): Set<string> =>
    new Set((text.toLowerCase().replace(/-/g, ' ').match(/[a-z][a-z0-9]{3,}/g) ?? [])
        .filter(t => !/^\d+$/.test(t))
        .map(t => t.replace(/s$/, '')));

/**
 * A memory matches when all words of its name are in the message, or one long word of its description. A plural `s` is
 * ignored.
 */
const STOP_WORDS = new Set(['user', 'feedback', 'project', 'reference', 'memory', 'note', 'the', 'and']);

const matches = (messageTokens: Set<string>, slug: string, description?: string): boolean => {
    const slugWords = [...tokensOf(slug)].filter(w => w.length >= 3 && !STOP_WORDS.has(w));
    if (slugWords.length > 0 && slugWords.every(w => messageTokens.has(w))) return true;
    const descWords = [...tokensOf(description ?? '')].filter(w => w.length >= 5);
    return descWords.some(w => messageTokens.has(w));
};

/**
 * A skill matches by its name, or by two long words of its description. The part after "Do NOT use" doesn't count. One
 * word such as "price" would match every skill.
 */
const SKILL_DESC_MIN_HITS = 2;

const skillMatches = (messageTokens: Set<string>, slug: string, description?: string): boolean => {
    if (matches(messageTokens, slug)) return true;
    const desc = description ?? '';
    const cut = desc.search(/\bdo\s+not\s+use\b/i);
    const positive = cut >= 0 ? desc.slice(0, cut) : desc;
    const words = [...tokensOf(positive)].filter(w => w.length >= 5 && !STOP_WORDS.has(w));
    return words.filter(w => messageTokens.has(w)).length >= SKILL_DESC_MIN_HITS;
};

type SkillHintRow = string | { slug: string; description?: string };

interface MemoryHintRow {
    slug: string;
    description?: string;
    /** More words that match. */
    aliases?: string[];
    /** Never attached. The trader has to ask for it. */
    sensitive?: boolean;
    body?: string;
}

/** A long note in front of the question would distract the model. */
export const MEMORY_PRE_READ_MAX = 2;
export const MEMORY_PRE_READ_CHARS = 240;
const SKILL_HINT_MAX = 2;

const clip = (text: string, max: number): string =>
    text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/** Empty when nothing matches. */
export const buildMemoryHints = (
    message: string,
    memories: readonly MemoryHintRow[],
    skillRows: readonly SkillHintRow[],
): string[] => {
    const msg = tokensOf(message);
    if (msg.size === 0) return [];
    const lines: string[] = [];
    for (const m of memories.slice(0, 60)) {
        if (lines.length >= MEMORY_PRE_READ_MAX) break;
        if (m.sensitive) continue;
        if (!matches(msg, m.slug, m.description) && !(m.aliases ?? []).some(a => matches(msg, a))) continue;
        const body = (m.body ?? '').trim();
        lines.push(body
            ? `memory you already hold — "${m.slug}": ${clip(body, MEMORY_PRE_READ_CHARS)}`
            : `memory_read {"slugs":["${m.slug}"]} before answering (load it with load_tools if it is not on this turn) — the index says it may change this answer.`);
    }
    const skills: string[] = [];
    for (const row of skillRows.slice(0, 60)) {
        if (skills.length >= SKILL_HINT_MAX) break;
        const slug = typeof row === 'string' ? row : row.slug;
        const description = typeof row === 'string' ? undefined : row.description;
        if (skillMatches(msg, slug, description)) skills.push(`skill_view {"skill":"${slug}"} before acting — its description matches this task.`);
    }
    return [...lines, ...skills];
};
