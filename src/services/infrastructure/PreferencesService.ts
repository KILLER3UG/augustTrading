/**
 * Small stored values such as settings: in files on the desktop, in the system's own store on phones, in `localStorage`
 * on the web.
 */

import { Capacitor } from '@capacitor/core';
import { readStore, writeStore, removeStore, listStoreKeys, fileKeyFor } from './storeBackend';
import { Preferences } from '@capacitor/preferences';
import { devLog } from '../../utils/devLog';

// Storage keys
export const PREF_KEYS = {
    // Provider metadata is portable; API keys are deliberately redacted by
    // ExportService before backups leave the device.
    PROVIDER_CONFIGS: 'provider_configs_v1',
    // Core AI Handling
    MEMORY_PROVIDER: 'memory_provider', // ProviderConfig id of the provider used for memory synthesis

    // Settings
    CASUAL_CHAT_MODEL: 'casual_chat_model',
    HYBRID_PANEL_POSITION: 'hybrid_panel_position',
    MODEL_PERFORMANCE_DATA: 'model_performance_data',
    ROLLING_WINDOW_DATA: 'rolling_window_data',
    CONFIDENCE_CALIBRATION: 'confidence_calibration',
    ATTRIBUTED_INSIGHTS: 'attributed_insights_kb',

    // Alerts
    OUTCOME_AUTOPILOT_STATE: 'outcome_autopilot_state',
    QUIET_HOURS: 'quiet_hours_v1',

    // Data integrity
    LAST_TRADE_COUNT: 'last_trade_count',
    LAST_SESSION: 'last_session',
    DATA_VERSION: 'data_version',
    DATA_INTEGRITY_LOG: 'data_integrity_log',
    /** Signature of the last data-loss warning this profile was shown. */
    DATA_LOSS_ALERT: 'data_loss_alert',

    // Error tracking
    LAST_CRASH_ERROR: 'lastCrashError',
    LAST_PROMISE_ERROR: 'lastPromiseError',
    LAST_GLOBAL_ERROR: 'lastGlobalError',

    // Migration flag
    SQLITE_MIGRATED: 'sqlite_migrated',
};

/**
 * Check if running on native platform
 */
const isNative = (): boolean => Capacitor.isNativePlatform();

/** The desktop app isn't Capacitor, so `isNative()` is false there. It stores in files, through storeBackend. */

/**
 * Set a value in preferences
 */
export const setPreference = async (key: string, value: string): Promise<void> => {
    if (isNative()) {
        await Preferences.set({ key, value });
        return;
    }
    const res = await writeStore(key, value);
    // It must throw, because the callers report a failed save that way.
    if (!res.ok) throw new Error(res.error ?? 'preference write failed');
};

/**
 * Get a value from preferences
 */
export const getPreference = async (key: string): Promise<string | null> => {
    if (isNative()) {
        const result = await Preferences.get({ key });
        return result.value;
    }
    const res = await readStore(key);
    // Null, and the backend refuses to write this key until it can be read again.
    if (!res.ok) {
        console.warn(`[Preferences] read failed for "${key}": ${res.error}`);
        return null;
    }
    return res.value;
};

/**
 * Remove a value from preferences
 */
export const removePreference = async (key: string): Promise<void> => {
    if (isNative()) {
        await Preferences.remove({ key });
        return;
    }
    await removeStore(key);
};

/**
 * Store a JSON object
 */
export const setPreferenceObject = async <T>(key: string, value: T): Promise<void> => {
    await setPreference(key, JSON.stringify(value));
};

/**
 * Get a JSON object
 */
export const getPreferenceObject = async <T>(key: string): Promise<T | null> => {
    const value = await getPreference(key);
    if (!value) return null;
    try {
        return JSON.parse(value) as T;
    } catch {
        return null;
    }
};

/**
 * Reads a list. Anything that isn't a list gives `[]`. With `guard`, entries of the wrong shape are left out; use it
 * when the shape matters.
 */
export const getPreferenceArray = async <T>(
    key: string,
    guard?: (item: unknown) => item is T,
): Promise<T[]> => {
    const raw = await getPreferenceObject<unknown>(key);
    if (!Array.isArray(raw)) return [];
    return guard ? raw.filter(guard) : (raw as T[]);
};

/**
 * Check if a key exists
 */
export const hasPreference = async (key: string): Promise<boolean> => {
    const value = await getPreference(key);
    return value !== null;
};

/** The file store's root directory for preference keys. */
const PREFERENCES_STORE_ROOT = 'prefs/';

/** The name of a key as `getAllKeys` returns it on the desktop. Changing it twice makes no difference. */
export const listedKeyFor = (key: string): string =>
    fileKeyFor(key).slice(PREFERENCES_STORE_ROOT.length);

/**
 * All keys. On the desktop these are file names, where some characters are changed (`fileKeyFor`), but reading and
 * deleting work with them. To search by the start of a key, use {@link getAllKeysMatching}.
 */
export const getAllKeys = async (): Promise<string[]> => {
    if (isNative()) {
        const result = await Preferences.keys();
        return result.keys;
    }
    const keys = new Set<string>();
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key) keys.add(key);
        }
    } catch { /* private mode: no listing */ }
    for (const address of (await listStoreKeys(PREFERENCES_STORE_ROOT)) ?? []) {
        const key = address.slice(PREFERENCES_STORE_ROOT.length);
        if (key && !key.includes('/')) keys.add(key);
    }
    return [...keys];
};

/** All keys that start like this, in both spellings: as it is, and as it is in a file name. */
export const getAllKeysMatching = async (prefix: string): Promise<string[]> => {
    const escaped = listedKeyFor(prefix);
    return (await getAllKeys()).filter(k => k.startsWith(prefix) || k.startsWith(escaped));
};

/**
 * Clear all preferences
 */
export const clearAllPreferences = async (): Promise<void> => {
    if (isNative()) {
        await Preferences.clear();
    } else {
        localStorage.clear();
    }
};

// Short forms

/**
 * Check if SQLite migration has been completed
 */
export const isSqliteMigrated = async (): Promise<boolean> => {
    const value = await getPreference(PREF_KEYS.SQLITE_MIGRATED);
    return value === 'true';
};

/**
 * Mark SQLite migration as complete
 */
export const setSqliteMigrated = async (): Promise<void> => {
    await setPreference(PREF_KEYS.SQLITE_MIGRATED, 'true');
};

// Moving from localStorage

/**
 * Migrate specific localStorage keys to Preferences
 */
export const migrateLocalStorageToPreferences = async (): Promise<number> => {
    if (!isNative()) return 0;

    let migratedCount = 0;
    const keysToMigrate = Object.values(PREF_KEYS);

    for (const key of keysToMigrate) {
        // Check if already exists in Preferences
        const existing = await getPreference(key);
        if (existing) continue;

        // Try to get from localStorage (in case still accessible)
        try {
            const localValue = localStorage.getItem(key);
            if (localValue) {
                await setPreference(key, localValue);
                migratedCount++;
                devLog(`[PreferencesService] Migrated key: ${key}`);
            }
        } catch {
            // localStorage may not be accessible
        }
    }

    // Keys with a trader's name aren't in PREF_KEYS, so everything else in localStorage is moved as well. Android can
    // clear that storage.
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key || keysToMigrate.includes(key)) continue;
            const existing = await getPreference(key);
            if (existing) continue;
            const localValue = localStorage.getItem(key);
            if (localValue) {
                await setPreference(key, localValue);
                migratedCount++;
                devLog(`[PreferencesService] Migrated key: ${key}`);
            }
        }
    } catch (e) {
        console.warn('[PreferencesService] Per-user key sweep failed:', e);
    }

    devLog(`[PreferencesService] Migrated ${migratedCount} keys to Preferences`);
    return migratedCount;
};
