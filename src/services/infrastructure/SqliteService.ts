/**
 * Stores profiles in SQLite on Android and iOS, through @capacitor-community/sqlite. The system can clear the browser's
 * storage there, but not this. The web uses IndexedDB.
 */

import { isNativePlatform } from './runtimePlatform';
import { CapacitorSQLite, SQLiteConnection, SQLiteDBConnection } from '@capacitor-community/sqlite';
import { LoggedTrade, UserProfile, Conversation, TradeSummary, Message } from '../../types';
import { setSqliteDb, runExclusiveWrite, WritePermit } from './SqliteServiceHelpers';
import { LEGACY_LEVERAGE } from '../../utils/conversationUtils';
import { parsePrice } from '../../utils/analysisUtils';
import { withTradeSource } from '../../utils/tradeSource';
import { devLog } from '../../utils/devLog';

/**
 * Reads a stored JSON cell. A damaged one is skipped with a warning, so that the rest of the profile still loads. The
 * content isn't checked against `T`.
 */
const safeParseJson = <T>(json: string | null | undefined, fallback: T): T => {
    if (!json) return fallback;
    try {
        return JSON.parse(json);
    } catch (e) {
        console.warn('[SqliteService] Corrupt JSON row skipped:', e instanceof Error ? e.message : e);
        return fallback;
    }
};

// Database configuration
const DB_NAME = 'futuresai_db';
/**
 * The version the plugin notes on the connection, not our schema's. Don't raise it: the plugin would start its own
 * upgrade, which doesn't know our tables. Schema changes go through `schema_migrations` and `runMigrations` below.
 */
const PLUGIN_CONNECTION_VERSION = 5;

// SQLite connection singleton
let sqliteConnection: SQLiteConnection | null = null;
let db: SQLiteDBConnection | null = null;
let isInitialized = false;

// What was last saved of each part of a profile, so that unchanged parts are skipped. Set only after COMMIT; after a
// rollback a wrong entry would make the next save skip data that was never stored.
interface SectionFingerprints {
    trades?: string;
    conversations?: string;
    tradeSummaries?: string;
}

const lastSavedSections = new Map<string, SectionFingerprints>();

/**
 * Initialize SQLite database
 * Creates tables if they don't exist
 */
export const initSqlite = async (): Promise<boolean> => {
    if (isInitialized) return true;

    if (!isNativePlatform()) {
        devLog('[SqliteService] Running on web - SQLite not available, using IndexedDB fallback');
        return false;
    }

    try {
        devLog('[SqliteService] Initializing SQLite database...');

        // Create SQLite connection
        sqliteConnection = new SQLiteConnection(CapacitorSQLite);

        // Check connection consistency
        const retCC = (await sqliteConnection.checkConnectionsConsistency()).result;
        const isConn = (await sqliteConnection.isConnection(DB_NAME, false)).result;

        if (retCC && isConn) {
            db = await sqliteConnection.retrieveConnection(DB_NAME, false);
        } else {
            db = await sqliteConnection.createConnection(
                DB_NAME,
                false,
                'no-encryption',
                PLUGIN_CONNECTION_VERSION,
                false
            );
        }

        await db.open();

        // Expose the connection to other infrastructure services
        setSqliteDb(db);

        // Create tables
        await createTables();

        isInitialized = true;
        devLog('[SqliteService] SQLite initialized successfully');
        return true;
    } catch (error) {
        console.error('[SqliteService] Failed to initialize SQLite:', error);
        return false;
    }
};

/**
 * Create database tables
 */
const createTables = async (): Promise<void> => {
    if (!db) throw new Error('Database not initialized');

    // Users table
    await db.execute(`
        CREATE TABLE IF NOT EXISTS users (
            username TEXT PRIMARY KEY,
            createdAt TEXT,
            updatedAt TEXT,
            globalMemory TEXT,
            settings TEXT,
            finalTradeSummary TEXT,
            learningRules TEXT,
            lastActiveConversationId TEXT
        );
    `);

    // Trades table - indexed for fast queries
    await db.execute(`
        CREATE TABLE IF NOT EXISTS trades (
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
        CREATE INDEX IF NOT EXISTS idx_trades_outcome ON trades(outcome);
    `);

    // Conversations table
    await db.execute(`
        CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            title TEXT,
            createdAt TEXT,
            messages TEXT,
            settings TEXT
        );
        
        CREATE INDEX IF NOT EXISTS idx_conversations_username ON conversations(username);
    `);

    // Trade summaries table
    await db.execute(`
        CREATE TABLE IF NOT EXISTS trade_summaries (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            summaryText TEXT,
            timestamp TEXT
        );
        
        CREATE INDEX IF NOT EXISTS idx_summaries_username ON trade_summaries(username);
    `);

    // (The thinking_records table is gone with the reasoning corpus it held.
    // The v8 migration below drops it from installs that still carry one.)

    // The followed positions have their own table, because their history shouldn't be written again with every profile
    // save. `kind` names the content, one JSON each.
    await db.execute(`
        CREATE TABLE IF NOT EXISTS tracking_store (
            username TEXT NOT NULL,
            kind TEXT NOT NULL,
            payload TEXT NOT NULL,
            updatedAt TEXT,
            PRIMARY KEY (username, kind)
        );
    `);

    // Which migrations have run. Must exist before the blocks below.
    await db.execute(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL
        );
    `);

    const migrationResult = await db.query('SELECT COALESCE(MAX(version), 0) as v FROM schema_migrations');
    const appliedVersion = migrationResult.values?.[0]?.v || 0;

    // Notes a migration as done, also when the column was already there.
    const recordMigration = async (version: number): Promise<void> => {
        await db!.run(
            'INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
            [version, new Date().toISOString()]
        );
    };

    // SQLite has no "ADD COLUMN IF NOT EXISTS", so this error only means the column is there.
    const isDuplicateColumnError = (e: unknown): boolean =>
        e instanceof Error && /duplicate column/i.test(e.message);

    // Runs one version's statements and notes it only when all worked. After a real failure (a full disk, for example)
    // it is tried again at the next start.
    const runMigrations = async (version: number, statements: { label: string; sql: string }[]): Promise<void> => {
        let allApplied = true;
        for (const { label, sql } of statements) {
            try {
                await db!.execute(sql);
            } catch (e) {
                if (isDuplicateColumnError(e)) continue; // already present — effectively applied
                allApplied = false;
                console.warn(`[SqliteService] Migration "${label}" failed:`, e);
            }
        }
        if (allApplied) await recordMigration(version);
    };

    // VERSION 2 MIGRATION: Add userPrompt if missing
    if (appliedVersion < 2) {
        await runMigrations(2, []);
    }

    // VERSION 3 MIGRATION: Add settings to conversations and meta to trades
    if (appliedVersion < 3) {
        await runMigrations(3, [
            { label: 'v3 conversations.settings', sql: 'ALTER TABLE conversations ADD COLUMN settings TEXT;' },
            { label: 'v3 trades.meta', sql: 'ALTER TABLE trades ADD COLUMN meta TEXT;' },
        ]);
    }

    // VERSION 4 MIGRATION: Add lastActiveConversationId to users
    if (appliedVersion < 4) {
        await runMigrations(4, [
            { label: 'v4 users.lastActiveConversationId', sql: 'ALTER TABLE users ADD COLUMN lastActiveConversationId TEXT;' },
        ]);
    }

    // Version 8: removes the unused table `thinking_records`.
    if (appliedVersion < 8) {
        await runMigrations(8, [
            { label: 'v8 drop thinking_records', sql: 'DROP TABLE IF EXISTS thinking_records;' },
        ]);
    }

    // Version 9: removes the unused table `saved_analyses`.
    if (appliedVersion < 9) {
        await runMigrations(9, [
            { label: 'v9 drop saved_analyses', sql: 'DROP TABLE IF EXISTS saved_analyses;' },
        ]);
    }

    devLog('[SqliteService] Tables created successfully');
};

// Profiles

/**
 * Get all usernames
 */
export const sqliteGetAllUsernames = async (): Promise<string[]> => {
    if (!db) return [];

    const result = await db.query('SELECT username FROM users');
    return result.values?.map(row => row.username) || [];
};

/**
 * Get user profile
 */
export const sqliteGetUserProfile = async (username: string): Promise<UserProfile | null> => {
    if (!db) return null;

    // Get user data
    const userResult = await db.query(
        'SELECT * FROM users WHERE username = ?',
        [username]
    );

    if (!userResult.values || userResult.values.length === 0) {
        return null;
    }

    const userData = userResult.values[0];

    // Get trades
    const tradesResult = await db.query(
        'SELECT * FROM trades WHERE username = ? ORDER BY timestamp DESC',
        [username]
    );
    const trades: LoggedTrade[] = (tradesResult.values || []).map(row => {
        const meta = safeParseJson<Partial<LoggedTrade>>(row.meta, {});
        // Ensure tradeType is restored cleanly if missing
        const tradeType = row.tradeType || meta.tradeType || undefined;

        return withTradeSource({
            id: row.id,
            timestamp: row.timestamp,
            outcome: row.outcome,
            analysis: safeParseJson<LoggedTrade['analysis'] | undefined>(row.analysis, undefined) as LoggedTrade['analysis'], // corrupt cell → undefined
            postMortem: row.postMortem,
            pnlAmount: row.pnlAmount,
            investmentAmount: row.investmentAmount,
            leverage: row.leverage,
            slOptimizationData: safeParseJson<LoggedTrade['slOptimizationData']>(row.slOptimizationData, undefined),
            tradeType,
            ...meta // Spread metadata to restore extended fields
        });
    });

    // Get conversations
    const convResult = await db.query(
        'SELECT * FROM conversations WHERE username = ? ORDER BY createdAt DESC',
        [username]
    );
    const conversations: Conversation[] = (convResult.values || []).map(row => {
        const settings = safeParseJson<Partial<Conversation> & { moderatorProvider?: string }>(row.settings, {});

        return {
            id: row.id,
            title: row.title,
            timestamp: new Date(row.createdAt).getTime(),
            messages: safeParseJson<Conversation['messages']>(row.messages, []),
            // Defaults for current Conversation fields; saved settings override.
            ocrModel: '',
            moderatorProviderId: settings.moderatorProvider || '', // legacy column name compat
            moderatorModel: '',
            leverage: LEGACY_LEVERAGE,
            ...settings // Override defaults with saved settings
        } as Conversation;

    });

    // Get trade summaries
    const summariesResult = await db.query(
        'SELECT * FROM trade_summaries WHERE username = ?',
        [username]
    );
    const tradeSummaries: TradeSummary[] = (summariesResult.values || []).map(row => ({
        id: row.id,
        summaryText: row.summaryText,
        timestamp: row.timestamp
    }));

    return {
        username: userData.username,
        createdAt: userData.createdAt,
        updatedAt: userData.updatedAt,
        globalMemory: safeParseJson<UserProfile['globalMemory']>(userData.globalMemory, undefined),
        settings: safeParseJson<UserProfile['settings']>(userData.settings, { activeFrameworks: [] }),
        finalTradeSummary: userData.finalTradeSummary,
        learningRules: safeParseJson<UserProfile['learningRules']>(userData.learningRules, undefined),
        lastActiveConversationId: userData.lastActiveConversationId, // Restore state
        tradeLog: trades,
        conversations,
        tradeSummaries
    };
};

/**
 * Save user profile (upsert)
 */
const serializeConversationMessages = (messages: Message[]): string => JSON.stringify(messages);

/**
 * Deletes the rows that are no longer in the profile, because INSERT OR REPLACE never removes any. The ids to delete go
 * in groups, since SQLite allows only 999 values. Don't turn this into NOT IN with groups: each group would delete the
 * rows of the others.
 */
const deleteAbsentRows = async (
    table: string,
    username: string,
    presentIds: string[]
): Promise<void> => {
    if (!db) return;
    if (presentIds.length === 0) {
        await db.run(`DELETE FROM ${table} WHERE username = ?`, [username]);
        return;
    }
    const existing = await db.query(
        `SELECT id FROM ${table} WHERE username = ?`,
        [username]
    );
    const present = new Set(presentIds);
    const staleIds = (existing.values || [])
        .map(row => row.id as string)
        .filter(id => !present.has(id));
    if (staleIds.length === 0) return;
    const CHUNK_SIZE = 400;
    for (let i = 0; i < staleIds.length; i += CHUNK_SIZE) {
        const chunk = staleIds.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        await db.run(
            `DELETE FROM ${table} WHERE username = ? AND id IN (${placeholders})`,
            [username, ...chunk]
        );
    }
};

/**
 * Saves a profile. It waits for the write lock itself, because two transactions can't be open at once. A caller that
 * holds the lock passes its `permit`.
 */
export const sqliteSaveUserProfile = (
    profile: UserProfile,
    permit?: WritePermit,
): Promise<void> => runExclusiveWrite(
    () => saveUserProfileUnlocked(profile),
    permit,
);

/** The save itself. Only call it with the write lock held. */
const saveUserProfileUnlocked = async (profile: UserProfile): Promise<void> => {
    if (!db) throw new Error('Database not initialized');

    const now = new Date().toISOString();

    // One transaction, because every INSERT is a separate call to the native side.
    await db.execute('BEGIN TRANSACTION');
    let transactionOpen = true;
    try {
        // Upsert user
        await db.run(`
            INSERT OR REPLACE INTO users (
                username, createdAt, updatedAt, globalMemory, settings,
                finalTradeSummary, learningRules, lastActiveConversationId
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            profile.username,
            profile.createdAt || now,
            now,
            profile.globalMemory ? JSON.stringify(profile.globalMemory) : null,
            JSON.stringify(profile.settings),
            profile.finalTradeSummary,
            profile.learningRules ? JSON.stringify(profile.learningRules) : null,
            profile.lastActiveConversationId
        ]);

        // Parts that haven't changed are skipped. During a run the whole profile is saved every 15 seconds, although
        // often only one message changed.
        const key = profile.username;
        const prev = lastSavedSections.get(key) ?? {};
        // Moved to `lastSavedSections` only after COMMIT.
        const staged: SectionFingerprints = { ...prev };

        const tradesJson = JSON.stringify(profile.tradeLog || []);
        if (prev.trades !== tradesJson) {
            // Sync trades
            for (const trade of profile.tradeLog || []) {
                await sqliteSaveTrade(profile.username, trade);
            }
            // Rows deleted from the profile must be deleted here too, or they come back at the next load.
            await deleteAbsentRows(
                'trades',
                profile.username,
                (profile.tradeLog || []).map(t => t.id)
            );
            staged.trades = tradesJson;
        }

        const conversationsJson = JSON.stringify(profile.conversations || []);
        if (prev.conversations !== conversationsJson) {
            // Sync conversations
            for (const conv of profile.conversations || []) {
                // Extract settings (everything that is not a core column)
                const { id, title, timestamp, messages, ...settings } = conv;

                // A missing or damaged time becomes now. Otherwise it would stop the whole save.
                let createdAt: string;
                try {
                    const t = new Date(timestamp);
                    createdAt = isNaN(t.getTime()) ? new Date().toISOString() : t.toISOString();
                } catch {
                    createdAt = new Date().toISOString();
                }

                await db.run(`
                    INSERT OR REPLACE INTO conversations (id, username, title, createdAt, messages, settings)
                    VALUES (?, ?, ?, ?, ?, ?)
                `, [
                    conv.id,
                    profile.username,
                    conv.title,
                    createdAt,
                     serializeConversationMessages(conv.messages),
                    JSON.stringify(settings) // Save extended flags and models
                ]);
            }
            await deleteAbsentRows(
                'conversations',
                profile.username,
                (profile.conversations || []).map(c => c.id)
            );
            staged.conversations = conversationsJson;
        }

        const summariesJson = JSON.stringify(profile.tradeSummaries || []);
        if (prev.tradeSummaries !== summariesJson) {
            // Sync trade summaries
            for (const summary of profile.tradeSummaries || []) {
                await db.run(`
                    INSERT OR REPLACE INTO trade_summaries (id, username, summaryText, timestamp)
                    VALUES (?, ?, ?, ?)
                `, [summary.id, profile.username, summary.summaryText, summary.timestamp]);
            }
            await deleteAbsentRows(
                'trade_summaries',
                profile.username,
                (profile.tradeSummaries || []).map(s => s.id)
            );
            staged.tradeSummaries = summariesJson;
        }

        await db.execute('COMMIT');
        transactionOpen = false;
        // Stored for good, so the marks may count now.
        lastSavedSections.set(key, staged);
    } catch (error) {
        // Only while a transaction is open. A failing ROLLBACK would hide the real error.
        if (transactionOpen) {
            try {
                await db.execute('ROLLBACK');
            } catch (rollbackError) {
                console.error('[SqliteService] ROLLBACK failed:', rollbackError);
            }
        }
        // The marks stay as they were, so the next save writes these rows again.
        console.error('[SqliteService] Save failed, transaction rolled back:', error);
        throw error;
    }
};

// Trades

/**
 * Save a single trade
 */
const sqliteSaveTrade = async (username: string, trade: LoggedTrade): Promise<void> => {
    if (!db) throw new Error('Database not initialized');

    // `parsePrice` understands notes in a price. Keeping only the digits would turn "94500 4h" into 945004.
    const entry = trade.analysis?.entryPoints?.[0]?.price
        ? (parsePrice(trade.analysis.entryPoints[0].price) || null)
        : null;
    const stopLoss = trade.analysis?.stopLoss
        ? (parsePrice(trade.analysis.stopLoss) || null)
        : null;

    // Extract meta fields (everything not in the core columns)
    const {
        id, timestamp, outcome, analysis, postMortem,
        pnlAmount, investmentAmount, leverage, slOptimizationData, tradeType,
        ...meta
    } = trade;

    await db.run(`
        INSERT OR REPLACE INTO trades (
            id, username, timestamp, outcome, coinName, direction,
            entry, stopLoss, takeProfit, pnlAmount, investmentAmount,
            leverage, analysis, postMortem, slOptimizationData, tradeType, meta
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
        trade.id,
        username,
        trade.timestamp,
        trade.outcome,
        trade.analysis?.coinName || null,
        trade.analysis?.direction || null,
        entry,
        stopLoss,
        trade.analysis?.takeProfit ? JSON.stringify(trade.analysis.takeProfit) : null,
        trade.pnlAmount,
        trade.investmentAmount,
        trade.leverage,
        trade.analysis ? JSON.stringify(trade.analysis) : null,
        trade.postMortem,
        trade.slOptimizationData ? JSON.stringify(trade.slOptimizationData) : null,
        trade.tradeType,
        JSON.stringify(meta) // Save extended fields like thought processes, models used, etc.
    ]);
};

/**
 * Delete a user and all associated data across all tables
 */
/**
 * Deletes a trader and all their data, behind the write lock and in one transaction. A save running at the same time
 * could bring the trader back.
 */
export const sqliteDeleteUser = async (username: string): Promise<void> => {
    if (!db) return;
    // A new trader with the same name must be saved in full.
    lastSavedSections.delete(username);
    // Narrow the module-level connection inside the closure (it's mutable).
    const connection = db;
    await runExclusiveWrite(async () => {
        await connection.execute('BEGIN TRANSACTION');
        let transactionOpen = true;
        try {
            await connection.run('DELETE FROM trades WHERE username = ?', [username]);
            await connection.run('DELETE FROM conversations WHERE username = ?', [username]);
            await connection.run('DELETE FROM trade_summaries WHERE username = ?', [username]);
            await connection.run('DELETE FROM tracking_store WHERE username = ?', [username]);
            await connection.run('DELETE FROM users WHERE username = ?', [username]);
            await connection.execute('COMMIT');
            transactionOpen = false;
        } catch (error) {
            if (transactionOpen) {
                try {
                    await connection.execute('ROLLBACK');
                } catch (rollbackError) {
                    console.error('[SqliteService] Delete ROLLBACK failed:', rollbackError);
                }
            }
            throw error;
        }
    });
};

// Moving older data

/**
 * Migrate data from IndexedDB to SQLite
 * Called once on app upgrade
 */
export const migrateFromIndexedDB = async (
    getUserProfile: (username: string) => Promise<UserProfile | undefined>,
    getAllUsernames: () => Promise<string[]>
): Promise<{ migrated: boolean; userCount: number; tradeCount: number }> => {
    if (!isNativePlatform() || !isInitialized) {
        return { migrated: false, userCount: 0, tradeCount: 0 };
    }

    try {
        devLog('[SqliteService] Starting migration from IndexedDB...');

        const usernames = await getAllUsernames();
        let totalTrades = 0;

        for (const username of usernames) {
            // Check if already migrated
            const existingProfile = await sqliteGetUserProfile(username);
            if (existingProfile && existingProfile.tradeLog.length > 0) {
                devLog(`[SqliteService] User ${username} already migrated, skipping`);
                continue;
            }

            // Get from IndexedDB
            const profile = await getUserProfile(username);
            if (profile) {
                // Not inside `runExclusiveWrite`: the save takes the lock itself and would wait forever.
                await sqliteSaveUserProfile(profile);
                totalTrades += profile.tradeLog?.length || 0;
                devLog(`[SqliteService] Migrated user ${username} with ${profile.tradeLog?.length || 0} trades`);
            }

        }

        devLog(`[SqliteService] Migration complete: ${usernames.length} users, ${totalTrades} trades`);
        return { migrated: true, userCount: usernames.length, tradeCount: totalTrades };
    } catch (error) {
        console.error('[SqliteService] Migration failed:', error);
        return { migrated: false, userCount: 0, tradeCount: 0 };
    }
};
