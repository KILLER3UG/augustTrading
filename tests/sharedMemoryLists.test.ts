/** Memories written for a closed profile or for all profiles: deleted ones stay deleted, and a damaged list is never overwritten. */

import { before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim, installWindowShim } from './helpers/testEnvironment';

const { storage } = installStorageShim();
installWindowShim({ localStorage: storage });

import { getPreference, setPreference } from '../src/services/infrastructure/PreferencesService';
import type { ProfileMemoryEntry } from '../src/services/learning/facts/fact';
import { flushProfileMemoryWrites } from '../src/services/learning/facts/factStore';
import { listDeletedProfileMemories, listProfileMemories } from '../src/services/learning/facts/readFacts';
import { rememberProfileMemory } from '../src/services/learning/facts/writeFacts';
import { initMemoryFiles } from '../src/services/learning/notebook/loadNotebook';
import { addScopedMemory, deleteScopedMemory, updateScopedMemory } from '../src/services/learning/sharedMemory/changeMemories';
import { GLOBAL_MEMORY_KEY, profileExtKey } from '../src/services/learning/sharedMemory/memoryLists';
import { readGlobalMemories, syncExtMemoriesToActiveNotebook } from '../src/services/learning/sharedMemory/readMemories';

const USER = 'default';
const WAITING = profileExtKey(USER);
const shared = { scope: 'global', profile: USER } as const;
const EARLIER = '2020-01-01T00:00:00.000Z';
const LATER = '2099-01-01T00:00:00.000Z';

const entry = (slug: string, updatedAt: string, more: Partial<ProfileMemoryEntry> = {}): ProfileMemoryEntry => ({
    slug, description: `about ${slug}`, kind: 'project', body: `text of ${slug}`, source: 'model', author: 'model',
    createdAt: EARLIER, updatedAt, version: 1, ...more,
});
const saveList = (key: string, rows: unknown[]): Promise<void> => setPreference(key, JSON.stringify(rows));
const readList = async (key: string): Promise<ProfileMemoryEntry[]> => JSON.parse(await getPreference(key) || '[]');
const slugs = (): string[] => listProfileMemories(USER).map(f => f.slug);

describe('memories that wait for a closed profile', () => {
    before(async () => { await initMemoryFiles(USER); });

    it('a memory deleted meanwhile is deleted in the notebook, and can be brought back', async () => {
        rememberProfileMemory({ slug: 'gone', kind: 'project', description: 'about gone', body: 'text of gone' }, USER);
        await flushProfileMemoryWrites();
        await saveList(WAITING, [entry('gone', LATER, { deletedAt: LATER, deletedBy: 'model' }), entry('new-one', LATER)]);
        await syncExtMemoriesToActiveNotebook(USER);
        assert.equal(slugs().includes('gone'), false);
        assert.equal(slugs().includes('new-one'), true);
        assert.equal(listDeletedProfileMemories(USER).some(f => f.slug === 'gone'), true);
        assert.deepEqual(await readList(WAITING), []);
    });

    it('a change that is older than the notebook is dropped', async () => {
        rememberProfileMemory({ slug: 'kept', kind: 'project', description: 'about kept', body: 'newer text' }, USER);
        await flushProfileMemoryWrites();
        await saveList(WAITING, [entry('kept', EARLIER, { deletedAt: EARLIER })]);
        await syncExtMemoriesToActiveNotebook(USER);
        assert.equal(slugs().includes('kept'), true);
        await saveList(WAITING, [entry('kept', EARLIER)]);
        await syncExtMemoriesToActiveNotebook(USER);
        assert.equal(listProfileMemories(USER).find(f => f.slug === 'kept')?.body, 'newer text');
    });

    it('a memory that the notebook refuses keeps waiting', async () => {
        await saveList(WAITING, [entry('health-note', LATER, { sensitive: true })]);
        await syncExtMemoriesToActiveNotebook(USER);
        assert.deepEqual((await readList(WAITING)).map(e => e.slug), ['health-note']);
    });
});

describe('the list that all profiles share', () => {
    beforeEach(async () => { await setPreference(GLOBAL_MEMORY_KEY, '[]'); });

    const add = (body: string) => addScopedMemory(shared, { slug: 'rule', kind: 'feedback', description: 'a rule', body });

    it('added again after a deletion, changed and deleted, no old copy returns', async () => {
        assert.equal((await add('first')).ok, true);
        assert.equal((await deleteScopedMemory(shared, 'rule')).ok, true);
        assert.equal((await add('second')).ok, true);
        assert.equal((await readList(GLOBAL_MEMORY_KEY)).length, 1);
        assert.equal((await updateScopedMemory(shared, { slug: 'rule', mode: 'replace', ifVersion: 1, body: 'third' })).ok, true);
        assert.deepEqual((await readGlobalMemories()).map(e => e.body), ['third']);
        assert.equal((await deleteScopedMemory(shared, 'rule')).ok, true);
        assert.deepEqual(await readGlobalMemories(), []);
    });

    it('a list that already has an old copy shows the newest state only', async () => {
        await saveList(GLOBAL_MEMORY_KEY, [entry('rule', LATER, { deletedAt: LATER }), entry('rule', EARLIER)]);
        assert.deepEqual(await readGlobalMemories(), []);
    });

    it('a damaged list is not overwritten', async () => {
        for (const damaged of ['[{"slug":"rule","descr', '{"rows":[]}']) {
            await setPreference(GLOBAL_MEMORY_KEY, damaged);
            const result = await add('new');
            assert.equal(result.ok, false);
            assert.match(result.ok ? '' : result.error, /damaged/);
            assert.equal(await getPreference(GLOBAL_MEMORY_KEY), damaged);
        }
    });

    it('rows of an unknown shape stay when the list is saved', async () => {
        await saveList(GLOBAL_MEMORY_KEY, [{ from: 'a later version' }]);
        assert.equal((await add('new')).ok, true);
        assert.deepEqual((await readList(GLOBAL_MEMORY_KEY)).slice(1), [{ from: 'a later version' }]);
    });
});
