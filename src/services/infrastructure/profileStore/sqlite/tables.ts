/** The SQLite tables, and the steps that bring an older database up to date. */

import type { SQLiteDBConnection } from '@capacitor-community/sqlite';

/** A new column also needs a step in `STEPS`, because these run only where the table is missing. */
const TABLES = [
    `CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        createdAt TEXT,
        updatedAt TEXT,
        globalMemory TEXT,
        settings TEXT,
        finalTradeSummary TEXT,
        learningRules TEXT,
        lastActiveConversationId TEXT
    );`,
    `CREATE TABLE IF NOT EXISTS trades (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        timestamp TEXT,
        outcome TEXT,
        coinName TEXT,
        direction TEXT,
        entry REAL,
        stopLoss REAL,
        takeProfit TEXT,
        pnlAmount REAL,
        investmentAmount REAL,
        leverage REAL,
        analysis TEXT,
        postMortem TEXT,
        confidenceVsActual TEXT,
        slOptimizationData TEXT,
        tradeType TEXT,
        meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_trades_username ON trades(username);
    CREATE INDEX IF NOT EXISTS idx_trades_timestamp ON trades(timestamp);
    CREATE INDEX IF NOT EXISTS idx_trades_outcome ON trades(outcome);`,
    `CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        title TEXT,
        createdAt TEXT,
        messages TEXT,
        settings TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_conversations_username ON conversations(username);`,
    `CREATE TABLE IF NOT EXISTS trade_summaries (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        summaryText TEXT,
        timestamp TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_summaries_username ON trade_summaries(username);`,
    // The followed positions. `kind` names the content, one JSON each. They have their own table so that their history isn't
    // written again with every profile save.
    `CREATE TABLE IF NOT EXISTS tracking_store (
        username TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        updatedAt TEXT,
        PRIMARY KEY (username, kind)
    );`,
    `CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
    );`,
];

/** Each runs once in every database. Add new ones at the end, and never change a number that was released. */
const STEPS: readonly { version: number; statements: readonly string[] }[] = [
    { version: 2, statements: [] },
    {
        version: 3,
        statements: [
            'ALTER TABLE conversations ADD COLUMN settings TEXT;',
            'ALTER TABLE trades ADD COLUMN meta TEXT;',
        ],
    },
    { version: 4, statements: ['ALTER TABLE users ADD COLUMN lastActiveConversationId TEXT;'] },
    { version: 8, statements: ['DROP TABLE IF EXISTS thinking_records;'] },
    { version: 9, statements: ['DROP TABLE IF EXISTS saved_analyses;'] },
];

/** SQLite has no "add the column if it is missing", so this error only means that it is there. */
const isDuplicateColumn = (error: unknown): boolean => error instanceof Error && /duplicate column/i.test(error.message);

const runStep = async (db: SQLiteDBConnection, statements: readonly string[]): Promise<boolean> => {
    let worked = true;
    for (const sql of statements) {
        try {
            await db.execute(sql);
        } catch (error) {
            if (isDuplicateColumn(error)) continue;
            worked = false;
            console.warn(`[sqlite] "${sql}" failed:`, error);
        }
    }
    return worked;
};

export const createTables = async (db: SQLiteDBConnection): Promise<void> => {
    for (const sql of TABLES) await db.execute(sql);

    const newest = await db.query('SELECT COALESCE(MAX(version), 0) as v FROM schema_migrations');
    const doneUpTo: number = newest.values?.[0]?.v || 0;
    for (const { version, statements } of STEPS) {
        // A step that failed, for example on a full disk, isn't noted.
        if (version <= doneUpTo || !await runStep(db, statements)) continue;
        await db.run(
            'INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
            [version, new Date().toISOString()],
        );
    }
};
