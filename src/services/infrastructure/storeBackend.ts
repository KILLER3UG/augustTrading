/**
 * Where the app keeps its data: files on the desktop (crates/august-runtime/src/store.rs), `localStorage` on the web.
 * - If a file can't be written, the value goes to `localStorage` and the failure is recorded.
 * - Errors come back as a value, `{ ok, … }`, and are never thrown.
 * - Data only in `localStorage` is copied into a file at the first read. The old copy stays until the file was read
 * back and matches.
 */

export type StoreBackendKind = 'desktop-files' | 'browser-storage';

interface StoreBridge {
    read: (key: string) => Promise<{ ok: boolean; value?: string | null; error?: string }>;
    write: (key: string, value: string) => Promise<{ ok: boolean; error?: string }>;
    remove: (key: string) => Promise<{ ok: boolean; error?: string }>;
    location?: () => Promise<string | null>;
    /** Enumerate keys by prefix. Present only on the desktop bridge. */
    list?: (prefix: string) => Promise<{ ok: boolean; keys?: string[] }>;
}

export interface StoreFailure {
    key: string;
    error: string;
    at: number;
    /** True when the value went to localStorage instead. */
    fellBack: boolean;
}

const bridge = (): StoreBridge | undefined => {
    if (typeof window === 'undefined') return undefined;
    const api = (window as unknown as { electronAPI?: { store?: StoreBridge } }).electronAPI;
    return api?.store;
};

export const storeBackendKind = (): StoreBackendKind => (bridge() ? 'desktop-files' : 'browser-storage');

/** Keys already copied from localStorage since the start. */
const migrated = new Set<string>();
let lastFailure: StoreFailure | null = null;
/**
 * Keys whose file couldn't be read. Their file isn't written, because that could destroy it; the value goes to
 * localStorage instead. A later successful read clears this.
 */
const failedKeys = new Set<string>();
/**
 * Keys whose last write went to localStorage. That copy is newer than the file, so the next read uses it and repairs
 * the file.
 */
const fellBackKeys = new Set<string>();

export const getStoreFailure = (): StoreFailure | null => lastFailure;

const recordFailure = (failure: StoreFailure): void => { lastFailure = failure; };

/** The file name for a key. Characters that aren't allowed become `-<hex>`. */
export const fileKeyFor = (key: string): string =>
    `prefs/${key.replace(/[^A-Za-z0-9._-]/g, ch => `-${ch.codePointAt(0)!.toString(16)}`)}`;

/** Read one key. `{ok:true, value:null}` means "never written" — a first run. */
export const readStore = async (key: string): Promise<{ ok: true; value: string | null } | { ok: false; error: string }> => {
    const api = bridge();
    if (!api) {
        try {
            return { ok: true, value: localStorage.getItem(key) };
        } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
    }
    const fileKey = fileKeyFor(key);
    const res = await api.read(fileKey);
    if (!res.ok) {
        failedKeys.add(key);
        // The file can't be read; use the copy in the browser and say so.
        try {
            const legacy = localStorage.getItem(key);
            if (legacy !== null) return { ok: true, value: legacy };
        } catch { /* private mode */ }
        return { ok: false, error: res.error ?? 'read failed' };
    }
    failedKeys.delete(key);
    // This copy is newer than the file. Use it, and write it to the file.
    if (fellBackKeys.has(key)) {
        let fallback: string | null = null;
        try { fallback = localStorage.getItem(key); } catch { /* private mode */ }
        if (fallback !== null) {
            if (fallback !== res.value) {
                const healed = await api.write(fileKey, fallback);
                if (!healed.ok) {
                    recordFailure({ key, error: healed.error ?? 'reconcile write failed', at: Date.now(), fellBack: true });
                    return { ok: true, value: fallback };
                }
                migrated.add(key);
            }
            fellBackKeys.delete(key);
            return { ok: true, value: fallback };
        }
        fellBackKeys.delete(key);
    }
    if (res.value != null) return { ok: true, value: res.value };

    // First run for this key: copy the legacy bytes ONCE, verify, then serve.
    if (migrated.has(key)) return { ok: true, value: null };
    let legacy: string | null;
    try { legacy = localStorage.getItem(key); } catch { legacy = null; }
    if (legacy === null) { migrated.add(key); return { ok: true, value: null }; }
    const wrote = await api.write(fileKey, legacy);
    if (!wrote.ok) {
        recordFailure({ key, error: wrote.error ?? 'migration write failed', at: Date.now(), fellBack: true });
        return { ok: true, value: legacy }; // still serve the bytes we have; retry next read
    }
    const back = await api.read(fileKey);
    if (!back.ok || back.value !== legacy) {
        // The file doesn't match. Use the old copy; the next write tries again.
        recordFailure({ key, error: back.ok ? 'migration read-back mismatch' : (back.error ?? 'migration read failed'), at: Date.now(), fellBack: true });
        return { ok: true, value: legacy };
    }
    migrated.add(key);
    return { ok: true, value: back.value };
};

/** Writes one key. If the file fails, the value goes to localStorage. */
export const writeStore = async (key: string, value: string): Promise<{ ok: boolean; error?: string; backend: StoreBackendKind }> => {
    const api = bridge();
    if (!api) {
        try {
            localStorage.setItem(key, value);
            return { ok: true, backend: 'browser-storage' };
        } catch (err) {
            const error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
            recordFailure({ key, error, at: Date.now(), fellBack: false });
            return { ok: false, error, backend: 'browser-storage' };
        }
    }
    if (failedKeys.has(key)) {
        // The file couldn't be read, so it isn't overwritten. The value goes to localStorage, which reads use in the
        // meantime. After a successful read, the next save writes the file again.
        const error = `store key "${key}" is unavailable after a failed read — refusing to overwrite the file`;
        let fellBack = false;
        try {
            localStorage.setItem(key, value);
            fellBack = true;
        } catch { /* nothing left to fall back to */ }
        if (fellBack) fellBackKeys.add(key);
        recordFailure({ key, error, at: Date.now(), fellBack });
        return { ok: false, error, backend: 'desktop-files' };
    }
    const res = await api.write(fileKeyFor(key), value);
    if (res.ok) {
        // The file is newest now; an older copy must not win later.
        fellBackKeys.delete(key);
        try { localStorage.removeItem(key); } catch { /* private mode */ }
        return { ok: true, backend: 'desktop-files' };
    }
    const error = res.error ?? 'desktop store write failed';
    let fellBack = false;
    try {
        localStorage.setItem(key, value);
        fellBack = true;
    } catch { /* nothing left to fall back to */ }
    if (fellBack) fellBackKeys.add(key);
    recordFailure({ key, error, at: Date.now(), fellBack });
    return { ok: false, error, backend: 'desktop-files' };
};

export const removeStore = async (key: string): Promise<void> => {
    // Deleted: nothing may bring it back.
    fellBackKeys.delete(key);
    failedKeys.delete(key);
    const api = bridge();
    if (api) {
        const res = await api.remove(fileKeyFor(key));
        if (!res.ok) recordFailure({ key, error: res.error ?? 'remove failed', at: Date.now(), fellBack: false });
    }
    try { localStorage.removeItem(key); } catch { /* private mode */ }
};

/** Where the bytes live, for Settings → Data. Null on web. */
export const storeLocation = async (): Promise<string | null> => {
    const api = bridge();
    if (!api?.location) return null;
    try { return await api.location(); } catch { return null; }
};

/**
 * All stored keys with this beginning, or null on the web. These are file names, not the original keys, so read them
 * with `readStoreByFileKey`.
 */
export const listStoreKeys = async (prefix: string): Promise<string[] | null> => {
    const api = bridge();
    if (!api?.list) return null;
    try {
        const res = await api.list(prefix);
        return Array.isArray(res?.keys) ? res.keys : null;
    } catch {
        return null;
    }
};

/** Reads a key exactly as `listStoreKeys` returned it. */
export const readStoreByFileKey = async (fileKey: string): Promise<{ ok: boolean; value?: string | null; error?: string }> => {
    const api = bridge();
    if (!api) return { ok: false, error: 'no file store on this platform' };
    return api.read(fileKey);
};
