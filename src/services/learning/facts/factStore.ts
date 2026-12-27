/**
 * Keeps all facts of the trader. Each one is a file in the notebook's `facts` folder, and the trader can edit those too.
 *
 * A change counts at once, and the file is written shortly after. Whoever tells the trader that a fact was saved must first
 * wait for `flushProfileMemoryWrites`, because the write can still fail.
 */

import {
    createMemoryFileUnlocked, createMemoryFolderUnlocked, deleteMemoryFileUnlocked, updateMemoryFileUnlocked,
} from '../notebook/notebookFiles';
import { findFileInFolder, findFolderByName, getMemoryFiles, getMemoryFilesOwner } from '../notebook/notebookState';
import { subscribeMemoryFilesChanged, withNotebookWriteLock } from '../notebook/saveNotebook';
import type { ProfileMemoryEntry } from './fact';
import { parseFact, serializeFact } from './factFile';

export const FACTS_FOLDER = 'facts';

/** The facts of one user, as last read from the notebook. Null after any change to the notebook. */
let cache: { owner: string; facts: ProfileMemoryEntry[] } | null = null;
/** Changes whose file is not written yet, by user and slug. Null is a fact to delete. */
const pending = new Map<string, { owner: string; slug: string; fact: ProfileMemoryEntry | null }>();
let failedWrites = 0;
let lastError = '';
let isSubscribed = false;

export const forgetFactCache = (): void => { cache = null; };

/** Only when a fact is first read: this file and the notebook import each other, so at import time it may be too early. */
const subscribeOnce = (): void => {
    if (isSubscribed) return;
    isSubscribed = true;
    try {
        subscribeMemoryFilesChanged(forgetFactCache);
    } catch (e) {
        console.warn('[profileMemory] Could not subscribe to notebook changes:', e);
    }
};

/** The saved facts, with the changes that are still on their way. */
const readFacts = (user: string): ProfileMemoryEntry[] => {
    const folder = findFolderByName(FACTS_FOLDER);
    const facts = getMemoryFiles().files.filter(f => folder && f.folderId === folder.id).flatMap(f => parseFact(f.content) ?? []);
    for (const { owner, slug, fact } of pending.values()) {
        if (owner !== user) continue;
        const at = facts.findIndex(f => f.slug === slug);
        facts.splice(at < 0 ? facts.length : at, at < 0 ? 0 : 1, ...(fact ? [fact] : []));
    }
    return facts.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.slug.localeCompare(b.slug));
};

/** Every fact, the oldest first, with the deleted and replaced ones. None when the notebook of another user is loaded. */
export const allFacts = (user: string): readonly ProfileMemoryEntry[] => {
    subscribeOnce();
    if (cache?.owner === user) return cache.facts;
    const owner = getMemoryFilesOwner();
    if (owner !== null && owner !== user) {
        console.error(`[profileMemory] read FAILED — the loaded notebook holds "${owner}", not "${user}"; memory is unavailable this turn`);
        return [];
    }
    cache = { owner: user, facts: readFacts(user) };
    return cache.facts;
};

const writeFile = async (slug: string, fact: ProfileMemoryEntry | null, user: string): Promise<void> => {
    const folderId = findFolderByName(FACTS_FOLDER)?.id ?? (await createMemoryFolderUnlocked(FACTS_FOLDER, user)).id;
    const name = `${slug}.md`;
    const file = findFileInFolder(folderId, name);
    if (!fact) {
        if (file) await deleteMemoryFileUnlocked(file.id, user);
        return;
    }
    const content = serializeFact(fact);
    if (!file) await createMemoryFileUnlocked(folderId, name, content, user, false);
    else if (file.content !== content) await updateMemoryFileUnlocked(file.id, { content }, user);
};

/** After a failure, the next read takes the facts from the notebook again, so nobody sees a fact that is not saved. */
const noteFailure = (error: string): void => {
    failedWrites += 1;
    lastError = error;
    forgetFactCache();
};

const queueWrite = (slug: string, fact: ProfileMemoryEntry | null, user: string): void => {
    const key = `${user}/${slug}`;
    const isQueued = pending.has(key);
    pending.set(key, { owner: user, slug, fact });
    // For an open memory page.
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('august-profile-memory'));
    if (isQueued) return; // the write that already waits takes the newest change
    void withNotebookWriteLock(async () => {
        const change = pending.get(key);
        pending.delete(key);
        if (!change) return;
        // Another user may have signed in while this waited. Their notebook must not get this fact.
        const owner = getMemoryFilesOwner();
        if (owner !== user) {
            noteFailure(`the notebook now holds "${owner ?? 'nobody'}", not "${user}"`);
            console.warn(`[profileMemory] dropped a queued write for "${slug}" — ${lastError}`);
            return;
        }
        try {
            await writeFile(slug, change.fact, user);
        } catch (e) {
            noteFailure(e instanceof Error ? e.message : String(e));
            console.error('[profileMemory] notebook write FAILED — the fact is NOT on disk:', e);
        }
    });
};

/** Changes facts. Each `from` is one that `allFacts` returned, or undefined for a new fact. */
export const saveFacts = (user: string, changes: Array<{ from?: ProfileMemoryEntry; to: ProfileMemoryEntry }>): void => {
    if (changes.length === 0) return;
    const replaced = new Map(changes.map(c => [c.from, c.to]));
    const added = changes.filter(c => !c.from).map(c => c.to);
    const facts = allFacts(user);
    if (cache?.owner === user) cache = { owner: user, facts: [...facts.map(f => replaced.get(f) ?? f), ...added] };
    for (const { to } of changes) queueWrite(to.slug, to, user);
};

/** Deletes facts for good. */
export const removeFacts = (user: string, facts: readonly ProfileMemoryEntry[]): void => {
    const removed = new Set(facts);
    cache = { owner: user, facts: allFacts(user).filter(f => !removed.has(f)) };
    for (const { slug } of facts) queueWrite(slug, null, user);
};

/** Waits for all writes, and tells whether one of them failed. */
export const flushProfileMemoryWrites = async (): Promise<{ ok: boolean; error?: string }> => {
    const before = failedWrites;
    await withNotebookWriteLock(() => Promise.resolve());
    return failedWrites === before ? { ok: true } : { ok: false, error: lastError || 'the notebook write failed' };
};

/** Deletes everything, for a check that needs an empty store. */
export const clearFactsForTests = (user: string): void => {
    for (const [key, change] of pending) if (change.owner === user) pending.delete(key);
    cache = { owner: user, facts: [] };
    const folder = findFolderByName(FACTS_FOLDER);
    const files = getMemoryFiles().files.filter(f => folder && f.folderId === folder.id);
    void withNotebookWriteLock(async () => {
        for (const file of files) await deleteMemoryFileUnlocked(file.id, user).catch(() => undefined);
    });
};
