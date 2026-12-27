/** Reads the memories of any profile, and those that all profiles share. */
import { getPreference } from '../../infrastructure/PreferencesService';
import type { ProfileMemoryEntry } from '../facts/fact';
import { parseFact } from '../facts/factFile';
import { FACTS_FOLDER, allFacts, flushProfileMemoryWrites } from '../facts/factStore';
import { listProfileMemories } from '../facts/readFacts';
import { forgetProfileMemory, rememberProfileMemory } from '../facts/writeFacts';
import { getMemoryFilesOwner, notebookKey, type MemoryFilesStore } from '../notebook/notebookState';
import {
    GLOBAL_MEMORY_KEY, changeMemoryList, loadedGlobalList, profileExtKey, readMemoryList, withMemoryListLock,
} from './memoryLists';

const isLive = (e: ProfileMemoryEntry): boolean => !e.deletedAt && !e.invalidatedAt;

/** Null when it is missing or damaged. */
const readJson = async <T>(key: string): Promise<T | null> => {
    const raw = await getPreference(key);
    try {
        return raw ? JSON.parse(raw) as T : null;
    } catch {
        return null;
    }
};

/** The facts in the saved notebook of a profile that isn't open. Parts that can't be read are left out. */
const readSavedFacts = async (username: string): Promise<ProfileMemoryEntry[]> => {
    const store = await readJson<MemoryFilesStore>(notebookKey(username));
    if (!Array.isArray(store?.folders) || !Array.isArray(store.files)) return [];
    const folderId = store.folders.find(f => f.name === FACTS_FOLDER)?.id;
    if (!folderId) return [];
    const files = [...store.files];
    for (const { key } of store.version === 2 ? Object.values(store.shards ?? {}) : []) {
        const shard = await readJson<Pick<MemoryFilesStore, 'files'>>(key);
        if (Array.isArray(shard?.files)) files.push(...shard.files);
    }
    return files.filter(f => f.folderId === folderId).flatMap(f => parseFact(f.content) ?? []);
};

/** Memories written while the profile was closed wait in a list. The newer one of each slug counts, and a deletion always. */
export const readProfileMemoriesAny = async (username: string): Promise<ProfileMemoryEntry[]> => {
    const facts = getMemoryFilesOwner() === username ? listProfileMemories(username) : await readSavedFacts(username);
    const bySlug = new Map(facts.map(fact => [fact.slug, fact]));
    for (const waiting of await readMemoryList(profileExtKey(username))) {
        const fact = bySlug.get(waiting.slug);
        if (!fact || waiting.deletedAt || (waiting.updatedAt || '') >= (fact.updatedAt || '')) bySlug.set(waiting.slug, waiting);
    }
    return [...bySlug.values()].filter(isLive);
};

export const readGlobalMemories = async (): Promise<ProfileMemoryEntry[]> =>
    (await readMemoryList(GLOBAL_MEMORY_KEY)).filter(isLive);

/** For prompts: one line per shared memory, without the private ones. Empty until the first read. */
export const buildGlobalMemoryIndexSync = (): string => {
    const open = loadedGlobalList().filter(e => isLive(e) && !e.sensitive);
    if (open.length === 0) return '';
    return [
        '### Global shared memory (visible to all profiles)',
        ...open.map(e => `- [${e.kind}] \`${e.slug}\` (v${e.version ?? 1}): ${e.description}`),
    ].join('\n');
};

/** Whether the notebook changed or deleted this fact after the waiting change was made. */
const isOutdated = ({ slug, updatedAt }: ProfileMemoryEntry, username: string): boolean =>
    allFacts(username).some(f => f.slug === slug && (f.updatedAt || '') > (updatedAt || ''));

/** False when the notebook refused it. */
const rememberWaiting = (waiting: ProfileMemoryEntry, username: string): boolean => {
    const { slug, title, description, kind, body, sensitive, aliases, subject, section, sourceSession, sourceTurnId } = waiting;
    const result = rememberProfileMemory({
        slug, title, description, kind, body, sensitive, aliases, subject, section, sourceSession, sourceTurnId,
        source: waiting.source ?? 'model',
        author: waiting.author ?? 'model',
        tag: waiting.tag ?? 'stated',
    }, username);
    return !result.conflict && result.persisted !== false;
};

/** Moves the changes that waited for a profile into its notebook, now that it is open. What the notebook refuses keeps waiting. */
export const syncExtMemoriesToActiveNotebook = async (username: string): Promise<void> => {
    if (!username || getMemoryFilesOwner() !== username) return;
    await withMemoryListLock(async () => {
        const key = profileExtKey(username);
        const waiting = await readMemoryList(key);
        if (waiting.length === 0) return;
        const refused: ProfileMemoryEntry[] = [];
        for (const entry of waiting) {
            if (isOutdated(entry, username)) continue;
            // The trader can still undo this for 30 days.
            if (entry.deletedAt) forgetProfileMemory(entry.slug, username, 'model');
            else if (isLive(entry) && !rememberWaiting(entry, username)) refused.push(entry);
        }
        if ((await flushProfileMemoryWrites()).ok) await changeMemoryList(key, () => refused);
    });
};
