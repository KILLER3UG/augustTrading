/** Profiles on the desktop: one file for each. */

import type { UserProfile } from '../../../types';
import { listStoreKeys, readStore, readStoreByFileKey, removeStore, writeStore } from '../storeBackend';
import { oneAtATime } from '../writeLock';
import type { ProfileStore } from './types';

export const PROFILE_KEY_PREFIX = 'user_profile_v1_';

const profileKey = (username: string): string => `${PROFILE_KEY_PREFIX}${username}`;

const runWrite = oneAtATime();

export const readProfileFile = async (username: string): Promise<UserProfile | null> => {
    const file = await readStore(profileKey(username));
    if (!file.ok) throw new Error(file.error ?? 'profile read failed');
    if (file.value == null) return null;
    try {
        return JSON.parse(file.value) as UserProfile;
    } catch (err) {
        console.error(`[filesStore] the stored profile for "${username}" is unreadable:`, err);
        throw new Error('the stored profile is unreadable', { cause: err });
    }
};

/** Reads the file back afterwards, because a write can be dropped without an error. */
export const writeProfileFile = async (profile: UserProfile): Promise<void> => {
    const written = await writeStore(profileKey(profile.username), JSON.stringify(profile));
    if (!written.ok) throw new Error(written.error ?? 'profile write failed');
    const back = await readProfileFile(profile.username);
    if (!back || back.updatedAt !== profile.updatedAt) {
        throw new Error('the profile write could not be read back');
    }
};

/** The name inside a file. The file's own name won't do, because some letters are changed there. */
const usernameInFile = async (fileKey: string): Promise<string | null> => {
    const file = await readStoreByFileKey(fileKey);
    if (!file.ok || file.value == null) return null;
    try {
        const { username } = JSON.parse(file.value) as { username?: unknown };
        return typeof username === 'string' && username ? username : null;
    } catch {
        return null;
    }
};

export const filesStore: ProfileStore = {
    kind: 'files',

    usernames: async () => {
        const names: string[] = [];
        for (const fileKey of await listStoreKeys(`prefs/${PROFILE_KEY_PREFIX}`) ?? []) {
            const name = await usernameInFile(fileKey);
            if (name) names.push(name);
        }
        return names.sort((a, b) => a.localeCompare(b));
    },

    read: readProfileFile,

    change: (username, { next, afterSave, replaceDamaged }) => runWrite(async () => {
        const stored = await readProfileFile(username).catch(err => {
            if (replaceDamaged) return null;
            throw err;
        });
        const saved = next(stored);
        await writeProfileFile(saved);
        await afterSave(stored, saved);
    }),

    // After a running save, or that save would bring the profile back.
    remove: (username) => runWrite(async () => {
        await removeStore(profileKey(username));
    }),
};
