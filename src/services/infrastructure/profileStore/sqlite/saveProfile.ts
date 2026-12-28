/** Writes a profile into its SQLite rows. Call these only inside `runExclusiveWrite`. */

import type { SQLiteDBConnection } from '@capacitor-community/sqlite';
import type { Conversation, LoggedTrade, TradeSummary, UserProfile } from '../../../../types';
import { parsePrice } from '../../../../utils/analysisUtils';
import { inTransaction } from './connection';

type Table = 'trades' | 'conversations' | 'trade_summaries';
type Cells = Record<string, string | number | null | undefined>;

/** Columns come from the keys of `cells`, which are always written in this file. */
const writeRow = (db: SQLiteDBConnection, table: Table | 'users', cells: Cells) => {
    const columns = Object.keys(cells);
    return db.run(
        `INSERT OR REPLACE INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        Object.values(cells),
    );
};

const jsonOrNull = (value: unknown): string | null => (value ? JSON.stringify(value) : null);

/** `parsePrice` understands notes in a price. Keeping only the digits would turn "94500 4h" into 945004. */
const priceOrNull = (price: string | undefined): number | null => (price ? parsePrice(price) || null : null);

const tradeCells = (username: string, trade: LoggedTrade): Cells => {
    const {
        id, timestamp, outcome, analysis, postMortem,
        pnlAmount, investmentAmount, leverage, slOptimizationData, tradeType,
        ...meta
    } = trade;
    return {
        id,
        username,
        timestamp,
        outcome,
        coinName: analysis?.coinName || null,
        direction: analysis?.direction || null,
        entry: priceOrNull(analysis?.entryPoints?.[0]?.price),
        stopLoss: priceOrNull(analysis?.stopLoss),
        takeProfit: jsonOrNull(analysis?.takeProfit),
        pnlAmount,
        investmentAmount,
        leverage,
        analysis: jsonOrNull(analysis),
        postMortem,
        slOptimizationData: jsonOrNull(slOptimizationData),
        tradeType,
        meta: JSON.stringify(meta),
    };
};

/** A missing or damaged time becomes now. Otherwise it would stop the whole save. */
const isoTime = (timestamp: Conversation['timestamp']): string => {
    const time = new Date(timestamp);
    return (isNaN(time.getTime()) ? new Date() : time).toISOString();
};

const conversationCells = (username: string, conversation: Conversation): Cells => {
    const { id, title, timestamp, messages, ...settings } = conversation;
    return {
        id,
        username,
        title,
        createdAt: isoTime(timestamp),
        messages: JSON.stringify(messages),
        settings: JSON.stringify(settings),
    };
};

const summaryCells = (username: string, { id, summaryText, timestamp }: TradeSummary): Cells =>
    ({ id, username, summaryText, timestamp });

/** SQLite allows only 999 values in one statement. */
const IDS_PER_DELETE = 400;

/**
 * Deletes the rows that are no longer in the profile, or they would come back at the next load. Don't turn this into NOT IN
 * with groups: each group would delete the rows of the others.
 */
const deleteOtherRows = async (
    db: SQLiteDBConnection, table: Table, username: string, keep: ReadonlySet<string>,
): Promise<void> => {
    if (keep.size === 0) {
        await db.run(`DELETE FROM ${table} WHERE username = ?`, [username]);
        return;
    }
    const stored = await db.query(`SELECT id FROM ${table} WHERE username = ?`, [username]);
    const stale = (stored.values ?? []).map(row => row.id as string).filter(id => !keep.has(id));
    for (let i = 0; i < stale.length; i += IDS_PER_DELETE) {
        const ids = stale.slice(i, i + IDS_PER_DELETE);
        await db.run(
            `DELETE FROM ${table} WHERE username = ? AND id IN (${ids.map(() => '?').join(',')})`,
            [username, ...ids],
        );
    }
};

/**
 * What was last stored in each table, by trader. Unchanged tables are skipped: during a run the whole profile is saved
 * every 15 seconds, although often only one message changed.
 */
const lastStored = new Map<string, Partial<Record<Table, string>>>();

export const saveProfile = async (db: SQLiteDBConnection, profile: UserProfile): Promise<void> => {
    const { username } = profile;
    const stored = { ...lastStored.get(username) };

    const saveTable = async <T extends { id: string }>(
        table: Table, items: T[] | undefined, toCells: (username: string, item: T) => Cells,
    ): Promise<void> => {
        const rows = items || [];
        const json = JSON.stringify(rows);
        if (stored[table] === json) return;
        for (const row of rows) await writeRow(db, table, toCells(username, row));
        await deleteOtherRows(db, table, username, new Set(rows.map(row => row.id)));
        stored[table] = json;
    };

    const now = new Date().toISOString();
    // One transaction also makes this fast, because every statement is a separate call to the phone's side.
    await inTransaction(db, async () => {
        await writeRow(db, 'users', {
            username,
            createdAt: profile.createdAt || now,
            updatedAt: now,
            globalMemory: jsonOrNull(profile.globalMemory),
            settings: JSON.stringify(profile.settings),
            finalTradeSummary: profile.finalTradeSummary,
            learningRules: jsonOrNull(profile.learningRules),
            lastActiveConversationId: profile.lastActiveConversationId,
        });
        await saveTable('trades', profile.tradeLog, tradeCells);
        await saveTable('conversations', profile.conversations, conversationCells);
        await saveTable('trade_summaries', profile.tradeSummaries, summaryCells);
    });
    // Only now. After an undone save, the next one would skip data that was never stored.
    lastStored.set(username, stored);
};

export const deleteProfile = async (db: SQLiteDBConnection, username: string): Promise<void> => {
    // A new trader with the same name must be saved in full.
    lastStored.delete(username);
    await inTransaction(db, async () => {
        for (const table of ['trades', 'conversations', 'trade_summaries', 'tracking_store', 'users']) {
            await db.run(`DELETE FROM ${table} WHERE username = ?`, [username]);
        }
    });
};
