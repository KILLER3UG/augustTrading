/**
 * The SQLite database on phones, through @capacitor-community/sqlite. The system can clear a browser's storage there, but
 * not this.
 */

import { CapacitorSQLite, SQLiteConnection, type SQLiteDBConnection } from '@capacitor-community/sqlite';
import { devLog } from '../../../../utils/devLog';
import { createTables } from './tables';

const DB_NAME = 'futuresai_db';

/**
 * The version the plugin notes, not that of our tables. Don't raise it: the plugin would start its own upgrade, which
 * doesn't know our tables. Those change in `tables.ts`.
 */
const PLUGIN_VERSION = 5;

let connection: SQLiteDBConnection | null = null;

/** Null before `openSqlite`, and always outside the phone apps. */
export const getSqliteDb = (): SQLiteDBConnection | null => connection;

/** False means that something failed. */
export const openSqlite = async (): Promise<boolean> => {
    try {
        const sqlite = new SQLiteConnection(CapacitorSQLite);
        const isConsistent = (await sqlite.checkConnectionsConsistency()).result;
        const isOpen = (await sqlite.isConnection(DB_NAME, false)).result;
        const db = isConsistent && isOpen
            ? await sqlite.retrieveConnection(DB_NAME, false)
            : await sqlite.createConnection(DB_NAME, false, 'no-encryption', PLUGIN_VERSION, false);
        // Noted before it is open, so that a failure below shows as an error and not as "no profiles".
        connection = db;
        await db.open();
        await createTables(db);
        devLog('[sqlite] database is open');
        return true;
    } catch (error) {
        console.error('[sqlite] could not open the database:', error);
        return false;
    }
};

/** All of the work is stored, or nothing. Call it only inside `runExclusiveWrite`. */
export const inTransaction = async (db: SQLiteDBConnection, work: () => Promise<void>): Promise<void> => {
    await db.execute('BEGIN TRANSACTION');
    try {
        await work();
        await db.execute('COMMIT');
    } catch (error) {
        // An error here would hide the real one.
        await db.execute('ROLLBACK').catch(rollbackError => {
            console.error('[sqlite] ROLLBACK failed:', rollbackError);
        });
        throw error;
    }
};
