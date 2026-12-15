/**
 * A desktop (Tauri) machine for the offline suites: the renderer's view of it.
 *
 * `window.electronAPI` is what `src/bridge/tauriBridge.ts` installs on the
 * desktop: `isElectron: true` selects dbService's file backend and `store`
 * selects storeBackend's file branch. The store here is in memory but enforces
 * the real key rule (`crates/august-runtime/src/store.rs` › `key_segments`:
 * plain `[A-Za-z0-9._-]` segments, bounded length), so an escaping bug fails a
 * test instead of silently dropping bytes on the desktop.
 *
 * Install it at the TOP of a test file (or child script), before any
 * production import that reads `window` or `localStorage` at module load.
 */
import { createWindowShim, installStorageShim, type StorageShim } from './testEnvironment';

const SEGMENT = /^[A-Za-z0-9._-]{1,120}$/;
const MAX_KEY_CHARS = 400;

/** The store's key rule: what `store.rs` accepts as a file path. */
export const isValidStoreKey = (key: string): boolean =>
    key.length > 0 && key.length <= MAX_KEY_CHARS
    && key.split('/').every(part => SEGMENT.test(part) && part !== '.' && part !== '..');

type Result = { ok: boolean; error?: string };

export interface DesktopStoreBridge {
    read: (key: string) => Promise<Result & { value?: string | null }>;
    write: (key: string, value: string) => Promise<Result>;
    remove: (key: string) => Promise<Result>;
    list: (prefix: string) => Promise<Result & { keys?: string[] }>;
    location: () => Promise<string | null>;
}

export interface DesktopMachine {
    /** The store's files, by storage address (`prefs/<escaped key>`, `images/…`). */
    files: Map<string, string>;
    /** The renderer's localStorage. */
    local: StorageShim;
    bridge: DesktopStoreBridge;
}

const refuse = (key: string): Result => ({ ok: false, error: `invalid store key: ${key}` });

export const createDesktopStore = (files: Map<string, string> = new Map()): DesktopStoreBridge => ({
    read: async key => (isValidStoreKey(key) ? { ok: true, value: files.get(key) ?? null } : refuse(key)),
    write: async (key, value) => {
        if (!isValidStoreKey(key)) return refuse(key);
        files.set(key, value);
        return { ok: true };
    },
    remove: async key => {
        if (!isValidStoreKey(key)) return refuse(key);
        files.delete(key);
        return { ok: true };
    },
    list: async prefix => ({ ok: true, keys: [...files.keys()].filter(k => k.startsWith(prefix)) }),
    location: async () => 'memory://desktop-store',
});

/** Install an EMPTY desktop machine as this process's `window` + `localStorage`. */
export const installDesktopMachine = (): DesktopMachine => {
    const files = new Map<string, string>();
    const local = installStorageShim();
    const bridge = createDesktopStore(files);
    (globalThis as unknown as Record<string, unknown>).window = {
        ...createWindowShim({ localStorage: local.storage }),
        electronAPI: { isElectron: true, platform: 'win32', store: bridge },
    };
    return { files, local, bridge };
};
