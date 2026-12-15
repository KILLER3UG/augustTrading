/**
 * The IndexedDB slice `BackupService` uses on desktop and web: one database
 * (`AugustBackups`), one object store keyed by `id`, an index lookup by
 * `username`, and request objects that answer through `onsuccess`/`onerror`.
 *
 * That is all Settings → Data needs to run for real (`createBackup`,
 * `exportBackupToFile`, `importBackupFromText`, `restoreBackup`), so the suite
 * can drive the trader's actual restore instead of re-implementing its steps.
 *
 * Deliberately NARROW: any other database refuses to open, which every other
 * IndexedDB user in the app already treats as "not there". A generic fake would
 * change how those modules behave under test without anyone asking for it.
 */

interface FakeRequest<T> {
    result: T | undefined;
    error: Error | null;
    onsuccess: ((event: { target: FakeRequest<T> }) => void) | null;
    onerror: ((event: { target: FakeRequest<T> }) => void) | null;
    onupgradeneeded?: ((event: { target: FakeRequest<T> }) => void) | null;
}

const settle = <T>(work: () => T): FakeRequest<T> => {
    const request: FakeRequest<T> = { result: undefined, error: null, onsuccess: null, onerror: null };
    // The caller assigns the handlers synchronously after the call returns.
    queueMicrotask(() => {
        try {
            request.result = work();
            request.onsuccess?.({ target: request });
        } catch (err) {
            request.error = err instanceof Error ? err : new Error(String(err));
            request.onerror?.({ target: request });
        }
    });
    return request;
};

type Row = Record<string, unknown>;

const BACKUP_DB = 'AugustBackups';

export interface BackupListIndexedDb {
    /** The backup rows by id — the Settings → Data list. */
    rows: Map<string, Row>;
    factory: {
        open: (name: string, version?: number) => FakeRequest<unknown>;
        deleteDatabase: (name: string) => FakeRequest<undefined>;
    };
}

export const createBackupListIndexedDb = (): BackupListIndexedDb => {
    const rows = new Map<string, Row>();
    let created = false;
    let keyPath = 'id';

    const objectStore = () => ({
        add: (value: Row) => settle(() => {
            const key = String(value[keyPath]);
            if (rows.has(key)) throw new Error(`ConstraintError: key ${key} already exists`);
            rows.set(key, structuredClone(value));
            return key;
        }),
        put: (value: Row) => settle(() => {
            const key = String(value[keyPath]);
            rows.set(key, structuredClone(value));
            return key;
        }),
        get: (key: string) => settle(() => (rows.has(key) ? structuredClone(rows.get(key)) : undefined)),
        delete: (key: string) => settle(() => { rows.delete(key); return undefined; }),
        index: (field: string) => ({
            getAll: (query: unknown) => settle(() =>
                [...rows.values()].filter(row => row[field] === query).map(row => structuredClone(row))),
        }),
    });

    const db = {
        objectStoreNames: { contains: (name: string) => created && name === 'backups' },
        createObjectStore: (_name: string, options: { keyPath: string }) => {
            created = true;
            keyPath = options.keyPath;
            return { createIndex: () => undefined };
        },
        transaction: () => ({ objectStore }),
        close: () => undefined,
    };

    return {
        rows,
        factory: {
            open: (name: string) => {
                const request: FakeRequest<unknown> = {
                    result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null,
                };
                queueMicrotask(() => {
                    if (name !== BACKUP_DB) {
                        request.error = new Error(`no IndexedDB "${name}" in this test machine`);
                        request.onerror?.({ target: request });
                        return;
                    }
                    request.result = db;
                    if (!created) request.onupgradeneeded?.({ target: request });
                    request.onsuccess?.({ target: request });
                });
                return request;
            },
            deleteDatabase: () => settle(() => undefined),
        },
    };
};
