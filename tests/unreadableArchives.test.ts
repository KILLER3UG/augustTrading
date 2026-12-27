/** A trade archive that can't be read must stay exactly as it is on disk. */
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWindowShim } from './helpers/testEnvironment';
import type { UnifiedTrainingRecord } from '../src/types/training';

const files = new Map<string, string>();
const failing = new Map<string, 'refuses' | 'throws'>();
const store = {
    read: async (key: string) => {
        if (failing.get(key) === 'throws') throw new Error('bridge closed');
        if (failing.has(key)) return { ok: false, error: 'read failed: EBUSY' };
        return { ok: true, value: files.get(key) ?? null };
    },
    write: async (key: string, value: string) => { files.set(key, value); return { ok: true }; },
    remove: async (key: string) => { files.delete(key); return { ok: true }; },
    list: async (prefix: string) => ({ ok: true, keys: [...files.keys()].filter(k => k.startsWith(prefix)) }),
};
const win: Record<string, unknown> = { ...createWindowShim(), electronAPI: { store } };
(globalThis as unknown as Record<string, unknown>).window = win;

const caseArchive = () => import('../src/services/learning/caseBook/caseArchiveStore');
const trainingArchive = () => import('../src/services/learning/trainingData/trainingArchive');

const gradedCall = (i: number) => ({
    id: `case-${i}`, kind: 'signal' as const, coin: 'SOL', dir: 'long' as const, at: 1_700_000_000_000 + i,
    situation: { regime: 'range' as const, session: 'Asia' as const }, r: 1, movePct: null, worked: true, note: '',
});
const trainingRow = (i: number): UnifiedTrainingRecord => ({
    schemaVersion: 2, id: `row-${i}`, recordType: 'signal', symbol: 'SOLUSDT', direction: 'long', atMs: 1_700_000_000_000 + i,
    decision: { entry: 100, stopLoss: 95 }, outcome: { resolved: false }, lesson: {}, provenance: {},
} as unknown as UnifiedTrainingRecord);

const archives = [
    {
        name: 'case archive',
        file: 'case_book/ada',
        add: async (i: number) => (await caseArchive()).appendCaseArchive('ada', [gradedCall(i)]),
        ids: async () => (await (await caseArchive()).readCaseArchive('ada')).map(c => c.id),
        id: (i: number) => `case-${i}`,
    },
    {
        name: 'training archive',
        file: 'training_archive/ada',
        add: async (i: number) => (await trainingArchive()).upsertTrainingRecords([trainingRow(i)], 'ada'),
        ids: async () => (await (await trainingArchive()).readTrainingArchive('ada')).map(r => r.id),
        id: (i: number) => `row-${i}`,
    },
];

beforeEach(async () => {
    files.clear();
    failing.clear();
    await (await caseArchive()).__resetCaseArchiveForTests();
    (await trainingArchive()).__resetTrainingArchiveForTests();
});

for (const archive of archives) {
    describe(`${archive.name} that can't be read`, () => {
        for (const how of ['refuses', 'throws'] as const) {
            it(`is left alone when the file store ${how}, and grows again afterwards`, async () => {
                assert.equal((await archive.add(1)).ok, true);
                const saved = files.get(archive.file);
                assert.ok(saved);

                failing.set(archive.file, how);
                const refused = await archive.add(2);
                assert.equal(refused.ok, false);
                assert.equal(refused.added, 0);
                assert.match(refused.error ?? '', /could not be read, so nothing was added/);
                await archive.ids();
                assert.equal(files.get(archive.file), saved);

                failing.clear();
                assert.equal((await archive.add(2)).ok, true);
                assert.deepEqual(await archive.ids(), [archive.id(1), archive.id(2)]);
            });
        }

        for (const damaged of ['', '{"user":"ada","envelo', 'null', '{"user":"ada"}', '{"user":"ada","envelope":{"v":1}}']) {
            it(`is left alone when the file holds ${JSON.stringify(damaged)}`, async () => {
                files.set(archive.file, damaged);
                const refused = await archive.add(1);
                assert.equal(refused.ok, false);
                assert.match(refused.error ?? '', /damaged/);
                await archive.ids();
                assert.equal(files.get(archive.file), damaged);
            });
        }

        it('starts normally when there is no file', async () => {
            assert.equal((await archive.add(1)).ok, true);
            assert.deepEqual(await archive.ids(), [archive.id(1)]);
        });
    });
}

describe('a backup', () => {
    it("does not replace a file it can't read with an older August's copy", async () => {
        const { appendCaseArchive, listCaseArchiveRecords } = await caseArchive();
        win.electronAPI = undefined;
        await appendCaseArchive('ada', [gradedCall(1)]);
        win.electronAPI = { store };

        files.set('case_book/ada', '{"user":"ada","envelo');
        await listCaseArchiveRecords();
        assert.equal(files.get('case_book/ada'), '{"user":"ada","envelo');

        files.set('case_book/ada', 'the newer archive');
        failing.set('case_book/ada', 'refuses');
        await listCaseArchiveRecords();
        assert.equal(files.get('case_book/ada'), 'the newer archive');
    });
});

describe('filling in missing indicators', () => {
    it('reports the problem instead of claiming rows were filled', async () => {
        const { backfillTrainingCorpus } = await import('../src/services/journal/indicatorBackfill');
        await (await trainingArchive()).upsertTrainingRecords([trainingRow(1)], 'ada');
        const saved = files.get('training_archive/ada');
        failing.set('training_archive/ada', 'refuses');
        const fetchCandles = async (_symbol: string, _interval: string, start: number) => Array.from({ length: 100 }, (_, i) => ({
            time: start / 1000 + i * 900, open: 100, high: 101 + (i % 3), low: 99, close: 100 + (i % 2), volume: 5,
        }));
        await assert.rejects(
            backfillTrainingCorpus({ user: 'ada', trades: [], fetchCandles: fetchCandles as never }),
            /could not be read, so nothing was added/,
        );
        assert.equal(files.get('training_archive/ada'), saved);
    });
});
