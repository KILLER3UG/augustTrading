/** Puts a profile together from its SQLite rows. */

import type { SQLiteDBConnection } from '@capacitor-community/sqlite';
import type { Conversation, LoggedTrade, TradeSummary, UserProfile } from '../../../../types';
import { LEGACY_LEVERAGE } from '../../../../utils/conversationUtils';
import { withTradeSource } from '../../../../utils/tradeSource';

type Row = Record<string, string & number>;

/** Skips a damaged cell with a warning, so that the rest of the profile still loads. */
const parseCell = <T>(json: string | null | undefined, fallback: T): T => {
    if (!json) return fallback;
    try {
        return JSON.parse(json);
    } catch (error) {
        console.warn('[sqlite] skipped a damaged cell:', error instanceof Error ? error.message : error);
        return fallback;
    }
};

const toTrade = (row: Row): LoggedTrade => {
    // The fields that have no column of their own.
    const meta = parseCell<Partial<LoggedTrade>>(row.meta, {});
    return withTradeSource({
        id: row.id,
        timestamp: row.timestamp,
        outcome: row.outcome,
        analysis: parseCell(row.analysis, undefined),
        postMortem: row.postMortem,
        pnlAmount: row.pnlAmount,
        investmentAmount: row.investmentAmount,
        leverage: row.leverage,
        slOptimizationData: parseCell(row.slOptimizationData, undefined),
        tradeType: row.tradeType || undefined,
        ...meta,
    } as unknown as LoggedTrade);
};

const toConversation = (row: Row): Conversation => {
    const settings = parseCell<Partial<Conversation> & { moderatorProvider?: string }>(row.settings, {});
    return {
        id: row.id,
        title: row.title,
        timestamp: new Date(row.createdAt).getTime(),
        messages: parseCell<Conversation['messages']>(row.messages, []),
        // Older rows lack these. `moderatorProvider` is the older name.
        ocrModel: '',
        moderatorProviderId: settings.moderatorProvider || '',
        moderatorModel: '',
        leverage: LEGACY_LEVERAGE,
        ...settings,
    } as Conversation;
};

const toSummary = ({ id, summaryText, timestamp }: Row): TradeSummary => ({ id, summaryText, timestamp });

export const readProfile = async (db: SQLiteDBConnection, username: string): Promise<UserProfile | null> => {
    const rows = async (sql: string): Promise<Row[]> => (await db.query(sql, [username])).values ?? [];

    const [user] = await rows('SELECT * FROM users WHERE username = ?');
    if (!user) return null;
    const trades = await rows('SELECT * FROM trades WHERE username = ? ORDER BY timestamp DESC');
    const conversations = await rows('SELECT * FROM conversations WHERE username = ? ORDER BY createdAt DESC');
    const summaries = await rows('SELECT * FROM trade_summaries WHERE username = ?');

    return {
        username: user.username,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        globalMemory: parseCell<UserProfile['globalMemory']>(user.globalMemory, undefined),
        settings: parseCell<UserProfile['settings']>(user.settings, { activeFrameworks: [] }),
        finalTradeSummary: user.finalTradeSummary,
        learningRules: parseCell<UserProfile['learningRules']>(user.learningRules, undefined),
        lastActiveConversationId: user.lastActiveConversationId,
        tradeLog: trades.map(toTrade),
        conversations: conversations.map(toConversation),
        tradeSummaries: summaries.map(toSummary),
    };
};
