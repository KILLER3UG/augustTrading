/** Saves and loads a profile in a real SQLite database, as the phone apps do. */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, it } from 'node:test';
import type { SQLiteDBConnection } from '@capacitor-community/sqlite';
import { readProfile } from '../src/services/infrastructure/profileStore/sqlite/readProfile';
import { deleteProfile, saveProfile } from '../src/services/infrastructure/profileStore/sqlite/saveProfile';
import { createTables } from '../src/services/infrastructure/profileStore/sqlite/tables';
import type { UserProfile } from '../src/types';

let sqlite: DatabaseSync;
let failOn: RegExp | null;

const db = {
    execute: async (sql: string) => { sqlite.exec(sql); },
    run: async (sql: string, values: (string | number | null | undefined)[] = []) => {
        if (failOn?.test(sql)) throw new Error('disk full');
        sqlite.prepare(sql).run(...values.map(value => value ?? null));
    },
    query: async (sql: string, values: string[] = []) => ({ values: sqlite.prepare(sql).all(...values) }),
} as unknown as SQLiteDBConnection;

const profile = (tradeIds: string[]): UserProfile => ({
    username: 'Ana',
    settings: { activeFrameworks: [] },
    finalTradeSummary: null,
    tradeSummaries: [],
    tradeLog: tradeIds.map(id => ({
        id, timestamp: `2026-01-0${id}`, outcome: 'WIN', notes: `note ${id}`,
        analysis: { coinName: 'BTCUSDT', stopLoss: '94500 4h' },
    })),
    conversations: [{ id: 'chat', title: 'Chat', timestamp: 1_700_000_000_000, messages: [{ id: 'm', text: 'hi' }] }],
} as unknown as UserProfile);

const storedTrades = async () => (await readProfile(db, 'Ana'))?.tradeLog.map(trade => trade.id);

beforeEach(async () => {
    sqlite = new DatabaseSync(':memory:');
    failOn = null;
    await createTables(db);
    await deleteProfile(db, 'Ana');
});

describe('profiles in SQLite', () => {
    it('gives back what was saved, also fields without a column of their own', async () => {
        await saveProfile(db, profile(['1', '2']));
        const loaded = await readProfile(db, 'Ana');
        assert.deepEqual(loaded?.tradeLog.map(trade => (trade as { notes?: string }).notes), ['note 2', 'note 1']);
        assert.equal(loaded?.conversations[0].messages[0].text, 'hi');
        assert.equal(loaded?.conversations[0].timestamp, 1_700_000_000_000);
        assert.equal(sqlite.prepare('SELECT stopLoss FROM trades').get()?.stopLoss, 94500);
    });

    it('removes a trade that is no longer in the profile', async () => {
        await saveProfile(db, profile(['1', '2']));
        await saveProfile(db, profile(['2']));
        assert.deepEqual(await storedTrades(), ['2']);
    });

    it('undoes a failed save, and saves the same data at the next try', async () => {
        await saveProfile(db, profile(['1']));
        failOn = /INTO conversations|DELETE FROM trades/;
        await assert.rejects(saveProfile(db, profile(['2'])), /disk full/);
        assert.deepEqual(await storedTrades(), ['1']);
        failOn = null;
        await saveProfile(db, profile(['2']));
        assert.deepEqual(await storedTrades(), ['2']);
    });

    it('stores a deleted trader in full when they are created again', async () => {
        await saveProfile(db, profile(['1']));
        await deleteProfile(db, 'Ana');
        assert.equal(await readProfile(db, 'Ana'), null);
        await saveProfile(db, profile(['1']));
        assert.deepEqual(await storedTrades(), ['1']);
    });

    it('brings an older database up to date and doesn\'t repeat the steps', async () => {
        sqlite = new DatabaseSync(':memory:');
        sqlite.exec('CREATE TABLE saved_analyses (id TEXT); CREATE TABLE users (username TEXT PRIMARY KEY, createdAt TEXT, '
            + 'updatedAt TEXT, globalMemory TEXT, settings TEXT, finalTradeSummary TEXT, learningRules TEXT);');
        await createTables(db);
        await createTables(db);
        const steps = sqlite.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
        assert.deepEqual(steps.map(step => step.version), [2, 3, 4, 8, 9]);
        await saveProfile(db, profile(['1']));
        assert.deepEqual(await storedTrades(), ['1']);
        assert.equal(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'saved_analyses'").get(), undefined);
    });
});
