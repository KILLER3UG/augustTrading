/**
 * Loads and saves the traders' profiles. Where they are depends on the device, see `profileStore/`. Pictures in chats are
 * kept apart, see `profileStore/messagePictures.ts`.
 */

import { Capacitor } from '@capacitor/core';
import type { UserProfile } from '../../types';
import { devLog } from '../../utils/devLog';
import { isSqliteMigrated, migrateLocalStorageToPreferences, setSqliteMigrated } from './PreferencesService';
import { filesStore } from './profileStore/filesStore';
import { indexedDbStore, openProfileDatabase } from './profileStore/indexedDbStore';
import {
    deleteAllPictures,
    deletePicturesOfRemovedChats,
    putBackPictures,
    takeOutPictures,
} from './profileStore/messagePictures';
import { deleteThinkingDatabase, moveProfilesToFiles } from './profileStore/oldDatabases';
import { openSqlite } from './profileStore/sqlite/connection';
import { copyProfilesFromIndexedDb, sqliteStore } from './profileStore/sqlite/sqliteStore';
import type { ProfileStore } from './profileStore/types';
import { isDesktopShell, isNativePlatform } from './runtimePlatform';

type ProfileFields = Partial<Omit<UserProfile, 'username'>>;

// ── Opening ─────────────────────────────────────────────────────────────────

const openOnPhone = async (): Promise<ProfileStore> => {
    if (await openSqlite() && !await isSqliteMigrated()) {
        await migrateLocalStorageToPreferences();
        if (await copyProfilesFromIndexedDb()) await setSqliteMigrated();
    }
    return sqliteStore;
};

const openStore = async (): Promise<ProfileStore> => {
    void deleteThinkingDatabase();
    if (isDesktopShell()) {
        await moveProfilesToFiles();
        return filesStore;
    }
    if (isNativePlatform()) return openOnPhone();
    await openProfileDatabase();
    return indexedDbStore;
};

let opening: Promise<ProfileStore> | null = null;

/** Opens the store on the first call, because a save can come before the app has prepared it. */
const getStore = (): Promise<ProfileStore> => {
    opening ??= openStore().then(store => {
        devLog(`[dbService] profiles are in: ${store.kind}`);
        return store;
    }).catch((err: unknown) => {
        // The next call tries again.
        opening = null;
        throw err;
    });
    return opening;
};

export const initDatabase = async (): Promise<void> => {
    await getStore();
};

// ── Reading ─────────────────────────────────────────────────────────────────

export const getAllUsernames = async (): Promise<string[]> => (await getStore()).usernames();

/** Throws if the stored profile is damaged. Undefined only means that there is none. */
export const getUserProfile = async (username: string): Promise<UserProfile | undefined> => {
    const profile = await (await getStore()).read(username);
    if (profile) await putBackPictures(profile);
    return profile ?? undefined;
};

export const getStorageInfo = async (): Promise<{
    platform: string;
    storageType: ProfileStore['kind'];
    userCount: number;
}> => {
    const store = await getStore();
    return {
        platform: Capacitor.getPlatform(),
        storageType: store.kind,
        userCount: (await store.usernames()).length,
    };
};

// ── Saving ──────────────────────────────────────────────────────────────────

const withFields = (username: string, stored: UserProfile | null, fields: ProfileFields): UserProfile => {
    const now = new Date().toISOString();
    const profile: UserProfile = {
        username,
        conversations: [],
        tradeLog: [],
        tradeSummaries: [],
        finalTradeSummary: null,
        settings: { activeFrameworks: [] },
        ...stored,
        ...fields,
        updatedAt: now,
    };
    return { ...profile, createdAt: profile.createdAt || now };
};

/** Changes only the given fields. A profile that doesn't exist yet is created. */
export const saveUserProfile = async (username: string, data: ProfileFields): Promise<void> => {
    const fields = await takeOutPictures(data);
    await (await getStore()).change(username, {
        next: stored => withFields(username, stored, fields),
        afterSave: deletePicturesOfRemovedChats,
    });
};

/** Replaces the whole profile, also one that is damaged. */
export const overwriteUserProfile = async (profile: UserProfile): Promise<void> => {
    const withoutPictures = await takeOutPictures(profile);
    await (await getStore()).change(profile.username, {
        next: () => withoutPictures,
        afterSave: deletePicturesOfRemovedChats,
        replaceDamaged: true,
    });
};

export const deleteUserProfile = async (username: string): Promise<void> => {
    const store = await getStore();
    // Before the profile is gone, because only it knows which pictures belong to it.
    const profile = await store.read(username).catch((err: unknown) => {
        console.warn('[dbService] could not find the pictures of a deleted profile:', err);
        return null;
    });
    await store.remove(username);
    await deleteAllPictures(profile);
};
