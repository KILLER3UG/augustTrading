/** The SQLite connection, in its own file so that other services can use it without a circle of imports. */

import { SQLiteDBConnection } from '@capacitor-community/sqlite';
import { isNativePlatform } from './runtimePlatform';

// Set by SqliteService.
let dbConnection: SQLiteDBConnection | null = null;

/**
 * Set the db connection (called by SqliteService.initSqlite)
 */
export const setSqliteDb = (db: SQLiteDBConnection | null): void => {
    dbConnection = db;
};

/**
 * Get the current SQLite db connection.
 * Returns null if not on native platform or not yet initialized.
 */
export const getSqliteDb = async (): Promise<SQLiteDBConnection | null> => {
    if (!isNativePlatform()) return null;
    return dbConnection;
};

// Writes run one after another. One connection can't have two transactions, and one's rollback would undo the other's
// writes.
let writeQueue: Promise<unknown> = Promise.resolve();

/**
 * Proof that the caller already holds the write lock. `runExclusiveWrite` gives it to its body, and a write inside that
 * gets it passes straight through instead of waiting forever. A simple "is locked" flag wouldn't do, because another
 * caller could run while the first one waits.
 */
export interface WritePermit {
    /** Structural marker — always true; present so the type is inhabited. */
    readonly held: true;
}

const issuePermit = (): WritePermit => ({ held: true });

/**
 * Runs a write alone. A failed write doesn't block the next. Pass `permit` on to a write inside; see {@link
 * WritePermit}.
 */
export const runExclusiveWrite = <T>(
    write: (permit: WritePermit) => Promise<T>,
    permit?: WritePermit,
): Promise<T> => {
    // The caller already holds the lock.
    if (permit) return Promise.resolve().then(() => write(permit));
    const result = writeQueue.then(() => write(issuePermit()), () => write(issuePermit()));
    writeQueue = result.then(() => undefined, () => undefined);
    return result;
};
