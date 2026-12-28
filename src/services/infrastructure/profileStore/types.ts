/** What each of the three places for profiles can do: files on the desktop, SQLite on phones, IndexedDB on the web. */

import type { UserProfile } from '../../../types';

export interface ProfileChange {
    /** Makes the profile to save from the stored one, or from null when there is none. */
    next: (stored: UserProfile | null) => UserProfile;
    /** Runs after a successful save, before the next one may start. */
    afterSave: (stored: UserProfile | null, saved: UserProfile) => Promise<void>;
    /** Treats a stored profile that can't be read as missing. Without it the save stops. */
    replaceDamaged?: boolean;
}

export interface ProfileStore {
    kind: 'files' | 'sqlite' | 'indexeddb';
    usernames: () => Promise<string[]>;
    /** Null means that there is no such profile. A damaged one throws, or it would be taken for a new trader and lost. */
    read: (username: string) => Promise<UserProfile | null>;
    /** Reads, changes and saves without another save in between, which would lose fields. */
    change: (username: string, change: ProfileChange) => Promise<void>;
    remove: (username: string) => Promise<void>;
}
