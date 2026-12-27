/**
 * Phase 2 desktop file backing for the case-book archive and message images.
 *
 * Runs with a fake `window.electronAPI.store` that enforces the real
 * `crates/august-runtime/src/store.rs` key rule (plain segments, bounded length) so an
 * escaping bug fails here instead of silently dropping bytes on desktop.
 * Node has no `indexedDB`, so the pre-file fallback is exercised through the
 * archive's in-memory mirror, the same source the IndexedDB read uses.
 */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWindowShim } from './helpers/testEnvironment';

const SEGMENT = /^[A-Za-z0-9._-]{1,120}$/;
const validKey = (key: string): boolean =>
    key.split('/').every(part => SEGMENT.test(part) && part !== '.' && part !== '..');

interface FakeStore {
    files: Map<string, string>;
    writes: () => number;
    bridge: {
        read: (key: string) => Promise<{ ok: boolean; value?: string | null; error?: string }>;
        write: (key: string, value: string) => Promise<{ ok: boolean; error?: string }>;
        remove: (key: string) => Promise<{ ok: boolean; error?: string }>;
        list: (prefix: string) => Promise<{ ok: boolean; keys?: string[]; error?: string }>;
    };
}

const createFakeStore = (): FakeStore => {
    const files = new Map<string, string>();
    let writes = 0;
    return {
        files,
        writes: () => writes,
        bridge: {
            read: async (key) => (validKey(key)
                ? { ok: true, value: files.get(key) ?? null }
                : { ok: false, error: `invalid store key: ${key}` }),
            write: async (key, value) => {
                if (!validKey(key)) return { ok: false, error: `invalid store key: ${key}` };
                writes += 1;
                files.set(key, value);
                return { ok: true };
            },
            remove: async (key) => {
                if (!validKey(key)) return { ok: false, error: `invalid store key: ${key}` };
                files.delete(key);
                return { ok: true };
            },
            list: async (prefix) => ({ ok: true, keys: [...files.keys()].filter(k => k.startsWith(prefix)) }),
        },
    };
};

const fake = createFakeStore();
const g = globalThis as unknown as Record<string, unknown>;
const win: Record<string, unknown> = { ...createWindowShim(), electronAPI: { store: fake.bridge } };
g.window = win;

/** Run `fn` with no desktop store, to seed the pre-file fallback. */
const withoutDesktopStore = async <T>(fn: () => Promise<T>): Promise<T> => {
    const saved = win.electronAPI;
    win.electronAPI = undefined;
    try {
        return await fn();
    } finally {
        win.electronAPI = saved;
    }
};

const archive = () => import('../src/services/learning/caseBook/caseArchiveStore');
const images = () => import('../src/services/infrastructure/messageImageStore');

const caseAt = (i: number) => ({
    id: `phase2-case-${i}`,
    kind: 'signal' as const,
    coin: 'SOL',
    dir: 'long' as const,
    at: 1_700_000_000_000 + i * 60_000,
    situation: { regime: 'range' as const, session: 'Asia' as const },
    r: i % 2 === 0 ? 1 : -1,
    movePct: null,
    worked: i % 2 === 0,
    note: `case ${i}`,
});

beforeEach(() => {
    fake.files.clear();
});

describe('case-book archive on the desktop file store', () => {
    it('writes case_book/<escaped-user> and reads it back', async () => {
        const { appendCaseArchive, readCaseArchive, __resetCaseArchiveForTests } = await archive();
        await __resetCaseArchiveForTests();
        const user = 'phase2 user-a';

        const res = await appendCaseArchive(user, [caseAt(1), caseAt(2)]);
        assert.equal(res.ok, true);
        assert.equal(res.total, 2);
        assert.equal(res.added, 2);

        const file = 'case_book/phase2-20user-2da';
        assert.ok(fake.files.has(file), `expected ${file}, got ${[...fake.files.keys()].join(', ')}`);
        assert.deepEqual((await readCaseArchive(user)).map(c => c.id), ['phase2-case-1', 'phase2-case-2']);
    });

    it('keeps appending idempotent across the file store', async () => {
        const { appendCaseArchive, readCaseArchive, __resetCaseArchiveForTests } = await archive();
        await __resetCaseArchiveForTests();
        const user = 'phase2-idem';
        await appendCaseArchive(user, [caseAt(1)]);
        const again = await appendCaseArchive(user, [{ ...caseAt(1), r: 3, worked: true }]);
        assert.equal(again.ok, true);
        assert.equal(again.added, 0);
        assert.equal(again.total, 1);
        const rows = await readCaseArchive(user);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].r, 3, 'the more complete record replaces, never adds');
    });

    it('migrates a pre-file archive into the file on first read', async () => {
        const { appendCaseArchive, readCaseArchive, __resetCaseArchiveForTests } = await archive();
        await __resetCaseArchiveForTests();
        const user = 'phase2-legacy';

        await withoutDesktopStore(async () => {
            await appendCaseArchive(user, [caseAt(7)]);
        });
        assert.equal(fake.files.size, 0, 'nothing written while the store is absent');

        const rows = await readCaseArchive(user);
        assert.deepEqual(rows.map(c => c.id), ['phase2-case-7']);
        const file = fake.files.get('case_book/phase2-2dlegacy');
        assert.ok(file, 'the legacy record was migrated on read');
        assert.match(file, /phase2-case-7/);
    });

    it('lists records under the ExportService namespace and migrates legacy users', async () => {
        const { appendCaseArchive, listCaseArchiveRecords, __resetCaseArchiveForTests } = await archive();
        const { caseArchiveKey } = await import('../src/services/learning/caseBook/mergeCaseArchive');
        await __resetCaseArchiveForTests();

        await appendCaseArchive('phase2-file-user', [caseAt(1)]);
        await withoutDesktopStore(async () => {
            await appendCaseArchive('phase2-memory-user', [caseAt(2)]);
        });

        const records = await listCaseArchiveRecords();
        assert.deepEqual(Object.keys(records).sort(), [
            caseArchiveKey('phase2-file-user'),
            caseArchiveKey('phase2-memory-user'),
        ]);
        assert.equal(records[caseArchiveKey('phase2-file-user')].cases[0].id, 'phase2-case-1');
        assert.equal(records[caseArchiveKey('phase2-memory-user')].cases[0].id, 'phase2-case-2');
        assert.ok(fake.files.has('case_book/phase2-2dmemory-2duser'), 'listing migrates what a backup would otherwise omit');
    });

    it('restores by merging, and rejects a foreign key', async () => {
        const { appendCaseArchive, readCaseArchive, restoreCaseArchive, __resetCaseArchiveForTests } = await archive();
        const { caseArchiveKey } = await import('../src/services/learning/caseBook/mergeCaseArchive');
        await __resetCaseArchiveForTests();
        const user = 'phase2-restore';
        await appendCaseArchive(user, [caseAt(1)]);

        const restored = await restoreCaseArchive(caseArchiveKey(user), { v: 1, cases: [caseAt(2)] });
        assert.equal(restored.ok, true);
        assert.equal(restored.total, 2);
        assert.deepEqual((await readCaseArchive(user)).map(c => c.id), ['phase2-case-1', 'phase2-case-2']);

        const foreign = await restoreCaseArchive('signal_ledger_v1:x', { cases: [caseAt(3)] });
        assert.equal(foreign.ok, false);
        assert.match(foreign.error ?? '', /not a case-archive key/);

        const garbage = await restoreCaseArchive(caseArchiveKey('phase2-garbage'), { nope: true });
        assert.equal(garbage.ok, true);
        assert.equal(garbage.added, 0);
    });

    it('round-trips a backup: list then restore reproduces the archive', async () => {
        const { appendCaseArchive, readCaseArchive, listCaseArchiveRecords, restoreCaseArchive, __resetCaseArchiveForTests } = await archive();
        await __resetCaseArchiveForTests();
        const user = 'phase2-backup';
        await appendCaseArchive(user, [caseAt(1), caseAt(2)]);
        const backup = await listCaseArchiveRecords();
        const before = (await readCaseArchive(user)).map(c => c.id);

        await __resetCaseArchiveForTests();
        assert.equal((await readCaseArchive(user)).length, 0);
        for (const [key, value] of Object.entries(backup)) {
            const res = await restoreCaseArchive(key, value);
            assert.equal(res.ok, true, key);
        }
        assert.deepEqual((await readCaseArchive(user)).map(c => c.id), before);
    });
});

describe('message images on the desktop file store', () => {
    it('stores images under images/<conv>/<msg> and reads them from the file', async () => {
        const { putMessageImages, getMessageImages } = await images();
        const conv = 'conv phase2';
        const msg = 'msg-1';
        const payload = ['data:image/png;base64,AAA'];

        assert.equal(await putMessageImages(conv, msg, payload), true);
        const file = 'images/conv-20phase2/msg-2d1';
        assert.ok(fake.files.has(file), `expected ${file}, got ${[...fake.files.keys()].join(', ')}`);

        // Seed a second key directly so the read cannot be served by the cache.
        fake.files.set('images/conv-20phase2/msg-2d2', JSON.stringify({ key: `${conv}__msg-2`, images: ['B'], updatedAt: 1 }));
        assert.deepEqual(await getMessageImages(conv, 'msg-2'), ['B']);
    });

    it('short-circuits an unchanged re-PUT, and writes again after GC', async () => {
        const { putMessageImages, deleteMessageImages } = await images();
        const conv = 'conv-fingerprint';
        const msg = 'msg-1';
        const payload = ['data:image/png;base64,FP'];

        assert.equal(await putMessageImages(conv, msg, payload), true);
        const writes = fake.writes();
        assert.equal(await putMessageImages(conv, msg, payload), true);
        assert.equal(fake.writes(), writes, 'the identical payload skips the durable write');

        await deleteMessageImages(conv);
        assert.equal(fake.files.has('images/conv-2dfingerprint/msg-1'), false);
        assert.equal(await putMessageImages(conv, msg, payload), true);
        assert.equal(fake.writes(), writes + 1, 'the fingerprint was purged with the row');
    });

    it('rehydrates a conversation without leaking a prefix-sharing conversation', async () => {
        const { putMessageImages, getConversationImages } = await images();
        await putMessageImages('c1', 'm1', ['ONE']);
        await putMessageImages('c1x', 'm1', ['OTHER']);

        const rows = await getConversationImages('c1');
        assert.deepEqual(Object.keys(rows), ['m1']);
        assert.deepEqual(rows.m1, ['ONE']);
    });

    it('GCs one conversation and leaves the others', async () => {
        const { putMessageImages, getConversationImages, deleteMessageImages } = await images();
        await putMessageImages('gc-a', 'm1', ['A1']);
        await putMessageImages('gc-a', 'm2', ['A2']);
        await putMessageImages('gc-b', 'm1', ['B1']);

        await deleteMessageImages('gc-a');
        assert.deepEqual(Object.keys(await getConversationImages('gc-a')), []);
        assert.deepEqual(Object.keys(await getConversationImages('gc-b')), ['m1']);
        assert.deepEqual([...fake.files.keys()], ['images/gc-2db/m1']);
    });

    it('bulk GCs several conversations in one call', async () => {
        const { putMessageImages, deleteMessageImagesForConversations } = await images();
        await putMessageImages('bulk-a', 'm1', ['A']);
        await putMessageImages('bulk-b', 'm1', ['B']);
        await putMessageImages('bulk-c', 'm1', ['C']);

        await deleteMessageImagesForConversations(['bulk-a', 'bulk-b', 'bulk-a']);
        assert.deepEqual([...fake.files.keys()], ['images/bulk-2dc/m1']);
    });

    it('reports nothing for a missing file and creates none', async () => {
        const { getMessageImages } = await images();
        assert.equal(await getMessageImages('missing-conv', 'missing-msg'), undefined);
        assert.equal([...fake.files.keys()].some(k => k.startsWith('images/missing-2dconv/')), false);
    });

    it('accepts empty ids and empty payloads without writing', async () => {
        const { putMessageImages } = await images();
        const writes = fake.writes();
        assert.equal(await putMessageImages('', 'm1', ['A']), true);
        assert.equal(await putMessageImages('c', '', ['A']), true);
        assert.equal(await putMessageImages('c', 'm1', []), true);
        assert.equal(fake.writes(), writes);
    });
});
