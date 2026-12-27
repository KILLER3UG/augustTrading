/**
 * Stores the traders' profiles: as files on the desktop (storeBackend), in SQLite on phones, in IndexedDB on the web.
 * Callers don't notice the difference.
 */

import { openDB, IDBPDatabase } from 'idb';
import { UserProfile } from '../../types';
import { Capacitor } from '@capacitor/core';
import {
  initSqlite,
  sqliteGetAllUsernames,
  sqliteGetUserProfile,
  sqliteSaveUserProfile,
  sqliteDeleteUser,
  migrateFromIndexedDB
} from './SqliteService';
import { putMessageImages, getConversationImages, deleteMessageImagesForConversations } from './messageImageStore';
import { isDesktopShell, isNativePlatform } from './runtimePlatform';
import { readStore, writeStore, removeStore, listStoreKeys, readStoreByFileKey } from './storeBackend';
import { runExclusiveWrite } from './SqliteServiceHelpers';
import {
  isSqliteMigrated,
  setSqliteMigrated,
  migrateLocalStorageToPreferences
} from './PreferencesService';
import { devLog } from '../../utils/devLog';

// Which one is used

type Backend = 'desktop-files' | 'native-sqlite' | 'web-indexeddb';

const detectBackend = (): Backend => {
  if (isDesktopShell()) return 'desktop-files';
  if (isNativePlatform()) return 'native-sqlite';
  return 'web-indexeddb';
};

let backend: Backend = detectBackend();

// Desktop: files

/**
 * `listStoreKeys` finds all profiles by this beginning. The name itself is read from the content, because it may be
 * changed in the file name.
 */
export const PROFILE_KEY_PREFIX = 'user_profile_v1_';
const profileKey = (username: string): string => `${PROFILE_KEY_PREFIX}${username}`;

/** Saves run one after another. Each one reads the whole profile, changes it and writes it. */
let desktopWriteChain: Promise<unknown> = Promise.resolve();
const withDesktopWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = desktopWriteChain.then(fn, fn);
  desktopWriteChain = next.then(() => undefined, () => undefined);
  return next;
};

const desktopReadProfile = async (username: string): Promise<UserProfile | null> => {
  const res = await readStore(profileKey(username));
  if (!res.ok) throw new Error(res.error ?? 'profile read failed');
  if (res.value == null) return null;
  try {
    return JSON.parse(res.value) as UserProfile;
  } catch (err) {
    // A damaged profile must not look like a missing one, or a new profile would overwrite it.
    console.error(`[dbService] the stored profile for "${username}" is unreadable:`, err);
    throw new Error('the stored profile is unreadable', { cause: err });
  }
};

const desktopWriteProfile = async (profile: UserProfile): Promise<void> => {
  const res = await writeStore(profileKey(profile.username), JSON.stringify(profile));
  if (!res.ok) throw new Error(res.error ?? 'profile write failed');
  // Read back: a backend that silently drops bytes must not report a save.
  const back = await desktopReadProfile(profile.username);
  if (!back || back.updatedAt !== profile.updatedAt) {
    throw new Error('the profile write could not be read back');
  }
};

const desktopGetAllUsernames = async (): Promise<string[]> => {
  const fileKeys = await listStoreKeys(`prefs/${PROFILE_KEY_PREFIX}`);
  if (!fileKeys) return [];
  const names: string[] = [];
  for (const fk of fileKeys) {
    const res = await readStoreByFileKey(fk);
    if (!res.ok || res.value == null) continue;
    try {
      const parsed = JSON.parse(res.value) as { username?: unknown };
      if (typeof parsed?.username === 'string' && parsed.username) names.push(parsed.username);
    } catch { /* an unreadable row is not a username */ }
  }
  return names.sort((a, b) => a.localeCompare(b));
};

/**
 * Copies profiles from IndexedDB into files, once. The old database is deleted only after the files were read back and
 * match. If something fails, it tries again at the next start.
 */
const migrateProfilesFromIndexedDB = async (): Promise<void> => {
  try {
    const db = await openDB('FuturesAI-DB');
    const rows = (await db.getAll('userProfiles')) as UserProfile[];
    if (!rows || rows.length === 0) {
      await db.close();
      await dropProfilesIndexedDB();
      return;
    }
    for (const row of rows) {
      if (!row || typeof row.username !== 'string' || !row.username) continue;
      const existing = await desktopReadProfile(row.username).catch(() => null);
      if (existing) continue; // already carried; the file store wins
      await desktopWriteProfile(row);
      devLog(`[dbService] carried the profile for "${row.username}" out of IndexedDB`);
    }
    await db.close();
    await dropProfilesIndexedDB();
  } catch (err) {
    // Normal at the very first start. Nothing was changed.
    console.warn('[dbService] no IndexedDB profiles to carry (or the read failed); the database is left as it is:', err);
  }
};

/** Delete the IndexedDB database only once its rows are provably elsewhere. */
const dropProfilesIndexedDB = async (): Promise<void> => {
  if (typeof indexedDB === 'undefined') return;
  await new Promise<void>((resolve) => {
    try {
      const req = indexedDB.deleteDatabase('FuturesAI-DB');
      req.onsuccess = () => { devLog('[dbService] removed the IndexedDB profile database'); resolve(); };
      req.onerror = () => { console.warn('[dbService] could not remove the IndexedDB profile database; it stays'); resolve(); };
      req.onblocked = () => { console.warn('[dbService] the IndexedDB profile database is held open elsewhere; it stays'); resolve(); };
    } catch { resolve(); }
  });
};

// IndexedDB configuration (fallback for web)
const DB_NAME = 'FuturesAI-DB';
const STORE_NAME = 'userProfiles';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase> | null = null;
let dbReadyPromise: Promise<void> | null = null;
/** Deletes the old database `FuturesAI-Thinking-DB`, which nothing uses any more. It does no harm if that fails. */
let deadThinkingDbCleanup: Promise<void> | null = null;
const cleanupDeadThinkingDb = (): Promise<void> => {
  if (!deadThinkingDbCleanup) {
    deadThinkingDbCleanup = new Promise<void>((resolve) => {
      if (typeof indexedDB === 'undefined') { resolve(); return; }
      try {
        const req = indexedDB.deleteDatabase('FuturesAI-Thinking-DB');
        req.onsuccess = () => { devLog('[dbService] Removed the deleted thinking corpus database'); resolve(); };
        req.onerror = () => { console.warn('[dbService] Could not remove the deleted thinking corpus database'); resolve(); };
        req.onblocked = () => resolve(); // another tab holds it; not our problem
      } catch { resolve(); }
    });
  }
  return deadThinkingDbCleanup;
};

/**
 * Await initialization. Kept for API compatibility: every caller awaits it
 * before touching the store.
 */
const ensureDbReady = async (): Promise<void> => {
  if (!dbReadyPromise) {
    // A save can come before the app has prepared the storage.
    await initDatabase();
  } else {
    await dbReadyPromise;
  }
};

/**
 * Initialize IndexedDB (web fallback)
 */
const initIndexedDB = () => {
  if (dbPromise) return dbPromise;
  void cleanupDeadThinkingDb();
  dbPromise = openDB(DB_NAME, DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'username' });
      }
    },
  }).catch(async (err: unknown) => {
    // The database has a newer version than expected; open it as it is.
    if ((err as { name?: string })?.name === 'VersionError') {
      console.warn('[dbService] Database version conflict detected, opening at current version');
      dbPromise = null;
      return initIndexedDBRepair();
    }
    throw err;
  });
  return dbPromise;
};

/** Opens the database with the version it has. */
const initIndexedDBRepair = () => {
  if (dbPromise) return dbPromise;
  dbPromise = openDB(DB_NAME);
  return dbPromise;
};

/**
 * Initialize the profile store - call this on app startup
 */
export const initDatabase = async (): Promise<void> => {
  if (!dbReadyPromise) {
    dbReadyPromise = (async () => {
      void cleanupDeadThinkingDb();
      backend = detectBackend();
      if (backend === 'desktop-files') {
        devLog('[dbService] Desktop: profiles live in the file store, no database');
        await migrateProfilesFromIndexedDB();
        return;
      }
      if (backend === 'native-sqlite') {
        devLog('[dbService] Native platform detected, initializing SQLite...');
        const sqliteReady = await initSqlite();
        if (sqliteReady) {
          // Check if we need to migrate
          const alreadyMigrated = await isSqliteMigrated();
          if (!alreadyMigrated) {
            devLog('[dbService] Running one-time migration...');
            // Migrate localStorage to Preferences
            await migrateLocalStorageToPreferences();
            // Migrate IndexedDB to SQLite
            const migrationResult = await migrateFromIndexedDB(
              idbGetUserProfile,
              idbGetAllUsernames
            );
            // Marked as done only when it worked. Otherwise it is tried again at the next start.
            if (migrationResult.migrated) {
              await setSqliteMigrated();
              devLog('[dbService] Migration complete!');
            } else {
              console.error('[dbService] Migration FAILED — will retry on next launch');
            }
          }
        }
        return;
      }
      devLog('[dbService] Web platform, using IndexedDB');
      await initIndexedDB();
    })()
      .catch((err: unknown) => {
        // A failure at the start may be over a moment later, so the next call tries again.
        dbReadyPromise = null;
        throw err;
      });
  }
  return dbReadyPromise;
};

// Pictures

/**
 * Stores the pictures of messages separately and returns the profile without them. A picture that couldn't be stored
 * stays in the profile.
 */
async function stripMessageImages(data: UserProfile): Promise<UserProfile>;
async function stripMessageImages(
    data: Partial<Omit<UserProfile, 'username'>>
): Promise<Partial<Omit<UserProfile, 'username'>>>;
async function stripMessageImages(
    data: UserProfile | Partial<Omit<UserProfile, 'username'>>
): Promise<UserProfile | Partial<Omit<UserProfile, 'username'>>> {
    if (!Array.isArray(data.conversations) || data.conversations.length === 0) return data;

    let conversationsChanged = false;
    const conversations = await Promise.all(data.conversations.map(async conv => {
        if (!Array.isArray(conv.messages) || conv.messages.length === 0) return conv;
        let messagesChanged = false;
        const messages = await Promise.all(conv.messages.map(async msg => {
            if (!Array.isArray(msg.images) || msg.images.length === 0) return msg;
            const stored = await putMessageImages(conv.id, msg.id, msg.images);
            if (!stored) return msg; // keep inline — never drop images
            messagesChanged = true;
            const stripped = { ...msg };
            delete stripped.images;
            return stripped;
        }));
        if (!messagesChanged) return conv;
        conversationsChanged = true;
        return { ...conv, messages };
    }));

    if (!conversationsChanged) return data;
    return { ...data, conversations };
};

/** Puts the pictures back into a loaded profile. Older profiles still have theirs inside. */
const rehydrateMessageImages = async (profile: UserProfile): Promise<void> => {
    if (!Array.isArray(profile.conversations)) return;
    for (const conv of profile.conversations) {
        if (!Array.isArray(conv.messages) || conv.messages.length === 0) continue;
        const stored = await getConversationImages(conv.id);
        if (Object.keys(stored).length === 0) continue;
        conv.messages = conv.messages.map(msg => {
            if (Array.isArray(msg.images) && msg.images.length > 0) return msg;
            const images = stored[msg.id];
            return images ? { ...msg, images } : msg;
        });
    }
};

// IndexedDB: the web, and the source for the move to files

const idbGetAllUsernames = async (): Promise<string[]> => {
  const db = await initIndexedDB();
  const allKeys = await db.getAllKeys(STORE_NAME);
  return allKeys as string[];
};

const idbGetUserProfile = async (username: string): Promise<UserProfile | undefined> => {
  const db = await initIndexedDB();
  return db.get(STORE_NAME, username);
};

const idbSaveUserProfile = async (username: string, data: Partial<Omit<UserProfile, 'username'>>): Promise<void> => {
  // One after another, or two saves at once would lose each other's fields.
  await runExclusiveWrite(async () => {
    const db = await initIndexedDB();
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const existingProfile = await store.get(username) || {};

    const updatedProfile: UserProfile = {
      username,
      conversations: [],
      tradeLog: [],
      tradeSummaries: [],
      finalTradeSummary: null,
      settings: { activeFrameworks: [] },
      ...existingProfile,
      ...data,
      updatedAt: new Date().toISOString(),
    };

    if (!updatedProfile.createdAt) {
      updatedProfile.createdAt = new Date().toISOString();
    }

    await store.put(updatedProfile);
    await tx.done;
    // After the save, with the list from before it.
    await gcRemovedConversationImages(
      existingProfile && typeof existingProfile === 'object' ? existingProfile as UserProfile : undefined,
      updatedProfile
    );
  });
};

const idbDeleteUserProfile = async (username: string): Promise<void> => {
  await runExclusiveWrite(async () => {
    const db = await initIndexedDB();
    await db.delete(STORE_NAME, username);
  });
};

// For other files

/**
 * Get all usernames
 */
export const getAllUsernames = async (): Promise<string[]> => {
  await ensureDbReady();
  if (backend === 'desktop-files') return desktopGetAllUsernames();
  if (backend === 'native-sqlite') return sqliteGetAllUsernames();
  return idbGetAllUsernames();
};

/** Reads one profile. Null means it doesn't exist. A damaged one throws. */
const readStoredProfile = async (username: string): Promise<UserProfile | null> => {
  // Don't catch this: a damaged profile would look like a new trader and be overwritten.
  if (backend === 'desktop-files') return desktopReadProfile(username);
  if (backend === 'native-sqlite') return sqliteGetUserProfile(username);
  return (await idbGetUserProfile(username)) ?? null;
};

/**
 * Get user profile
 */
export const getUserProfile = async (username: string): Promise<UserProfile | undefined> => {
  await ensureDbReady();
  const profile = await readStoredProfile(username);
  if (profile) {
    // So that the page and the backups have the pictures too.
    await rehydrateMessageImages(profile);
  }
  return profile ?? undefined;
};

/**
 * Save user profile (partial update)
 */
export const saveUserProfile = async (username: string, data: Partial<Omit<UserProfile, 'username'>>): Promise<void> => {
  // Chart images leave the profile blob first (see messageImageStore).
  const dataToSave = await stripMessageImages(data);
  await ensureDbReady();
  if (backend === 'desktop-files') {
    await withDesktopWriteLock(async () => {
      // A profile that can't be read must stop the save.
      const existing = await desktopReadProfile(username);
      const updatedProfile: UserProfile = {
        username,
        conversations: [],
        tradeLog: [],
        tradeSummaries: [],
        finalTradeSummary: null,
        settings: { activeFrameworks: [] },
        ...existing,
        ...dataToSave,
        updatedAt: new Date().toISOString(),
      } as UserProfile;
      if (!updatedProfile.createdAt) {
        updatedProfile.createdAt = new Date().toISOString();
      }
      await desktopWriteProfile(updatedProfile);
      await gcRemovedConversationImages(existing ?? undefined, updatedProfile);
    });
    return;
  }
  if (backend === 'native-sqlite') {
    // Reading and writing belong together, or a save at the same time would lose fields.
    await runExclusiveWrite(async (permit) => {
      const existing = await sqliteGetUserProfile(username);
      const updatedProfile: UserProfile = {
        username,
        conversations: [],
        tradeLog: [],
        tradeSummaries: [],
        finalTradeSummary: null,
        settings: { activeFrameworks: [] },
        ...existing,
        ...dataToSave,
        updatedAt: new Date().toISOString(),
      };
      if (!updatedProfile.createdAt) {
        updatedProfile.createdAt = new Date().toISOString();
      }
      // The save takes the lock itself; with the permit it uses ours and doesn't wait forever.
      await sqliteSaveUserProfile(updatedProfile, permit);
      await gcRemovedConversationImages(existing ?? undefined, updatedProfile);
    });
    return;
  }
  await idbSaveUserProfile(username, dataToSave);
};

/**
 * Overwrite entire user profile
 */
export const overwriteUserProfile = async (profile: UserProfile): Promise<void> => {
  const profileToSave = await stripMessageImages(profile);
  await ensureDbReady();
  if (backend === 'desktop-files') {
    await withDesktopWriteLock(async () => {
      const previous = await desktopReadProfile(profile.username).catch(() => null);
      await desktopWriteProfile(profileToSave);
      await gcRemovedConversationImages(previous ?? undefined, profileToSave);
    });
    return;
  }
  if (backend === 'native-sqlite') {
    await runExclusiveWrite(async (permit) => {
      const previous = await sqliteGetUserProfile(profile.username) ?? undefined;
      await sqliteSaveUserProfile(profileToSave, permit);
      await gcRemovedConversationImages(previous, profileToSave);
    });
    return;
  }
  await runExclusiveWrite(async () => {
    const db = await initIndexedDB();
    const previous = (await db.get(STORE_NAME, profile.username)) as UserProfile | undefined;
    await db.put(STORE_NAME, profileToSave);
    await gcRemovedConversationImages(previous, profileToSave);
  });
};

/**
 * Deletes the pictures of conversations that a save removed. Runs after the save, so that nothing is lost if that
 * fails. An undo writes them again.
 */
const gcRemovedConversationImages = async (
    previous: UserProfile | undefined,
    next: { conversations?: UserProfile['conversations'] }
): Promise<void> => {
    const previousIds = (previous?.conversations ?? [])
        .map(c => c?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (previousIds.length === 0) return;
    const kept = new Set((next.conversations ?? []).map(c => c?.id).filter(Boolean) as string[]);
    const orphaned = previousIds.filter(id => !kept.has(id));
    if (orphaned.length === 0) return;
    try {
        await deleteMessageImagesForConversations(orphaned);
    } catch (err) {
        console.warn('[dbService] Failed to GC deleted conversations\' message images:', err);
    }
};

/**
 * Delete user profile
 */
export const deleteUserProfile = async (username: string): Promise<void> => {
    await ensureDbReady();
    // Before the profile is deleted: only it knows the ids of the pictures.
    let conversationIds: string[] = [];
    try {
        const profile = await readStoredProfile(username);
        conversationIds = (profile?.conversations ?? [])
            .map(c => c?.id)
            .filter((id): id is string => typeof id === 'string' && id.length > 0);
    } catch (err) {
        console.warn('[dbService] Could not enumerate conversations for image GC:', err);
    }
    if (backend === 'desktop-files') {
        await removeStore(profileKey(username));
    } else if (backend === 'native-sqlite') {
        await sqliteDeleteUser(username);
    } else {
        await idbDeleteUserProfile(username);
    }
    await deleteMessageImagesForConversations(conversationIds);
};

/**
 * Check if using native SQLite storage
 */
export const isUsingSqlite = (): boolean => backend === 'native-sqlite';

/**
 * Get storage info for debugging
 */
export const getStorageInfo = async (): Promise<{
  platform: string;
  storageType: 'files' | 'sqlite' | 'indexeddb';
  userCount: number;
}> => {
  const usernames = await getAllUsernames();
  return {
    platform: Capacitor.getPlatform(),
    storageType: backend === 'desktop-files' ? 'files' : backend === 'native-sqlite' ? 'sqlite' : 'indexeddb',
    userCount: usernames.length
  };
};