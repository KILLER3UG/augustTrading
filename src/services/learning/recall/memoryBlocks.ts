/** The pieces of memory a prompt or the `recall` tool can show. Each one is empty when there is nothing to say. */

import type { LoggedTrade } from '../../../types';
import {
    RECENT_TRADES_WINDOW,
    buildRecentTradesBrief,
    neutralRowsText,
    selectRecentTrades,
} from '../../../utils/recentTradesBrief';
import { MARKET_SCHEMA_MAX_CHARS, readMarketSchema } from '../MarketSchemaService';
import { getMemoryFiles } from '../notebook/notebookState';
import { DIARY_DIGEST_MAX_ENTRIES, readDiaryEntries } from '../notebook/tradeDiary';
import { findSimilarTrades } from '../pastTrades/similarTrades';
import type { MemoryRetrievalQuery } from './memoryQuery';

const IDENTITY_MAX_CHARS = 300;
const RISK_RULES_MAX_CHARS = 300;
const MISTAKE_MAX_CHARS = 200;
/** Enough for four short diary entries. */
const DIARY_MAX_CHARS = 600;

export const cap = (text: string, n: number): string =>
    text.length <= n ? text : `${text.slice(0, n).trimEnd()}\n…`;

/** The text of a notebook file, or empty when it is missing or switched off. */
const enabledFileText = (folderName: string, fileName: string): string => {
    const { files, folders } = getMemoryFiles();
    const folder = folders.find(f => f.name === folderName);
    const file = files.find(f => f.folderId === folder?.id && f.name === fileName);
    return file?.enabled ? file.content : '';
};

/** The first `max` bullet lines. The text around them is written for the trader, not for the model. */
const firstBullets = (text: string, max: number): string =>
    text.split('\n').filter(l => l.trim().startsWith('-')).slice(0, max).join('\n');

/** Who the trader is. */
export const identityBlock = (): string => {
    const bullets = firstBullets(enabledFileText('profile', 'memory.md'), 7);
    return bullets ? cap(`[profile/memory.md]\n${bullets}`, IDENTITY_MAX_CHARS) : '';
};

export const riskRulesBlock = (): string => {
    const bullets = firstBullets(enabledFileText('rules', 'risk-rules.md'), 6);
    return bullets ? cap(`[rules/risk-rules.md]\n${bullets}`, RISK_RULES_MAX_CHARS) : '';
};

/** The mistake the trader keeps making on this coin. */
export const recurringMistakeBlock = (query?: MemoryRetrievalQuery): string => {
    if (!query?.coin) return '';
    const coin = query.coin.toUpperCase();
    const line = enabledFileText('rules', 'recurring-mistakes.md').split('\n').find(l => l.includes(`${coin} `));
    return line ? cap(`[rules/recurring-mistakes.md]\n${line.trim()}`, MISTAKE_MAX_CHARS) : '';
};

/** Fixed facts about how this coin trades, such as its units, funding times and known traps. */
export const marketSchemaBlock = (query?: MemoryRetrievalQuery): string => {
    if (!query?.coin) return '';
    let content: string;
    try {
        content = readMarketSchema(query.coin);
    } catch {
        return '';
    }
    if (!content.trim()) return '';
    return cap(`[market-schema/${query.coin.toUpperCase()}]\n${content.trim()}`, MARKET_SCHEMA_MAX_CHARS);
};

/** The last diary entries of this coin, oldest first. */
export const diaryDigestBlock = (query?: MemoryRetrievalQuery): string => {
    if (!query?.coin) return '';
    let entries: string[];
    try {
        entries = readDiaryEntries(query.coin, DIARY_DIGEST_MAX_ENTRIES);
    } catch {
        return '';
    }
    if (entries.length === 0) return '';
    const body = entries.join('\n');
    const shown = body.length > DIARY_MAX_CHARS ? `${body.slice(0, DIARY_MAX_CHARS).trimEnd()}…` : body;
    return `[trader-diary/${query.coin.toUpperCase()}]\n${shown}`;
};

/** Closed trades that looked like this setup. */
export const similarTradesBlock = (query?: MemoryRetrievalQuery, trades?: LoggedTrade[]): string => {
    if (!trades?.length || !query) return '';
    const similar = findSimilarTrades({
        coin: query.coin,
        direction: query.direction === 'Long' || query.direction === 'Short' ? query.direction : undefined,
        pattern: query.pattern,
        family: query.family,
        regime: query.regime as 'trending' | 'ranging' | 'volatile' | 'compression' | undefined,
    }, trades);
    if (similar.length === 0) return '';
    const lines = similar.map(t =>
        `- ${t.coin} ${t.direction} ${t.outcome} (${t.similarity}% similar) — ${t.lesson}`);
    return `**Similar closed trades**\n${lines.join('\n')}`;
};

/**
 * The trader's latest trades, one per line. No win rate and no losing streak: those would push the model's opinion of
 * a new setup, and are not evidence about it. With `asOfMs`, only trades up to that time.
 */
export const recentTradesBlock = (trades?: LoggedTrade[], asOfMs?: number): string => {
    if (!trades?.length) return '';
    const visible = asOfMs === undefined ? trades : trades.filter(t => {
        const ms = Date.parse(t.timestamp ?? '');
        return Number.isFinite(ms) && ms <= asOfMs;
    });
    const brief = buildRecentTradesBrief(selectRecentTrades(visible, { limit: RECENT_TRADES_WINDOW }));
    return brief.rows.length === 0 ? '' : `**Your logged trades**\n${neutralRowsText(brief)}`;
};
