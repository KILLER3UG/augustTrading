/** Moves the facts of an old version, or of an old backup, from their own storage key into the notebook. Runs at every start. */

import { devLog } from '../../../utils/devLog';
import { createMemoryFileUnlocked, createMemoryFolderUnlocked, updateMemoryFileUnlocked } from '../notebook/notebookFiles';
import { findFileInFolder } from '../notebook/notebookState';
import { withNotebookWriteLock } from '../notebook/saveNotebook';
import { normalizeKind, type ProfileMemoryEntry } from './fact';
import { parseFact, serializeFact } from './factFile';
import { FACTS_FOLDER, forgetFactCache } from './factStore';

const oldKey = (username: string): string => `profile_memory_v1_${username}`;

const isOldFact = (value: unknown): value is ProfileMemoryEntry => {
    const fact = value as Partial<ProfileMemoryEntry> | null;
    return !!fact && typeof fact === 'object' && typeof fact.slug === 'string' && typeof fact.description === 'string'
        && typeof fact.body === 'string' && normalizeKind(fact.kind) !== null;
};

const removeOldKey = (username: string): void => {
    try { localStorage.removeItem(oldKey(username)); } catch { /* the next start tries again */ }
};

/** `blocked` means that a file with the same name is in the way, which is not a fact. */
const moveFact = async (fact: ProfileMemoryEntry, folderId: string, username: string): Promise<'moved' | 'known' | 'blocked'> => {
    const name = `${fact.slug}.md`;
    const file = findFileInFolder(folderId, name);
    if (!file) {
        await createMemoryFileUnlocked(folderId, name, serializeFact(fact), username, false);
        return 'moved';
    }
    const saved = parseFact(file.content);
    if (!saved) {
        console.warn(`[profileMemory] facts/${name} is not a profile-fact file — legacy row "${fact.slug}" stays in the legacy key`);
        return 'blocked';
    }
    // The trader may have changed it since it was moved.
    if ((saved.version ?? 1) >= (fact.version ?? 1)) return 'known';
    await updateMemoryFileUnlocked(file.id, { content: serializeFact(fact) }, username);
    return 'moved';
};

/** Returns how many facts were moved. The old key is deleted only when every fact has a file, and otherwise tried again. */
export const migrateProfileMemoryToFacts = async (username: string): Promise<number> => {
    let facts: ProfileMemoryEntry[];
    try {
        const saved: unknown = JSON.parse(localStorage.getItem(oldKey(username)) || '[]');
        facts = Array.isArray(saved) ? saved.filter(isOldFact) : [];
    } catch (e) {
        console.warn('[profileMemory] legacy store unreadable; the raw key is kept and the facts stay as they are:', e);
        return 0;
    }
    if (facts.length === 0) {
        removeOldKey(username);
        return 0;
    }
    try {
        const results = await withNotebookWriteLock(async () => {
            const folder = await createMemoryFolderUnlocked(FACTS_FOLDER, username);
            const all: string[] = [];
            for (const fact of facts) all.push(await moveFact(fact, folder.id, username));
            return all;
        });
        if (results.includes('blocked')) return 0;
        removeOldKey(username);
        const moved = results.filter(r => r === 'moved').length;
        devLog(`[profileMemory] Migrated ${moved} profile facts into the notebook's facts/ folder`);
        return moved;
    } catch (e) {
        console.warn('[profileMemory] migration failed (legacy key kept, will retry next boot):', e);
        return 0;
    } finally {
        forgetFactCache();
    }
};
