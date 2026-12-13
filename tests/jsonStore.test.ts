/**
 * jsonStore: one JSON read/write path over storeBackend, a typed key, and the
 * optional count / byte bounds. The web backend is localStorage.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installStorageShim } from './helpers/testEnvironment';

installStorageShim();

const js = await import('../src/services/infrastructure/jsonStore');

interface Row { id: string; n: number }

const parseRow = (value: unknown): Row | null => {
    const v = value as Partial<Row> | null;
    return v && typeof v.id === 'string' && typeof v.n === 'number' ? { id: v.id, n: v.n } : null;
};

const KEY = js.jsonStoreKey<Row>('json_store_test_v1');

test('a typed key round-trips its JSON value and reads a missing key as empty', async () => {
    localStorage.removeItem(KEY);
    assert.deepEqual(await js.readJson(KEY, parseRow, () => ({ id: '', n: 0 })), {
        ok: true, value: { id: '', n: 0 },
    });
    assert.deepEqual(await js.writeJson(KEY, { id: 'a', n: 1 }), { ok: true });
    assert.equal(localStorage.getItem(KEY), '{"id":"a","n":1}');
    assert.deepEqual(await js.readJson(KEY, parseRow, () => ({ id: '', n: 0 })), {
        ok: true, value: { id: 'a', n: 1 },
    });
    await js.removeJson(KEY);
    assert.equal(localStorage.getItem(KEY), null);
});

test('invalid JSON and an invalid shape come back through the one error path', async () => {
    localStorage.setItem(KEY, '{not json');
    const broken = await js.readJson(KEY, parseRow, () => ({ id: '', n: 0 }), 'row');
    assert.equal(broken.ok, false);
    assert.match(broken.ok ? '' : broken.error, /^stored row is not JSON:/);

    localStorage.setItem(KEY, '{"id":"a"}');
    const wrong = await js.readJson(KEY, parseRow, () => ({ id: '', n: 0 }), 'row');
    assert.deepEqual(wrong, { ok: false, error: 'stored row is not valid' });
    localStorage.removeItem(KEY);
});

test('a count bound keeps the newest items', async () => {
    const key = js.jsonStoreKey<number[]>('json_store_test_items_v1');
    assert.deepEqual(await js.writeJson(key, [1, 2, 3, 4], { maxItems: 2 }), { ok: true });
    assert.equal(localStorage.getItem(key), '[3,4]');
    localStorage.removeItem(key);
});

test('a byte bound refuses the write and leaves the stored bytes alone', async () => {
    const key = js.jsonStoreKey<string>('json_store_test_bytes_v1');
    await js.writeJson(key, 'old');
    assert.equal((await js.writeJson(key, 'too long', { maxChars: 5 })).ok, false);
    assert.equal(localStorage.getItem(key), '"old"');
    localStorage.removeItem(key);
});
