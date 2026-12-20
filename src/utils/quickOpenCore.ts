/**
 * quickOpenCore — recent-first + transcript-snippet Quick Open engine
 * ported from OpenCode's `features/switcher/src/quick_open.rs`.
 *
 * Empty query lists the top 5 most recent sessions/symbols immediately;
 * typing fuzzy-matches across session titles, message transcript snippets,
 * symbols, and skills in one ranked list.
 */

export const QUICK_OPEN_RECENT_LIMIT = 5;

export interface QuickOpenSessionInput {
    readonly id: string;
    readonly title: string;
    readonly symbol?: string;
    readonly updatedAt: number;
    readonly messages?: readonly string[];
}

export interface QuickOpenSkillInput {
    readonly slug: string;
    readonly name: string;
    readonly description?: string;
}

export type QuickOpenItem =
    | {
        readonly kind: 'session';
        readonly id: string;
        readonly title: string;
        readonly symbol?: string;
        readonly updatedAt: number;
        readonly snippet: string | null;
        readonly score: number;
    }
    | {
        readonly kind: 'symbol';
        readonly id: string;
        readonly symbol: string;
        readonly score: number;
    }
    | {
        readonly kind: 'skill';
        readonly id: string;
        readonly slug: string;
        readonly title: string;
        readonly description: string;
        readonly score: number;
    };

/** Extract a concise ~90-char snippet centered around `query` inside `text`. */
export function extractMatchSnippet(text: string, query: string, maxChars = 92): string | null {
    const cleanQ = query.trim().toLowerCase();
    if (!cleanQ || !text) return null;
    const flat = text.replace(/\s+/g, ' ').trim();
    const idx = flat.toLowerCase().indexOf(cleanQ);
    if (idx < 0) return null;
    const pad = Math.max(16, Math.floor((maxChars - cleanQ.length) / 2));
    const start = Math.max(0, idx - pad);
    const end = Math.min(flat.length, idx + cleanQ.length + pad);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < flat.length ? '…' : '';
    return `${prefix}${flat.slice(start, end).trim()}${suffix}`;
}

export function searchQuickOpen(input: {
    readonly query: string;
    readonly sessions: readonly QuickOpenSessionInput[];
    readonly symbols?: readonly string[];
    readonly skills?: readonly QuickOpenSkillInput[];
    readonly recentLimit?: number;
}): QuickOpenItem[] {
    const q = input.query.trim().toLowerCase();
    const recentLimit = input.recentLimit ?? QUICK_OPEN_RECENT_LIMIT;

    if (!q) {
        return [...input.sessions]
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, recentLimit)
            .map(s => ({
                kind: 'session' as const,
                id: s.id,
                title: s.title,
                symbol: s.symbol,
                updatedAt: s.updatedAt,
                snippet: null,
                score: 100,
            }));
    }

    const out: QuickOpenItem[] = [];

    for (const s of input.sessions) {
        const titleLow = s.title.toLowerCase();
        const symLow = (s.symbol ?? '').toLowerCase();
        let snippet: string | null = null;
        if (s.messages) {
            for (let i = s.messages.length - 1; i >= 0; i--) {
                const hit = extractMatchSnippet(s.messages[i], q);
                if (hit) {
                    snippet = hit;
                    break;
                }
            }
        }
        const titleHit = titleLow.includes(q);
        const symHit = symLow.includes(q);
        if (!titleHit && !symHit && !snippet) continue;
        const score = (titleLow.startsWith(q) ? 120 : titleHit ? 95 : 0)
            + (symHit ? 40 : 0)
            + (snippet ? 60 : 0);
        out.push({
            kind: 'session',
            id: s.id,
            title: s.title,
            symbol: s.symbol,
            updatedAt: s.updatedAt,
            snippet,
            score,
        });
    }

    for (const sym of input.symbols ?? []) {
        const low = sym.toLowerCase();
        if (!low.includes(q)) continue;
        out.push({
            kind: 'symbol',
            id: `sym:${sym}`,
            symbol: sym,
            score: low.startsWith(q) ? 110 : 75,
        });
    }

    for (const sk of input.skills ?? []) {
        const slugLow = sk.slug.toLowerCase();
        const nameLow = sk.name.toLowerCase();
        const descLow = (sk.description ?? '').toLowerCase();
        if (!slugLow.includes(q) && !nameLow.includes(q) && !descLow.includes(q)) continue;
        out.push({
            kind: 'skill',
            id: `skill:${sk.slug}`,
            slug: sk.slug,
            title: sk.name,
            description: sk.description ?? '',
            score: slugLow.startsWith(q) ? 105 : 70,
        });
    }

    return out.sort((a, b) => b.score - a.score);
}
