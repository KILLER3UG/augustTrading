import type { BackupContent, BackupMetadata, BackupStore } from './backup';

const STORE = 'backups';

const openDb = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
    const request = indexedDB.open('AugustBackups', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = () => {
        if (request.result.objectStoreNames.contains(STORE)) return;
        const store = request.result.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('username', 'username', { unique: false });
        store.createIndex('timestamp', 'timestamp', { unique: false });
    };
});

const run = async <T>(mode: IDBTransactionMode, ask: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const request = ask(db.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
};

type Row = BackupMetadata & BackupContent;

export const webBackups: BackupStore = {
    list: async username => {
        const rows = await run<Row[]>('readonly', store => store.index('username').getAll(username));
        return rows.map(({ profile: _profile, preferences: _preferences, ...metadata }) => metadata);
    },
    read: async id => (await run<Row | undefined>('readonly', store => store.get(id))) ?? null,
    add: async row => { await run('readwrite', store => store.add(row)); },
    remove: async id => { await run('readwrite', store => store.delete(id)); },
};
