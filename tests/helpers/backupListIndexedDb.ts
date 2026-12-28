/**
 * The small part of IndexedDB that `BackupService` uses, so that tests can run the real backup and restore. It opens
 * only `AugustBackups`. Everything else is refused, which the app treats as "not there".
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
