/**
 * `migrateLocalStorageToPreferences`, run for real on a native (Capacitor) platform.
 *
 * The one-time move `dbService.initDatabase` runs before the SQLite migration:
 * every WebView localStorage key is copied into Capacitor Preferences
 * (SharedPreferences on Android), so a WebView data clear no longer takes the
 * trader's settings and per-user stores with it.
 *
 * Nothing is mocked in the service under test. `CapacitorCustomPlatform` is
 * Capacitor's own hook for a non-web platform: it makes
 * `Capacitor.isNativePlatform()` true, and the Preferences plugin falls back to
 * its shipped JS implementation. That implementation writes
 * `window.localStorage`, so `window.localStorage` here is a store of its own
 * (SharedPreferences), apart from the WebView's `localStorage` the migration
 * reads. That separation is exactly what the native device has.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createStorageShim, installStorageShim } from './helpers/testEnvironment';

const g = globalThis as unknown as Record<string, unknown>;
g.CapacitorCustomPlatform = { name: 'android-test', plugins: {} };
/** The WebView's localStorage: what the app wrote before Preferences existed. */
const webView = installStorageShim();
/** SharedPreferences, as the Preferences plugin stores it (`CapacitorStorage.<key>`). */
const sharedPreferences = createStorageShim();
g.window = { localStorage: sharedPreferences.storage, addEventListener: () => {}, removeEventListener: () => {} };

const prefs = () => import('../src/services/infrastructure/PreferencesService');
const PLUGIN_PREFIX = 'CapacitorStorage.';

describe('migrateLocalStorageToPreferences on a native platform', () => {
    it('copies every PREF_KEYS key and every per-user key into Preferences, and never overwrites one', async () => {
        const { migrateLocalStorageToPreferences, getPreference, PREF_KEYS } = await prefs();
        const { Capacitor } = await import('@capacitor/core');
        assert.equal(Capacitor.isNativePlatform(), true, 'the native branch is not selected');

        const legacy: Record<string, string> = {
            [PREF_KEYS.QUIET_HOURS]: JSON.stringify({ from: '22:00', to: '06:00' }),
            [PREF_KEYS.LAST_SESSION]: 'sess-41',
            // Per-user stores are not in PREF_KEYS; the sweep must still carry them.
            learning_rules_v2_ace: JSON.stringify({ rules: [{ id: 'r1', when: 'range edge', action: 'fade' }] }),
            'signal_ledger_v1:ace': JSON.stringify([{ v: 1, id: 'sig-1', at: 1, type: 'refuse', refusal: {} }]),
        };
        for (const [key, value] of Object.entries(legacy)) webView.storage.setItem(key, value);
        // Preferences already holds a newer DATA_VERSION than the WebView copy.
        webView.storage.setItem(PREF_KEYS.DATA_VERSION, '3');
        sharedPreferences.storage.setItem(`${PLUGIN_PREFIX}${PREF_KEYS.DATA_VERSION}`, '7');

        const migrated = await migrateLocalStorageToPreferences();

        assert.equal(migrated, Object.keys(legacy).length);
        for (const [key, value] of Object.entries(legacy)) {
            assert.equal(await getPreference(key), value, `${key} did not reach Preferences`);
            assert.equal(sharedPreferences.backing.get(`${PLUGIN_PREFIX}${key}`), value, `${key} is not in SharedPreferences`);
            // A copy, not a move: the WebView keeps its bytes until a reader is moved.
            assert.equal(webView.storage.getItem(key), value);
        }
        assert.equal(await getPreference(PREF_KEYS.DATA_VERSION), '7', 'an existing Preferences value was overwritten');
    });

    it('moves nothing on a second run', async () => {
        const { migrateLocalStorageToPreferences } = await prefs();
        const before = new Map(sharedPreferences.backing);

        assert.equal(await migrateLocalStorageToPreferences(), 0);
        assert.deepEqual(new Map(sharedPreferences.backing), before);
    });

    it('carries a key the WebView gained after the first run, and only that key', async () => {
        const { migrateLocalStorageToPreferences, getPreference } = await prefs();
        webView.storage.setItem('memory_files_v1_ace', '{"files":{}}');

        assert.equal(await migrateLocalStorageToPreferences(), 1);
        assert.equal(await getPreference('memory_files_v1_ace'), '{"files":{}}');
    });
});
