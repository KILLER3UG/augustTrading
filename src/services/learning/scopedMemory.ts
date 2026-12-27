/**
 * scopedMemory — global shared memory (`global_memory_v1`) and cross-profile
 * memory access (`profile_memory_ext_v1_<user>` + read-only reads of other
 * profiles' notebooks) without disturbing the active user's MemoryFilesService
 * singleton.
 */

import { getPreference, setPreference } from '../infrastructure/PreferencesService';
import { getActiveUsername } from '../../utils/activeUser';
import { getHarnessSettings } from '../../utils/harnessSettings';
import { explicitlyRequestedDelete, filterMemoryWrite } from '../../utils/memoryWriteFilters';
import { contentWords, jaccard } from '../../utils/textOverlap';
import { normalizeKind, normalizeSubject, slugify, subjectOf, type ProfileMemoryEntry, type ProfileMemoryKind } from './facts/fact';
import { memorySectionOf } from './facts/factSections';
import { flushProfileMemoryWrites } from './facts/factStore';
import { listProfileMemories } from './facts/readFacts';
import { rememberProfileMemory } from './facts/writeFacts';
import { getMemoryFilesOwner, type MemoryFilesStore } from './notebook/notebookState';

export type MemoryScope = 'profile' | 'global' | 'all';

export const GLOBAL_MEMORY_KEY = 'global_memory_v1';
export const PROFILE_EXT_MEMORY_PREFIX = 'profile_memory_ext_v1_';
const MEMORY_KEY_PREFIX = 'memory_files_v1_';
const FACTS_FOLDER_NAME = 'facts';
const FACTS_SCHEMA = 'profile-fact-1';
const SIMILARITY_THRESHOLD = 0.62;

type StoredNotebookFile = { folderId?: string | null; content: string };

export const profileExtKey = (username: string): string => `${PROFILE_EXT_MEMORY_PREFIX}${username}`;

let scopedWriteChain: Promise<unknown> = Promise.resolve();
const withScopedLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = scopedWriteChain.then(fn, fn);
    scopedWriteChain = next.then(() => undefined, () => undefined);
    return next;
};

let globalCache: ProfileMemoryEntry[] | null = null;
let globalWriteSeq = 0;

/** Parse a `facts/<slug>.md` markdown file from any stored notebook blob. */
export const parseFactMarkdown = (content: string): ProfileMemoryEntry | null => {
    const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!m) return null;
    const meta: Record<string, string> = {};
    for (const line of m[1].split('\n')) {
        const kv = line.match(/^([a-zA-Z]+):\s*(.*)$/);
        if (kv) meta[kv[1].trim()] = kv[2].trim();
    }
    if (meta.schema !== FACTS_SCHEMA) return null;
    const kind = normalizeKind(meta.kind);
    if (!meta.slug || !meta.description || !kind) return null;
    let body = content.slice(m[0].length);
    if (body.startsWith('\n')) body = body.slice(1);
    body = body.replace(/\n$/, '');
    if (!body) return null;
    const version = Number.parseInt(meta.version ?? '', 10);
    return {
        slug: meta.slug, description: meta.description, kind, body,
        createdAt: meta.created || '', updatedAt: meta.updated || meta.created || '',
        ...(Number.isFinite(version) && version > 0 ? { version } : {}),
        ...(meta.title ? { title: meta.title } : {}),
        ...(meta.source ? { source: meta.source as ProfileMemoryEntry['source'] } : {}),
        ...(meta.author === 'trader' || meta.author === 'model' ? { author: meta.author } : {}),
        ...(meta.tag === 'stated' || meta.tag === 'observed' || meta.tag === 'inferred' ? { tag: meta.tag } : {}),
        ...(normalizeSubject(meta.subject) ? { subject: normalizeSubject(meta.subject)! } : {}),
        ...(meta.section ? { section: meta.section } : {}),
        ...(meta.sensitive === 'true' ? { sensitive: true } : {}),
        ...(meta.aliases ? { aliases: meta.aliases.split(',').map(a => a.trim()).filter(Boolean) } : {}),
        ...(meta.session ? { sourceSession: meta.session } : {}),
        ...(meta.deleted ? { deletedAt: meta.deleted } : {}),
        ...(meta.invalidatedAt ? { invalidatedAt: meta.invalidatedAt } : {}),
    };
};

const readJsonEntryArray = async (key: string): Promise<ProfileMemoryEntry[]> => {
    const raw = await getPreference(key);
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((e): e is ProfileMemoryEntry =>
            !!e && typeof e === 'object' && typeof e.slug === 'string' && typeof e.description === 'string' && typeof e.body === 'string');
    } catch { return []; }
};

const writeJsonEntryArray = async (key: string, rows: ProfileMemoryEntry[]): Promise<boolean> => {
    try {
        await setPreference(key, JSON.stringify(rows));
        if (key === GLOBAL_MEMORY_KEY) { globalWriteSeq += 1; globalCache = rows; }
        return true;
    } catch { return false; }
};

const isLive = (e: ProfileMemoryEntry): boolean => !e.deletedAt && !e.invalidatedAt;

/** Read another profile's `facts/` entries from Preferences without touching the active notebook cache. */
const readNotebookFactsFromDisk = async (username: string): Promise<ProfileMemoryEntry[]> => {
    const raw = await getPreference(`${MEMORY_KEY_PREFIX}${username}`);
    if (!raw) return [];
    let store: MemoryFilesStore | null;
    try { store = JSON.parse(raw) as MemoryFilesStore; } catch { return []; }
    if (!store || !Array.isArray(store.folders) || !Array.isArray(store.files)) return [];
    const folderId = store.folders.find(f => f.name === FACTS_FOLDER_NAME)?.id;
    if (!folderId) return [];
    const files: StoredNotebookFile[] = [...store.files];
    if (store.version === 2 && store.shards) {
        for (const meta of Object.values(store.shards)) {
            const shardRaw = await getPreference(meta.key);
            if (!shardRaw) continue;
            try {
                const shard = JSON.parse(shardRaw) as { files?: unknown };
                if (Array.isArray(shard.files)) files.push(...(shard.files as StoredNotebookFile[]));
            } catch { /* skip unreadable shard */ }
        }
    }
    return files
        .filter(f => f.folderId === folderId)
        .map(f => parseFactMarkdown(f.content))
        .filter((e): e is ProfileMemoryEntry => e !== null);
};

const mergeEntries = (primary: ProfileMemoryEntry[], overlay: ProfileMemoryEntry[]): ProfileMemoryEntry[] => {
    const bySlug = new Map<string, ProfileMemoryEntry>();
    for (const row of primary) bySlug.set(row.slug, row);
    for (const row of overlay) {
        const cur = bySlug.get(row.slug);
        if (!cur || (row.updatedAt || '') >= (cur.updatedAt || '') || !!row.deletedAt) bySlug.set(row.slug, row);
    }
    return Array.from(bySlug.values()).filter(isLive);
};

export const readGlobalMemories = async (): Promise<ProfileMemoryEntry[]> => {
    const seqBefore = globalWriteSeq;
    const rows = await readJsonEntryArray(GLOBAL_MEMORY_KEY);
    if (seqBefore === globalWriteSeq) globalCache = rows;
    return rows.filter(isLive);
};

export const primeGlobalMemoryCache = async (): Promise<void> => { await readGlobalMemories(); };

/** Reconcile any memories written to `username` while it was inactive into its active notebook. */
export const syncExtMemoriesToActiveNotebook = async (username: string): Promise<void> => {
    if (!username || getMemoryFilesOwner() !== username) return;
    await withScopedLock(async () => {
        const ext = await readJsonEntryArray(profileExtKey(username));
        if (ext.length === 0) return;
        for (const row of ext) {
            if (!isLive(row)) continue;
            rememberProfileMemory({
                slug: row.slug, title: row.title, description: row.description, kind: row.kind, body: row.body,
                source: row.source ?? 'model', author: row.author ?? 'model', tag: row.tag ?? 'stated',
                sensitive: row.sensitive, aliases: row.aliases, subject: row.subject, section: row.section,
                sourceSession: row.sourceSession, sourceTurnId: row.sourceTurnId,
            }, username);
        }
        const landed = await flushProfileMemoryWrites();
        if (landed.ok) await writeJsonEntryArray(profileExtKey(username), []);
    });
};

export const buildGlobalMemoryIndexSync = (): string => {
    const rows = (globalCache ?? []).filter(e => isLive(e) && !e.sensitive);
    if (rows.length === 0) return '';
    return [
        '### Global shared memory (visible to all profiles)',
        ...rows.map(e => `- [${e.kind}] \`${e.slug}\` (v${e.version ?? 1}): ${e.description}`),
    ].join('\n');
};

/** Read active memories for ANY profile (active or inactive) without mutating the loaded notebook. */
export const readProfileMemoriesAny = async (username: string): Promise<ProfileMemoryEntry[]> => {
    const base = getMemoryFilesOwner() === username
        ? listProfileMemories(username)
        : await readNotebookFactsFromDisk(username);
    return mergeEntries(base, await readJsonEntryArray(profileExtKey(username)));
};

const scoreEntry = (entry: ProfileMemoryEntry, query: string): { score: number; matchedIn: string[] } => {
    const q = query.trim().toLowerCase();
    if (!q) return { score: 1, matchedIn: [] };
    const matchedIn: string[] = [];
    let score = 0;
    const hay: Array<[string, string, number]> = [
        ['slug', entry.slug.toLowerCase(), 4], ['title', (entry.title ?? '').toLowerCase(), 3],
        ['description', entry.description.toLowerCase(), 3], ['aliases', (entry.aliases ?? []).join(' ').toLowerCase(), 3],
        ['body', entry.body.toLowerCase(), 1.5],
    ];
    const terms = q.split(/\s+/).filter(t => t.length >= 2);
    for (const [label, text, weight] of hay) {
        if (!text) continue;
        if (text.includes(q)) { score += weight * 2; matchedIn.push(label); continue; }
        const hits = terms.filter(t => text.includes(t)).length;
        if (hits > 0) { score += weight * (hits / Math.max(1, terms.length)); matchedIn.push(label); }
    }
    return { score, matchedIn };
};

export interface ReadScopedMemoryOptions {
    scope: MemoryScope; profile: string; query?: string; section?: string;
    kind?: ProfileMemoryKind; slugs?: string[]; limit?: number; includeBody?: boolean; unattended?: boolean;
}

export const formatScopedMemoryRead = async (opts: ReadScopedMemoryOptions): Promise<string> => {
    const rows: Array<{ entry: ProfileMemoryEntry; scope: 'profile' | 'global'; owner: string }> = [];
    if (opts.scope === 'profile' || opts.scope === 'all') {
        for (const entry of await readProfileMemoriesAny(opts.profile)) rows.push({ entry, scope: 'profile', owner: opts.profile });
    }
    if (opts.scope === 'global' || opts.scope === 'all') {
        for (const entry of await readGlobalMemories()) rows.push({ entry, scope: 'global', owner: 'global' });
    }
    const slugs = (opts.slugs ?? []).filter(Boolean);
    const askedByName = slugs.length > 0 && !slugs.includes('all');
    const includeBody = opts.includeBody === true || slugs.includes('all') || askedByName;
    const heldSensitive = rows.filter(r => r.entry.sensitive).length;
    let filtered = rows.filter(r => askedByName ? (slugs.includes(r.entry.slug) && (!opts.unattended || !r.entry.sensitive)) : !r.entry.sensitive);
    if (opts.kind) filtered = filtered.filter(r => r.entry.kind === opts.kind);
    if (opts.section) {
        const want = opts.section.trim().toLowerCase();
        filtered = filtered.filter(r => memorySectionOf(r.entry).toLowerCase() === want);
    }
    const q = (opts.query ?? '').trim();
    const scored = filtered.map(r => ({ ...r, ...scoreEntry(r.entry, q) })).filter(r => !q || r.score > 0);
    if (q) scored.sort((a, b) => b.score - a.score);
    const picked = scored.slice(0, Math.min(200, Math.max(1, opts.limit ?? 24)));
    const scopeLabel = opts.scope === 'global' ? 'global memory'
        : opts.scope === 'all' ? `profile "${opts.profile}" + global memory` : `profile "${opts.profile}" memory`;
    if (picked.length === 0) return q ? `No entries in ${scopeLabel} match "${q}".` : `No memories stored in ${scopeLabel} yet.`;
    const rendered = picked.map(({ entry, scope, owner, matchedIn }) => [
        `### [${scope === 'global' ? 'global' : `profile:${owner}`}] ${entry.slug}`,
        `title: ${entry.title ?? '(none)'} · section: ${memorySectionOf(entry)} · kind: ${entry.kind} · subject: ${subjectOf(entry)} · updated: ${entry.updatedAt} · version: ${entry.version ?? 1}`,
        `_${entry.description}_`,
        ...(matchedIn.length ? [`matched in: ${matchedIn.join(', ')}`] : []),
        ...(includeBody ? ['', entry.body] : []),
    ].join('\n'));
    return [
        `${picked.length} ${picked.length === 1 ? 'entry' : 'entries'} in ${scopeLabel}:`, '', rendered.join('\n\n'),
        !askedByName && heldSensitive > 0 ? `${heldSensitive} sensitive entr${heldSensitive === 1 ? 'y is' : 'ies are'} withheld from bulk reads.` : '',
        includeBody ? '' : 'Bodies omitted — pass slugs or include_body:true to pull full text.',
    ].filter(Boolean).join('\n');
};

export interface ScopedWriteInput {
    slug?: string; title?: string; kind: ProfileMemoryKind; description: string; body: string;
    aliases?: string[]; subject?: ProfileMemoryEntry['subject']; section?: string;
    ifVersion?: number; sourceSession?: string; sourceTurnId?: string;
}

const storageKeyForTarget = (scope: 'profile' | 'global', profile: string): string =>
    scope === 'global' ? GLOBAL_MEMORY_KEY : profileExtKey(profile);

const checkWritePolicy = (text: string): { ok: true; sensitive: boolean } | { ok: false; error: string } => {
    const verdict = filterMemoryWrite(text);
    if (verdict.refused) return { ok: false, error: verdict.refused };
    if (verdict.sensitive && getHarnessSettings().sensitiveMemoryEnabled !== true) {
        return { ok: false, error: 'sensitive-category fact and sensitive-memory setting is off' };
    }
    return { ok: true, sensitive: verdict.sensitive };
};

export const addScopedMemory = async (
    target: { scope: 'profile' | 'global'; profile: string },
    input: ScopedWriteInput,
): Promise<{ ok: true; entry: ProfileMemoryEntry; created: boolean } | { ok: false; error: string; conflict?: ProfileMemoryEntry }> => {
    const policy = checkWritePolicy(`${input.description}\n${input.body}`);
    if (!policy.ok) return policy;
    const slug = slugify(input.slug || input.title || input.description);
    if (!slug) return { ok: false, error: 'could not derive a valid slug' };
    const key = storageKeyForTarget(target.scope, target.profile);
    return withScopedLock(async () => {
        const rows = await readJsonEntryArray(key);
        const visible = target.scope === 'profile' ? await readProfileMemoriesAny(target.profile) : rows.filter(isLive);
        const now = new Date().toISOString();
        const cur = visible.find(r => r.slug === slug);
        if (cur) {
            if (typeof input.ifVersion === 'number' && (cur.version ?? 1) !== input.ifVersion) {
                return { ok: false, error: 'version conflict', conflict: cur };
            }
            const next: ProfileMemoryEntry = {
                ...cur, description: input.description.slice(0, 160), kind: input.kind, body: input.body,
                ...(input.title ? { title: input.title.slice(0, 60) } : {}),
                ...(policy.sensitive || cur.sensitive ? { sensitive: true } : {}),
                ...(input.aliases ? { aliases: input.aliases.slice(0, 8) } : {}),
                ...(input.subject ? { subject: input.subject } : {}),
                ...(input.section ? { section: input.section } : {}),
                updatedAt: now, version: (cur.version ?? 1) + 1,
                previous: { body: cur.body, description: cur.description, updatedAt: cur.updatedAt },
            };
            const idx = rows.findIndex(r => r.slug === slug);
            if (idx >= 0) rows[idx] = next; else rows.push(next);
            return (await writeJsonEntryArray(key, rows)) ? { ok: true, entry: next, created: false } : { ok: false, error: 'storage write failed' };
        }
        const candWords = contentWords(`${input.title ?? ''} ${input.description} ${input.body}`);
        for (const r of visible) {
            const score = jaccard(candWords, contentWords(`${r.title ?? ''} ${r.description} ${r.body}`));
            if (score >= SIMILARITY_THRESHOLD) {
                return { ok: false, error: `"${r.slug}" already covers this (similarity ${score.toFixed(2)}). Use memory_update on "${r.slug}".` };
            }
        }
        const entry: ProfileMemoryEntry = {
            slug, description: input.description.slice(0, 160), kind: input.kind, body: input.body,
            source: 'model', author: 'model', tag: 'stated', createdAt: now, updatedAt: now, validFrom: now, version: 1,
            ...(input.title ? { title: input.title.slice(0, 60) } : {}),
            ...(policy.sensitive ? { sensitive: true } : {}),
            ...(input.aliases ? { aliases: input.aliases.slice(0, 8) } : {}),
            ...(input.subject ? { subject: input.subject } : {}),
            ...(input.section ? { section: input.section } : {}),
            ...(input.sourceSession ? { sourceSession: input.sourceSession } : {}),
            ...(input.sourceTurnId ? { sourceTurnId: input.sourceTurnId } : {}),
        };
        rows.push(entry);
        return (await writeJsonEntryArray(key, rows)) ? { ok: true, entry, created: true } : { ok: false, error: 'storage write failed' };
    });
};

export const updateScopedMemory = async (
    target: { scope: 'profile' | 'global'; profile: string },
    input: {
        slug: string; mode: 'replace' | 'append' | 'patch'; ifVersion: number;
        body?: string; oldStr?: string; newStr?: string; title?: string;
        description?: string; aliases?: string[]; section?: string;
    },
): Promise<{ ok: true; entry: ProfileMemoryEntry; mode: string } | { ok: false; error: string; current?: ProfileMemoryEntry }> => {
    const key = storageKeyForTarget(target.scope, target.profile);
    return withScopedLock(async () => {
        const rows = await readJsonEntryArray(key);
        const visible = target.scope === 'profile' ? await readProfileMemoriesAny(target.profile) : rows.filter(isLive);
        const cur = visible.find(r => r.slug === input.slug);
        if (!cur) return { ok: false, error: `no memory with slug "${input.slug}"` };
        if ((cur.version ?? 1) !== input.ifVersion) return { ok: false, error: 'version conflict', current: cur };
        let nextBody: string;
        if (input.mode === 'replace') {
            if (!input.body) return { ok: false, error: 'body is required for replace mode' };
            nextBody = input.body;
        } else if (input.mode === 'append') {
            if (!input.body) return { ok: false, error: 'body is required for append mode' };
            nextBody = `${cur.body}\n\n${input.body}`;
        } else {
            if (!input.oldStr || input.newStr === undefined) return { ok: false, error: 'old_str and new_str are required for patch mode' };
            const first = cur.body.indexOf(input.oldStr);
            if (first < 0 || cur.body.indexOf(input.oldStr, first + 1) >= 0) {
                return { ok: false, error: 'old_str must occur exactly once in body', current: cur };
            }
            nextBody = cur.body.slice(0, first) + input.newStr + cur.body.slice(first + input.oldStr.length);
        }
        const nextDesc = input.description ?? cur.description;
        const policy = checkWritePolicy(`${nextDesc}\n${nextBody}`);
        if (!policy.ok) return policy;
        const now = new Date().toISOString();
        const next: ProfileMemoryEntry = {
            ...cur, body: nextBody, description: nextDesc.slice(0, 160), updatedAt: now, version: (cur.version ?? 1) + 1,
            ...(policy.sensitive || cur.sensitive ? { sensitive: true } : {}),
            ...(input.title ? { title: input.title.slice(0, 60) } : {}),
            ...(input.aliases ? { aliases: input.aliases.slice(0, 8) } : {}),
            ...(input.section ? { section: input.section } : {}),
            previous: { body: cur.body, description: cur.description, updatedAt: cur.updatedAt },
        };
        const idx = rows.findIndex(r => r.slug === input.slug);
        if (idx >= 0) rows[idx] = next; else rows.push(next);
        return (await writeJsonEntryArray(key, rows)) ? { ok: true, entry: next, mode: input.mode } : { ok: false, error: 'storage write failed' };
    });
};

export const deleteScopedMemory = async (
    target: { scope: 'profile' | 'global'; profile: string },
    slug: string,
    opts: { lastUserMessage?: string } = {},
): Promise<{ ok: true; slug: string } | { ok: false; error: string }> => {
    const key = storageKeyForTarget(target.scope, target.profile);
    return withScopedLock(async () => {
        const rows = await readJsonEntryArray(key);
        const visible = target.scope === 'profile' ? await readProfileMemoriesAny(target.profile) : rows.filter(isLive);
        const cur = visible.find(r => r.slug === slug);
        if (!cur) return { ok: false, error: `no memory with slug "${slug}"` };
        const modelAuthored = cur.source === 'model' || cur.source === 'auto' || cur.author === 'model';
        if (!modelAuthored && !explicitlyRequestedDelete(opts.lastUserMessage, slug, cur.description)) {
            return { ok: false, error: `trader-authored memory "${slug}" requires an explicit delete request in this turn` };
        }
        const tombstone: ProfileMemoryEntry = { ...cur, deletedAt: new Date().toISOString(), deletedBy: 'model', updatedAt: new Date().toISOString() };
        const idx = rows.findIndex(r => r.slug === slug);
        if (idx >= 0) rows[idx] = tombstone; else rows.push(tombstone);
        return (await writeJsonEntryArray(key, rows)) ? { ok: true, slug } : { ok: false, error: 'storage write failed' };
    });
};

/** Resolve effective target profile from explicit arg, bridge context, or active UI user. */
export const resolveMemoryTarget = (
    rawScope: unknown,
    rawProfile: unknown,
    contextProfile?: string,
): { scope: MemoryScope; profile: string; useScopedStore: boolean } => {
    const active = getActiveUsername() || 'default';
    const scopeStr = typeof rawScope === 'string' ? rawScope.trim().toLowerCase() : '';
    const scope: MemoryScope = scopeStr === 'global' || scopeStr === 'all' ? scopeStr : 'profile';
    const explicit = typeof rawProfile === 'string' ? rawProfile.trim() : '';
    const profile = explicit || contextProfile?.trim() || active;
    return { scope, profile, useScopedStore: scope !== 'profile' || profile !== active };
};
