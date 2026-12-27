/**
 * Saves, edits and forgets facts. Every way to change a fact goes through here, also the memory page, so the same rules count:
 * no secrets such as keys or passwords, and private facts only when the trader allows them.
 */

import { getActiveUsername } from '../../../utils/activeUser';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import { filterMemoryWrite } from '../../../utils/memoryWriteFilters';
import {
    PROFILE_MEMORY_MAX_BODY_CHARS, normalizeSubject, slugify, type FactSubject, type ProfileMemoryEntry, type ProfileMemoryKind,
} from './fact';
import { normalizeMemorySection } from './factSections';
import { allFacts, removeFacts, saveFacts } from './factStore';

const DAY_MS = 86_400_000;
const MAX_DESCRIPTION_CHARS = 160;
const MAX_TITLE_CHARS = 60;
const UNDO_DAYS = 30;

const SENSITIVE_OFF = 'this fact is in a sensitive category and sensitive memory is off — nothing was written';

const versionOf = (fact: ProfileMemoryEntry): number => fact.version ?? 1;
const cleanList = (items: string[], max: number): string[] => items.map(i => i.trim()).filter(Boolean).slice(0, max);
const cleanTitle = (title: string | undefined): string => (title ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_TITLE_CHARS);
const previousOf = ({ body, description, updatedAt }: ProfileMemoryEntry): ProfileMemoryEntry['previous'] => ({ body, description, updatedAt });

export interface RememberInput {
    /** Without it, the slug comes from the name or the description. */
    slug?: string;
    name?: string;
    description: string;
    kind: ProfileMemoryKind;
    body: string;
    /** For a fact that exists, each field that is left out keeps its value. */
    title?: string;
    source?: ProfileMemoryEntry['source'];
    tag?: ProfileMemoryEntry['tag'];
    author?: ProfileMemoryEntry['author'];
    sourceTurnId?: string;
    sensitive?: boolean;
    aliases?: string[];
    subject?: FactSubject;
    section?: string;
    sourceSession?: string;
    derivedFrom?: string[];
    /** The version that the writer read. When the fact changed since then, nothing is saved. */
    ifVersion?: number;
}

export type RememberResult =
    /** `persisted: false` means that it was refused, and `error` says why. */
    | { entry: ProfileMemoryEntry; created: boolean; conflict?: false; persisted?: boolean; error?: string }
    /** Someone else changed the fact. `current` is the saved one. */
    | { conflict: true; current: ProfileMemoryEntry };

/** Saves a new fact, or changes the one with the same slug. That also brings back a deleted one. */
export const rememberProfileMemory = (input: RememberInput, username = getActiveUsername()): RememberResult => {
    const slug = slugify(input.slug?.trim() || input.name || input.description);
    const prior = allFacts(username).find(f => f.slug === slug);
    if (prior && typeof input.ifVersion === 'number' && versionOf(prior) !== input.ifVersion) return { conflict: true, current: prior };

    const verdict = filterMemoryWrite(`${input.description}\n${input.body}`);
    const sensitive = input.sensitive === true || verdict.sensitive;
    const now = new Date().toISOString();
    const body = input.body.trim();
    const isNewBody = prior?.body !== body;
    const title = cleanTitle(input.title);
    const subject = normalizeSubject(input.subject);
    const section = normalizeMemorySection(input.section);
    const derivedFrom = input.derivedFrom?.length ? cleanList([...new Set(input.derivedFrom.map(s => s.trim()))], 12) : prior?.derivedFrom ?? [];
    const entry: ProfileMemoryEntry = {
        slug: slug || `memory-${Date.now().toString(36)}`,
        ...(title ? { title } : {}),
        description: input.description.trim().slice(0, MAX_DESCRIPTION_CHARS),
        kind: input.kind,
        body: body.slice(0, PROFILE_MEMORY_MAX_BODY_CHARS),
        ...(input.source ? { source: input.source } : {}),
        ...(input.tag ? { tag: input.tag } : {}),
        ...(input.author ? { author: input.author } : {}),
        ...(input.sourceTurnId?.trim() ? { sourceTurnId: input.sourceTurnId.trim().slice(0, 120) } : {}),
        ...(sensitive ? { sensitive: true } : {}),
        ...(input.aliases ? { aliases: cleanList(input.aliases, 8) } : {}),
        ...(subject ? { subject } : {}),
        ...(section ? { section } : {}),
        ...(input.sourceSession?.trim() ? { sourceSession: input.sourceSession.trim().slice(0, 80) } : {}),
        ...(derivedFrom.length > 0 ? { derivedFrom } : {}),
        createdAt: now,
        updatedAt: now,
        version: prior ? versionOf(prior) + 1 : 1,
        validFrom: !prior || isNewBody ? now : prior.validFrom ?? prior.createdAt,
        ...(prior && isNewBody ? { previous: previousOf(prior) } : {}),
    };
    const created = !prior;
    if (verdict.refused) return { entry, created, persisted: false, error: verdict.refused };
    if (sensitive && getHarnessSettings().sensitiveMemoryEnabled !== true) return { entry, created, persisted: false, error: SENSITIVE_OFF };
    saveFacts(username, [{ from: prior, to: prior ? { ...live(prior), ...entry, createdAt: prior.createdAt } : entry }]);
    return { entry, created, persisted: true };
};

/** The fact without the marks of a deleted or replaced one. */
const live = (fact: ProfileMemoryEntry): ProfileMemoryEntry => {
    const copy = { ...fact };
    delete copy.deletedAt;
    delete copy.deletedBy;
    delete copy.invalidatedAt;
    delete copy.invalidatedBy;
    delete copy.supersededBy;
    return copy;
};

interface MemoryEdit {
    slug: string;
    /** `replace` the body, `append` a paragraph, or `patch` one place in it. */
    mode: 'replace' | 'append' | 'patch';
    body?: string;
    /** For `patch`. It must be in the body exactly once, or the wrong place could change. */
    oldStr?: string;
    newStr?: string;
    title?: string;
    description?: string;
    aliases?: string[];
    section?: string;
    ifVersion?: number;
}

type MemoryUpdateResult =
    | { ok: true; entry: ProfileMemoryEntry; mode: MemoryEdit['mode']; previous?: ProfileMemoryEntry['previous'] }
    | { ok: false; reason: string; current?: ProfileMemoryEntry };

/** The body after an edit, or why it cannot be made. */
const editBody = (old: string, { mode, body, oldStr = '', newStr = '' }: MemoryEdit): { body: string } | { reason: string } => {
    if (mode === 'replace') return typeof body === 'string' ? { body: body.trim() } : { reason: 'replace needs `body`' };
    if (mode === 'append') return body?.trim() ? { body: `${old.trimEnd()}\n\n${body.trim()}` } : { reason: 'append needs `body`' };
    if (!oldStr) return { reason: 'patch needs `old_str`' };
    const count = old.split(oldStr).length - 1;
    if (count === 0) return { reason: 'patch: `old_str` does not occur in the body — read it and copy the text exactly' };
    if (count > 1) return { reason: `patch: \`old_str\` occurs ${count} times — include more surrounding text so exactly one match is replaced` };
    return { body: old.replace(oldStr, newStr) };
};

/** Edits a fact that exists. On a refusal, `current` is the saved fact, so that the writer can try again. */
export const updateProfileMemory = (input: MemoryEdit, username = getActiveUsername()): MemoryUpdateResult => {
    const prior = allFacts(username).find(f => f.slug === input.slug.trim() && !f.deletedAt);
    if (!prior) return { ok: false, reason: `no memory with slug "${input.slug}"` };
    const refuse = (reason: string): MemoryUpdateResult => ({ ok: false, reason, current: prior });
    if (prior.invalidatedAt) {
        return refuse(`"${input.slug}" was superseded${prior.supersededBy ? ` by "${prior.supersededBy}"` : ''} on ${prior.invalidatedAt} and is kept for audit only — edit the row that replaced it`);
    }
    if (typeof input.ifVersion === 'number' && versionOf(prior) !== input.ifVersion) return refuse('version conflict — nothing was written');
    const edited = editBody(prior.body, input);
    if ('reason' in edited) return refuse(edited.reason);
    const { body } = edited;
    if (!body.trim()) return refuse('the edit would leave an empty body');
    if (body.length > PROFILE_MEMORY_MAX_BODY_CHARS) {
        return refuse(`the edited body is ${body.length} chars, over the ${PROFILE_MEMORY_MAX_BODY_CHARS} limit — split it or trim it`);
    }
    const verdict = filterMemoryWrite(`${input.description ?? ''}\n${body}`);
    const sensitive = prior.sensitive === true || verdict.sensitive;
    if (verdict.refused) return refuse(verdict.refused);
    if (sensitive && getHarnessSettings().sensitiveMemoryEnabled !== true) return refuse(SENSITIVE_OFF);

    const title = cleanTitle(input.title);
    const description = input.description?.trim().slice(0, MAX_DESCRIPTION_CHARS);
    const section = normalizeMemorySection(input.section);
    const entry: ProfileMemoryEntry = {
        ...prior,
        body,
        updatedAt: new Date().toISOString(),
        version: versionOf(prior) + 1,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(input.aliases ? { aliases: cleanList(input.aliases, 8) } : {}),
        ...(section ? { section } : {}),
        ...(sensitive ? { sensitive: true } : {}),
        ...(prior.body !== body ? { previous: previousOf(prior) } : {}),
    };
    saveFacts(username, [{ from: prior, to: entry }]);
    return { ok: true, entry, mode: input.mode, ...(entry.previous ? { previous: entry.previous } : {}) };
};

/** The slugs that go when one is forgotten: the slug itself, and facts that were made only from ones that go. */
const slugsToForget = (facts: readonly ProfileMemoryEntry[], slug: string): Set<string> => {
    const slugs = new Set([slug]);
    let size = 0;
    while (slugs.size > size) {
        size = slugs.size;
        for (const fact of facts) {
            if (!fact.deletedAt && fact.derivedFrom?.length && fact.derivedFrom.every(s => slugs.has(s))) slugs.add(fact.slug);
        }
    }
    return slugs;
};

interface ForgetResult {
    /** False when there was no such fact. */
    gone: boolean;
    /** Every fact that was deleted, the asked one first. */
    removed: string[];
    /** The facts that were merged into the asked one, and so are lost with it. */
    carried: string[];
    undoUntil?: string;
}

export const forgetProfileMemory = (slug: string, username = getActiveUsername(), by: 'trader' | 'model' = 'trader'): ForgetResult => {
    const facts = allFacts(username);
    const target = facts.find(f => f.slug === slug && !f.deletedAt);
    if (!target) return { gone: false, removed: [], carried: [] };
    const slugs = slugsToForget(facts, slug);
    const now = new Date().toISOString();
    const forgotten = facts.filter(f => slugs.has(f.slug) && !f.deletedAt);
    saveFacts(username, forgotten.map(from => ({
        from,
        to: { ...from, deletedAt: now, invalidatedAt: now, invalidatedBy: by, updatedAt: now, version: versionOf(from) + 1 },
    })));
    return {
        gone: true,
        removed: [slug, ...forgotten.map(f => f.slug).filter(s => s !== slug)],
        carried: target.derivedFrom ?? [],
        undoUntil: new Date(Date.now() + UNDO_DAYS * DAY_MS).toISOString(),
    };
};

/** Brings back a deleted fact. False when it is not deleted. */
export const restoreProfileMemory = (slug: string, username = getActiveUsername()): boolean => {
    const from = allFacts(username).find(f => f.slug === slug && f.deletedAt);
    if (from) saveFacts(username, [{ from, to: live(from) }]);
    return !!from;
};

/** Deletes for good what was deleted or replaced long ago. Returns how many facts that were. */
export const purgeDeletedProfileMemories = (username = getActiveUsername(), days = UNDO_DAYS): number => {
    const limit = Date.now() - Math.max(1, days) * DAY_MS;
    const isOld = (at: string | undefined): boolean => !!at && Date.parse(at) < limit;
    const old = allFacts(username).filter(f => isOld(f.deletedAt) || isOld(f.invalidatedAt));
    if (old.length > 0) removeFacts(username, old);
    return old.length;
};

/**
 * Marks a fact as merged into another one. Do not use `forgetProfileMemory` for this: the new fact is made from exactly these
 * facts, so it would be deleted with them.
 */
export const retireMergedMemory = (slug: string, supersededBy: string, username = getActiveUsername()): boolean => {
    const from = allFacts(username).find(f => f.slug === slug);
    const now = new Date().toISOString();
    if (from) {
        const to: ProfileMemoryEntry = {
            ...from, invalidatedAt: now, invalidatedBy: 'consolidation', supersededBy, updatedAt: now, version: versionOf(from) + 1,
        };
        saveFacts(username, [{ from, to }]);
    }
    return !!from;
};
