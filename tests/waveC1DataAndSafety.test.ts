/**
 * 1. The desktop's list of keys has files and localStorage.
 * 2. When moving the notebook to its new format fails, the loaded one stays and is not replaced by an empty one.
 * 3. A write that had to go to localStorage is what the next read returns.
 * 4. The limit on open chats keeps pinned ones.
 * 5. Memory off and Plan Mode also cover the newer tools, and `memory_update` respects private notes.
 * 6. Two background reviews can't write the memory files at the same time.
 * 7. A tool made by the model can't reach private addresses or `localhost.`.
 * 8. Several system messages are joined.
 * The files share one process, so everything is restored.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { installStorageShim } from './helpers/testEnvironment';

const { storage } = installStorageShim();
const g = globalThis as unknown as Record<string, unknown>;
if (!g.window) {
    g.window = {
        setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => setTimeout(fn, ms, ...a),
        clearTimeout: (id: number) => clearTimeout(id),
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true,
        localStorage: storage,
    };
} else if (!(g.window as { localStorage?: Storage }).localStorage) {
    (g.window as { localStorage?: Storage }).localStorage = storage;
}

const restoreActiveUser = (t: { after: (fn: () => void) => void }): void => {
    const previous = storage.getItem('last_active_user');
    t.after(() => {
        if (previous === null) storage.removeItem('last_active_user');
        else storage.setItem('last_active_user', previous);
    });
};

test('desktop getAllKeys merges the file store listing with localStorage', async () => {
    const win = globalThis.window as unknown as { electronAPI?: unknown };
    const previousBridge = win.electronAPI;
    storage.setItem('plain-browser-key', 'x');
    win.electronAPI = {
        store: {
            list: async (prefix: string) => ({
                ok: true,
                keys: [
                    'prefs/memory_files_v1_alice',
                    'prefs/memory_files_v1_Robert-20Ace_1',
                    'profiles/user_profile_v1_bob',
                ].filter(k => k.startsWith(prefix)),
            }),
        },
    };
    try {
        const { getAllKeys, getAllKeysMatching } = await import('../src/services/infrastructure/PreferencesService');
        const keys = await getAllKeys();
        assert.ok(keys.includes('plain-browser-key'), 'the localStorage copy is still listed');
        assert.ok(keys.includes('memory_files_v1_alice'), 'a file-backed notebook key is listed');
        assert.ok(keys.includes('memory_files_v1_Robert-20Ace_1'), 'an escaped file key is listed under its stored spelling');
        assert.ok(!keys.some(k => k.startsWith('profiles/')), 'only the preferences root is enumerated');
        // A caller that spells the username with a space still finds the file key.
        assert.deepEqual(
            await getAllKeysMatching('memory_files_v1_Robert Ace_'),
            ['memory_files_v1_Robert-20Ace_1'],
        );
    } finally {
        if (previousBridge === undefined) delete win.electronAPI;
        else win.electronAPI = previousBridge;
        storage.removeItem('plain-browser-key');
    }
});

test('a failed v1→v2 notebook migration does not replace the loaded notebook with a seed', async () => {
    const user = 'waveC1-migrate-user';
    const key = `memory_files_v1_${user}`;
    const seeded = {
        version: 1,
        folders: [{ id: 'f1', name: 'notes', order: 0 }],
        files: [{
            id: 'keep-1', folderId: 'f1', name: 'keep.md', content: 'KEEP THE TRADER BYTES',
            enabled: true, createdAt: 1, updatedAt: 1,
        }],
    };
    storage.setItem(key, JSON.stringify(seeded));
    const original = storage.setItem.bind(storage);
    storage.setItem = (k: string, v: string) => {
        if (k.startsWith(key)) throw new Error('quota exceeded (injected)');
        original(k, v);
    };
    try {
        const { initMemoryFiles } = await import('../src/services/learning/notebook/loadNotebook');
        const { getMemoryFiles } = await import('../src/services/learning/notebook/notebookState');
        const loaded = await initMemoryFiles(user);
        assert.equal(loaded, true, 'the stored notebook was loaded, so the load reports success');
        const cache = getMemoryFiles();
        assert.ok(
            cache.files.some(f => f.content === 'KEEP THE TRADER BYTES'),
            'the loaded notebook survives the failed migration instead of becoming an empty seed',
        );
        assert.equal(
            JSON.parse(storage.getItem(key) ?? '{}').files?.[0]?.content,
            'KEEP THE TRADER BYTES',
            'the stored bytes are untouched',
        );
    } finally {
        storage.setItem = original;
        storage.removeItem(key);
    }
});

test('a desktop write that fell back to localStorage is served by the next read', async () => {
    const win = globalThis.window as unknown as { electronAPI?: unknown };
    const previousBridge = win.electronAPI;
    const files = new Map<string, string>();
    let writes = 0;
    win.electronAPI = {
        store: {
            read: async (fileKey: string) => ({ ok: true, value: files.get(fileKey) ?? null }),
            write: async (fileKey: string, value: string) => {
                writes += 1;
                if (writes === 1) return { ok: false, error: 'disk full (injected)' };
                files.set(fileKey, value);
                return { ok: true };
            },
            remove: async () => ({ ok: true }),
            list: async () => ({ ok: true, keys: [] }),
        },
    };
    const key = 'wavec1-fallback-key';
    // The file has older data. The next read must still return the newer write.
    files.set(`prefs/${key}`, 'old-bytes');
    try {
        const { writeStore, readStore } = await import('../src/services/infrastructure/storeBackend');
        const wrote = await writeStore(key, 'newest-bytes');
        assert.equal(wrote.ok, false, 'the file write failed');
        assert.equal(storage.getItem(key), 'newest-bytes', 'the bytes are kept in the fallback');
        const read = await readStore(key);
        assert.deepEqual(read, { ok: true, value: 'newest-bytes' }, 'the next read serves the fallback, not the stale file');
        assert.equal(files.get(`prefs/${key}`), 'newest-bytes', 'and the file is healed from it');
    } finally {
        storage.removeItem(key);
        if (previousBridge === undefined) delete win.electronAPI;
        else win.electronAPI = previousBridge;
    }
});

test('the live session cap keeps pinned conversations that survive on disk', async (t) => {
    const user = 'waveC1-live-cap-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    const seeded = Array.from({ length: 12 }, (_, i) => ({
        id: `cap-s-${i}`, title: `t${i}`, titleSource: 'default', createdAt: i, updatedAt: i,
        kind: 'solo', conversationId: `cap-conv-${i}`, entries: [],
    }));
    storage.setItem(`trade_chat_sessions_v1_${user}`, JSON.stringify(seeded));
    storage.setItem(`conversation_pins_v1:${user}`, JSON.stringify(['cap-conv-0', 'cap-conv-1']));
    const chatStore = await import('../src/services/trade/chatStore');
    chatStore.__resetForTests();
    t.after(() => { chatStore.__resetForTests(); });
    chatStore.setActiveId('cap-s-11');
    chatStore.addSession({}, false);
    const ids = chatStore.getSnapshot().sessions.map(s => s.id);
    assert.equal(ids.length, 12, 'the cap still holds');
    assert.ok(ids.includes('cap-s-0') && ids.includes('cap-s-1'), 'the oldest PINNED sessions are not the evicted ones');
    assert.ok(!ids.includes('cap-s-2'), 'the oldest UNPINNED session is evicted instead');
});

test('memory-off and Plan Mode cover the newly named tools', async () => {
    const { MEMORY_OFF_TOOLS, isBlockedInPlanMode } = await import('../src/utils/toolKinds');
    assert.equal(MEMORY_OFF_TOOLS.has('recall_chat'), true, 'recall_chat reads past chats, so memory-off refuses it');
    for (const name of ['propose_strategy', 'standing_trigger', 'background_task']) {
        assert.equal(isBlockedInPlanMode(name), true, `${name} is a write Plan Mode must not make`);
    }
});

test('the Chat-surface post-turn learning and Dream are skipped when memory is off', () => {
    const source = fs.readFileSync(
        path.resolve(import.meta.dirname, '../src/services/trade/chatSurfaceTurn.ts'),
        'utf8',
    );
    const gate = 'if (!final.interrupted && !final.steered && req.memoryEnabled !== false)';
    const at = source.indexOf(gate);
    assert.ok(at >= 0, 'the post-turn block is gated on the memory switch');
    const block = source.slice(at);
    assert.ok(block.includes('maybeRunAgentLearningPass'), 'the learning pass sits inside the gate');
    assert.ok(block.includes('maybeRunMemoryDreamIfDue'), 'the Dream sits inside the gate');
});

test('memory_update enforces the privacy filter and the sensitive-memory switch', async (t) => {
    const user = 'waveC1-memupdate-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    const previousSettings = storage.getItem('harness_settings_v1');
    t.after(() => {
        if (previousSettings === null) storage.removeItem('harness_settings_v1');
        else storage.setItem('harness_settings_v1', previousSettings);
    });
    const { initMemoryFiles } = await import('../src/services/learning/notebook/loadNotebook');
    await initMemoryFiles(user);
    const mem = await import('../src/services/learning/facts/writeFacts');
    const settings = await import('../src/utils/harnessSettings');
    settings.saveHarnessSettings({ sensitiveMemoryEnabled: false });

    const created = mem.rememberProfileMemory({
        description: 'Favourite exchange',
        kind: 'user',
        body: 'Binance is preferred.',
    });
    assert.ok(!('conflict' in created) && created.entry, JSON.stringify(created));
    const slug = created.entry.slug;
    const version = created.entry.version ?? 1;

    const secret = mem.updateProfileMemory({ slug, mode: 'append', body: 'api key sk-abcdefghijklmnopqrstuvwx', ifVersion: version });
    assert.equal(secret.ok, false, 'a secret is refused on the EDIT path too');
    assert.match(String((secret as { reason?: string }).reason), /secret/i);

    const sensitive = mem.updateProfileMemory({ slug, mode: 'append', body: 'their cancer diagnosis is private', ifVersion: version });
    assert.equal(sensitive.ok, false, 'a sensitive edit is refused while sensitive memory is off');
    assert.match(String((sensitive as { reason?: string }).reason), /sensitive/i);

    settings.saveHarnessSettings({ sensitiveMemoryEnabled: true });
    const allowed = mem.updateProfileMemory({ slug, mode: 'append', body: 'their cancer diagnosis is private', ifVersion: version });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.equal((allowed as { entry: { sensitive?: boolean } }).entry.sensitive, true, 'a sensitive edit is flagged');
});

test('curated MEMORY.md mutations from the Dream and the review serialize on one queue', async () => {
    const curated = {
        ...await import('../src/services/learning/curatedMemory/curatedStore'),
        ...await import('../src/services/learning/curatedMemory/editCuratedMemory'),
    };
    // The primitive itself: overlap is impossible and no update is lost.
    let active = 0;
    let maxActive = 0;
    let value = 0;
    const op = (): Promise<void> => curated.withCuratedMemoryWriteLock(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const read = value;
        await new Promise(resolve => setTimeout(resolve, 10));
        value = read + 1;
        active -= 1;
    });
    await Promise.all([op(), op(), op()]);
    assert.equal(maxActive, 1, 'one curated-memory mutation runs at a time');
    assert.equal(value, 3, 'every read-modify-write sees the previous one');

    // Through both real functions: one replaces texts while the other adds an entry, and neither is lost.
    const user = 'waveC1-curated-user';
    await curated.setCuratedMemoryTexts([{ target: 'memory', text: 'seed line' }], user);
    await Promise.all([
        curated.setCuratedMemoryTexts([{ target: 'memory', text: 'from the dream' }], user),
        curated.applyCuratedMemoryOps('memory', [{ action: 'add', content: 'from the review' }], { username: user }),
    ]);
    const text = await curated.getCuratedMemoryText('memory', user);
    assert.ok(text.includes('from the dream') && text.includes('from the review'), `both writes survive: ${text}`);
});

test('a forged tool refuses shared-policy private ranges and trailing-dot localhost', async () => {
    const { validateProposal } = await import('../src/services/tools/forgedTools/proposalRules');
    const base = { name: 'probe', description: 'reads a public endpoint', parameters: {}, method: 'GET' as const };
    for (const host of ['100.64.0.1', '198.18.0.1', 'localhost.']) {
        const verdict = validateProposal({ ...base, urlTemplate: `https://${host}/api/data` });
        assert.equal(verdict.ok, false, `${host} must be refused`);
        assert.ok(verdict.errors.some(e => /private\/loopback/.test(e)), `${host}: ${verdict.errors.join('; ')}`);
    }
    const open = validateProposal({ ...base, urlTemplate: 'https://example.com/api/data' });
    assert.equal(open.ok, true, open.errors.join('; '));
});

test('a successful file write clears the fallback so it cannot shadow newer bytes', async () => {
    const win = globalThis.window as unknown as { electronAPI?: unknown };
    const previousBridge = win.electronAPI;
    const files = new Map<string, string>();
    const key = 'wavec1-fallback-then-write';
    const removedKey = 'wavec1-fallback-then-remove';
    const failures = new Map<string, number>([[`prefs/${key}`, 1], [`prefs/${removedKey}`, 1]]);
    win.electronAPI = {
        store: {
            read: async (fileKey: string) => ({ ok: true, value: files.get(fileKey) ?? null }),
            write: async (fileKey: string, value: string) => {
                const left = failures.get(fileKey) ?? 0;
                if (left > 0) {
                    failures.set(fileKey, left - 1);
                    return { ok: false, error: 'disk full (injected)' };
                }
                files.set(fileKey, value);
                return { ok: true };
            },
            remove: async (fileKey: string) => { files.delete(fileKey); return { ok: true }; },
            list: async () => ({ ok: true, keys: [] }),
        },
    };
    try {
        const { writeStore, readStore, removeStore } = await import('../src/services/infrastructure/storeBackend');
        files.set(`prefs/${key}`, 'old-bytes');
        assert.equal((await writeStore(key, 'v1')).ok, false, 'write 1 fails to the fallback');
        assert.equal(storage.getItem(key), 'v1');
        assert.equal((await writeStore(key, 'v2')).ok, true, 'write 2 lands in the file');
        assert.equal(storage.getItem(key), null, 'the stale fallback is cleared by the successful write');
        assert.deepEqual(await readStore(key), { ok: true, value: 'v2' }, 'the read sees the newer file, never v1');
        assert.equal(files.get(`prefs/${key}`), 'v2');

        // A removed key cannot be resurrected by its fallback copy.
        assert.equal((await writeStore(removedKey, 'ghost')).ok, false);
        assert.equal(storage.getItem(removedKey), 'ghost');
        await removeStore(removedKey);
        assert.equal(storage.getItem(removedKey), null, 'remove clears the fallback copy');
        assert.deepEqual(await readStore(removedKey), { ok: true, value: null }, 'and the key is not resurrected');
    } finally {
        storage.removeItem(key);
        storage.removeItem(removedKey);
        if (previousBridge === undefined) delete win.electronAPI;
        else win.electronAPI = previousBridge;
    }
});

test('backup restore accepts an escaped desktop file key', async (t) => {
    const user = 'waveC1-escaped-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    const { importPreferencesData, isRestorablePreferenceKey } = await import('../src/services/infrastructure/ExportService');
    const { listedKeyFor } = await import('../src/services/infrastructure/PreferencesService');
    const canonical = 'skill_revision_state_v1:alice';
    const escaped = listedKeyFor(canonical);
    assert.notEqual(escaped, canonical, 'the colon is escaped in the file store spelling');
    assert.equal(isRestorablePreferenceKey(canonical), true);
    assert.equal(isRestorablePreferenceKey(escaped), true, 'the escaped spelling is restorable too');
    const report = await importPreferencesData({ [escaped]: { revision: 3 } });
    assert.equal(report.skippedKeys.includes(escaped), false, 'not skipped as an unknown key');
    assert.equal(report.keysWritten, 1);
    assert.deepEqual(JSON.parse(storage.getItem(escaped) ?? 'null'), { revision: 3 });
    storage.removeItem(escaped);
});

test('a restore brings back what August remembers and whether it is paused', async (t) => {
    const user = 'waveC1-memory-user';
    restoreActiveUser(t);
    storage.setItem('last_active_user', user);
    const { importPreferencesData } = await import('../src/services/infrastructure/ExportService');
    const { listedKeyFor } = await import('../src/services/infrastructure/PreferencesService');
    const { getCuratedMemoryText } = await import('../src/services/learning/curatedMemory/curatedStore');
    const { readSkillMeta } = await import('../src/services/learning/skills/skillStatus');
    const { getAutonomyMode, initAutonomy } = await import('../src/services/trade/autonomySettings');
    const { loadState } = await import('../src/services/selfMod/promptRevision/store');
    await initAutonomy(user);
    assert.equal(getAutonomyMode(user), 'autonomous');

    const backup = {
        [`curated_memory_v1_${user}`]: { version: 1, user: 'Trades in Manila time.', memory: 'Likes retests.' },
        [`curated_memory_migrated_v1_${user}`]: '2026-12-01T00:00:00.000Z',
        [`skill_meta_v1_${user}`]: { retest: { status: 'verified' } },
        [`rejected_fingerprints_v1_${user}`]: [],
        [`memory_amendments_v1:${user}`]: [],
        [`harness_optimization_v1_${user}`]: { lastPassAt: '2026-12-01T00:00:00.000Z' },
        [`autonomy_settings_v1_${user}`]: { mode: 'paused' },
    };
    const { isRestorablePreferenceKey } = await import('../src/services/infrastructure/ExportService');
    for (const key of Object.keys(backup)) assert.equal(isRestorablePreferenceKey(listedKeyFor(key)), true, `${key} as a desktop file`);
    const report = await importPreferencesData(backup);
    assert.deepEqual([report.skippedKeys, report.failedKeys], [[], []]);
    assert.equal(await getCuratedMemoryText('user', user), 'Trades in Manila time.');
    assert.equal(await getCuratedMemoryText('memory', user), 'Likes retests.');
    assert.equal((await readSkillMeta(user)).retest.status, 'verified');
    assert.equal((await loadState(user)).lastPassAt, '2026-12-01T00:00:00.000Z');
    assert.equal(getAutonomyMode(user), 'paused', 'without a restart');
    Object.keys(backup).forEach(key => storage.removeItem(key));
});

test('multiple system messages are joined for messages/responses payloads', async () => {
    const { joinSystemMessages } = await import('../src/services/providers/providerRequestMappers');
    const joined = joinSystemMessages([
        { role: 'system', content: 'first system' },
        { role: 'user', content: 'hi' },
        { role: 'system', content: 'second system' },
    ]);
    assert.equal(joined, 'first system\n\nsecond system', 'later system rows (compaction digest, quick prefix) are kept in order');
});
