/** Finds memories by words, and writes them as the text an AI model reads. */
import { subjectOf, type ProfileMemoryEntry, type ProfileMemoryKind } from '../facts/fact';
import { memorySectionOf } from '../facts/factSections';
import type { MemoryScope } from './memoryTarget';
import { readGlobalMemories, readProfileMemoriesAny } from './readMemories';

interface ReadOptions {
    scope: MemoryScope;
    profile: string;
    query?: string;
    section?: string;
    kind?: ProfileMemoryKind;
    /** 'all' asks for every memory with its body. */
    slugs?: string[];
    limit?: number;
    includeBody?: boolean;
    /** Nobody is at the screen, so private memories are left out even when asked for by name. */
    unattended?: boolean;
}

interface Match {
    entry: ProfileMemoryEntry;
    owner: string;
    score: number;
    matchedIn: string[];
}

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 200;

/** The whole query counts double. Otherwise a field scores for the share of the words it holds. */
const matchQuery = (entry: ProfileMemoryEntry, query: string): Pick<Match, 'score' | 'matchedIn'> => {
    const fields: Array<[name: string, text: string, weight: number]> = [
        ['slug', entry.slug, 4],
        ['title', entry.title ?? '', 3],
        ['description', entry.description, 3],
        ['aliases', (entry.aliases ?? []).join(' '), 3],
        ['body', entry.body, 1.5],
    ];
    const words = query.split(/\s+/).filter(word => word.length >= 2);
    const matchedIn: string[] = [];
    let score = 0;
    for (const [name, original, weight] of fields) {
        const text = original.toLowerCase();
        const share = text.includes(query) ? 2 : words.filter(word => text.includes(word)).length / Math.max(1, words.length);
        if (share === 0) continue;
        score += weight * share;
        matchedIn.push(name);
    }
    return { score, matchedIn };
};

const describe = ({ entry, owner, matchedIn }: Match, includeBody: boolean): string => [
    `### [${owner}] ${entry.slug}`,
    `title: ${entry.title ?? '(none)'} · section: ${memorySectionOf(entry)} · kind: ${entry.kind} · subject: ${subjectOf(entry)} · updated: ${entry.updatedAt} · version: ${entry.version ?? 1}`,
    `_${entry.description}_`,
    ...(matchedIn.length ? [`matched in: ${matchedIn.join(', ')}`] : []),
    ...(includeBody ? ['', entry.body] : []),
].join('\n');

const labelOf = ({ scope, profile }: ReadOptions): string => {
    if (scope === 'global') return 'global memory';
    return scope === 'all' ? `profile "${profile}" + global memory` : `profile "${profile}" memory`;
};

export const formatScopedMemoryRead = async (options: ReadOptions): Promise<string> => {
    const { scope, profile, kind, unattended } = options;
    const slugs = (options.slugs ?? []).filter(Boolean);
    const askedByName = slugs.length > 0 && !slugs.includes('all');
    const includeBody = options.includeBody === true || slugs.length > 0;
    const section = options.section?.trim().toLowerCase();
    const query = (options.query ?? '').trim().toLowerCase();

    const all = [
        ...(scope === 'global' ? [] : await readProfileMemoriesAny(profile)).map(entry => ({ entry, owner: `profile:${profile}` })),
        ...(scope === 'profile' ? [] : await readGlobalMemories()).map(entry => ({ entry, owner: 'global' })),
    ];
    // Private memories only come when the call names them.
    const isAllowed = ({ slug, sensitive }: ProfileMemoryEntry): boolean =>
        askedByName ? slugs.includes(slug) && !(unattended && sensitive) : !sensitive;
    const matches = all
        .filter(({ entry }) => isAllowed(entry)
            && (!kind || entry.kind === kind)
            && (!options.section || memorySectionOf(entry).toLowerCase() === section))
        .map((row): Match => ({ ...row, ...(query ? matchQuery(row.entry, query) : { score: 1, matchedIn: [] }) }))
        .filter(match => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.min(MAX_LIMIT, Math.max(1, options.limit ?? DEFAULT_LIMIT)));

    const label = labelOf(options);
    if (matches.length === 0) {
        return query ? `No entries in ${label} match "${options.query?.trim()}".` : `No memories stored in ${label} yet.`;
    }
    const hidden = askedByName ? 0 : all.filter(({ entry }) => entry.sensitive).length;
    return [
        `${matches.length} ${matches.length === 1 ? 'entry' : 'entries'} in ${label}:`,
        matches.map(match => describe(match, includeBody)).join('\n\n'),
        hidden > 0 ? `${hidden} sensitive ${hidden === 1 ? 'entry is' : 'entries are'} withheld from bulk reads.` : '',
        includeBody ? '' : 'Bodies omitted — pass slugs or include_body:true to pull full text.',
    ].filter(Boolean).join('\n');
};
