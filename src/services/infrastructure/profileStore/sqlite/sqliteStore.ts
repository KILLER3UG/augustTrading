/** Profiles on phones, in SQLite. If the database couldn't be opened, reading finds nothing and saving fails. */

import { devLog } from '../../../../utils/devLog';
import { runExclusiveWrite } from '../../writeLock';
import { indexedDbStore } from '../indexedDbStore';
import type { ProfileStore } from '../types';
import { getSqliteDb } from './connection';
import { readProfile } from './readProfile';
import { deleteProfile, saveProfile } from './saveProfile';

const requireDb = () => {
    const db = getSqliteDb();
    if (!db) throw new Error('Database not initialized');
    return db;
};

export const sqliteStore: ProfileStore = {
    kind: 'sqlite',

    usernames: async () => {
        const users = await getSqliteDb()?.query('SELECT username FROM users');
        return users?.values?.map(row => row.username) ?? [];
    },

    read: async (username) => {
        const db = getSqliteDb();
        return db ? readProfile(db, username) : null;
    },

    change: (username, { next, afterSave }) => runExclusiveWrite(async () => {
        const db = requireDb();
        const stored = await readProfile(db, username);
        const saved = next(stored);
        await saveProfile(db, saved);
        await afterSave(stored, saved);
    }),

    remove: async (username) => {
        const db = getSqliteDb();
        if (db) await runExclusiveWrite(() => deleteProfile(db, username));
    },
};

/** Copies the profiles of an older version out of the browser's storage. False means it must be tried again. */
export const copyProfilesFromIndexedDb = async (): Promise<boolean> => {
    try {
        for (const username of await indexedDbStore.usernames()) {
            // A profile with trades was copied before.
            if ((await sqliteStore.read(username))?.tradeLog.length) continue;
            const profile = await indexedDbStore.read(username);
            if (!profile) continue;
            await runExclusiveWrite(() => saveProfile(requireDb(), profile));
            devLog(`[sqlite] copied the profile "${username}" out of IndexedDB`);
        }
        return true;
    } catch (error) {
        console.error('[sqlite] could not copy the profiles out of IndexedDB:', error);
        return false;
    }
};
