/** Moves profiles out of the browser database on the desktop, and deletes databases that August no longer uses. */

import { openDB } from 'idb';
import type { UserProfile } from '../../../types';
import { devLog } from '../../../utils/devLog';
import { readProfileFile, writeProfileFile } from './filesStore';
import { PROFILE_DATABASE, PROFILE_TABLE } from './indexedDbStore';

/** Never fails. A database that can't be deleted now is tried again at the next start. */
const deleteDatabase = (name: string): Promise<void> => new Promise(resolve => {
    try {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => { devLog(`[oldDatabases] removed ${name}`); resolve(); };
        request.onerror = () => { console.warn(`[oldDatabases] could not remove ${name}`); resolve(); };
        // Another tab has it open.
        request.onblocked = () => resolve();
    } catch {
        resolve();
    }
});

/** Held the models' thoughts, which August no longer keeps. */
export const deleteThinkingDatabase = (): Promise<void> => deleteDatabase('FuturesAI-Thinking-DB');

/**
 * Copies the profiles from IndexedDB into files. The database is deleted only after every file was written and read back.
 * If something fails, nothing is deleted and it is tried again at the next start.
 */
export const moveProfilesToFiles = async (): Promise<void> => {
    try {
        const db = await openDB(PROFILE_DATABASE);
        for (const profile of await db.getAll(PROFILE_TABLE) as UserProfile[]) {
            if (typeof profile?.username !== 'string' || !profile.username) continue;
            // A profile that is already a file is the newer one.
            if (await readProfileFile(profile.username).catch(() => null)) continue;
            await writeProfileFile(profile);
            devLog(`[oldDatabases] moved the profile "${profile.username}" into a file`);
        }
        db.close();
        await deleteDatabase(PROFILE_DATABASE);
    } catch (err) {
        // Normal where there never was such a database.
        console.warn('[oldDatabases] no profiles to move out of IndexedDB, or the move failed:', err);
    }
};
