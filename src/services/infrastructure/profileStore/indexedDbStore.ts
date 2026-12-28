/** Profiles on the web, in the browser's IndexedDB. The phone app reads its old profiles from here once. */

import { type IDBPDatabase, openDB } from 'idb';
import type { UserProfile } from '../../../types';
import { runExclusiveWrite } from '../writeLock';
import type { ProfileStore } from './types';

export const PROFILE_DATABASE = 'FuturesAI-DB';
export const PROFILE_TABLE = 'userProfiles';

let opened: Promise<IDBPDatabase> | null = null;

export const openProfileDatabase = (): Promise<IDBPDatabase> => {
    opened ??= openDB(PROFILE_DATABASE, 1, {
        upgrade(db) {
            if (!db.objectStoreNames.contains(PROFILE_TABLE)) {
                db.createObjectStore(PROFILE_TABLE, { keyPath: 'username' });
            }
        },
    }).catch((err: unknown) => {
        // A newer version of August made the database. Open it with the version it has.
        if ((err as { name?: string })?.name === 'VersionError') return openDB(PROFILE_DATABASE);
        throw err;
    }).catch((err: unknown) => {
        // The next call tries again.
        opened = null;
        throw err;
    });
    return opened;
};

export const indexedDbStore: ProfileStore = {
    kind: 'indexeddb',

    usernames: async () => await (await openProfileDatabase()).getAllKeys(PROFILE_TABLE) as string[],

    read: async (username) => await (await openProfileDatabase()).get(PROFILE_TABLE, username) ?? null,

    change: (username, { next, afterSave }) => runExclusiveWrite(async () => {
        const db = await openProfileDatabase();
        // One transaction, because another tab may save too. It ends by itself at the first wait for anything else.
        const tx = db.transaction(PROFILE_TABLE, 'readwrite');
        const stored = (await tx.store.get(username) as UserProfile | undefined) ?? null;
        const saved = next(stored);
        await tx.store.put(saved);
        await tx.done;
        await afterSave(stored, saved);
    }),

    remove: (username) => runExclusiveWrite(async () => {
        await (await openProfileDatabase()).delete(PROFILE_TABLE, username);
    }),
};
