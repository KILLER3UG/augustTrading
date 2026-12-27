/**
 * How bots learn.
 * - buildBotSharedMemoryContext gives a bot the part of the shared memory that fits the question, unless the bot is
 * isolated.
 * - recordBotTurnOutcome writes the lesson of a turn into the bot's memory.md, and notes its closed trades in the
 * shared memory.
 * A failure is logged and never stops a turn.
 */

import type { LoggedTrade } from '../../types';
import type { MemoryRetrievalQuery } from '../learning/recall/memoryQuery';
import { getMemoryFilesContext } from '../learning/recall/promptMemory';
import { recordMemoryInjection } from '../learning/MemoryInjectionService';
import { readBotMemoryMarkdown, botMemoryFolderName } from '../bots/BotMemoryService';
import { createMemoryFile, createMemoryFolder, updateMemoryFile } from '../learning/notebook/notebookFiles';
import { findFolderByName, getMemoryFiles } from '../learning/notebook/notebookState';
import { extractLessonFromPostMortem } from '../learning/notebook/postMortemLesson';
import { appendDiaryEntry } from '../learning/notebook/tradeDiary';
import { syncRecurringMistakes } from '../learning/notebook/tradeLessons';
import { phtDayKey } from '../../utils/timezone';
import { mineCoinFromPrompt, mineDirectionFromPrompt, minePatternFromPrompt } from '../../utils/patternMining';
import { hasLessonLabel, parseLessonToken, stripLessonLabel } from '../../utils/lessonToken';
import type { BotMemoryScope } from './agentRoster';

/** Small, because the bot already has its own notes. */
const BOT_SHARED_MEMORY_CAP = 700;
const BOT_LESSON_MAX_CHARS = 280;
/** Below this a "lesson" is a fragment, not something worth spending prompt
 *  budget on every future turn. */
const BOT_LESSON_MIN_CHARS = 20;
const BOT_MEMORY_FILE_MAX_CHARS = 4000;

/** What to look for in memory, found the same way as for the analysts. */
const mineBotTurnQuery = (prompt: string): MemoryRetrievalQuery => {
    const pattern = minePatternFromPrompt(prompt);
    return {
        coin: mineCoinFromPrompt(prompt),
        direction: mineDirectionFromPrompt(prompt),
        family: pattern,
        pattern,
    };
};

/**
 * The shared notebook slice for one bot turn. Returns '' when the bot is
 * isolated-scope or nothing matched.
 */
export const buildBotSharedMemoryContext = (
    prompt: string,
    opts: { botId: string; memoryScope?: BotMemoryScope; runId?: string },
): string => {
    // Only a 'global' bot reads the shared memory.
    if (opts.memoryScope && opts.memoryScope !== 'global') return '';
    try {
        // Noted under this turn's id, and only what really went into the prompt. A trade from the answer has the same
        // id.
        const ctx = getMemoryFilesContext(
            mineBotTurnQuery(prompt),
            undefined,
            { runId: opts.runId, recordInjections: true },
        );
        if (!ctx.trim()) return '';
        return ctx.length > BOT_SHARED_MEMORY_CAP ? `${ctx.slice(0, BOT_SHARED_MEMORY_CAP).trimEnd()}\n…` : ctx;
    } catch {
        return '';
    }
};

/** Notes that the bot saw its own memory.md. It is part of the system prompt; the shared memory notes itself. */
export const recordBotTurnInjection = (
    opts: { botId: string; username: string; runId: string },
): void => {
    try {
        if (!readBotMemoryMarkdown(opts.botId)) return;
        void recordMemoryInjection(opts.username, {
            stage: 'opening',
            audience: `bot:${opts.botId}`,
            runId: opts.runId,
            sources: [{ path: `${botMemoryFolderName(opts.botId)}/memory.md`, kind: 'bot' }],
        });
    } catch { /* telemetry must never break a turn */ }
};

/** Trades already noted in this session, per bot, so that each turn doesn't do the work again. */
const foldedTrades = new Map<string, Set<string>>();

/**
 * The lesson in a bot's answer, or ''. The bot must say that it is one: with a LESSON mark, which wins, or with a line
 * such as "Lesson: …". Otherwise refusals and small talk would end up in its memory and come back in every turn.
 */
export const lessonFromBotTurn = (reply: string): string => {
    if (!reply || !hasLessonLabel(reply)) return '';
    const declared = parseLessonToken(reply);
    const mined = declared ?? extractLessonFromPostMortem(reply);
    // Removes the word "Lesson:" in all its forms.
    const lesson = stripLessonLabel(mined);
    return lesson.length >= BOT_LESSON_MIN_CHARS ? lesson : '';
};

/** What this file needs to know about the bot. `modelId` lets it write with its own model. */
export interface BotIdentity {
    id: string;
    name: string;
    providerId: string;
    modelId?: string;
}

/**
 * Stores what a bot learned: one line in its memory.md, which has a limit, and its closed trades in the shared memory.
 * A trade is the bot's when provider and model match.
 */
export const recordBotTurnOutcome = async (
    bot: BotIdentity,
    _prompt: string,
    reply: string,
    opts: { username: string; trades: LoggedTrade[] },
): Promise<void> => {
    try {
        // The lesson, only when the answer names one.
        const lesson = lessonFromBotTurn(reply);
        if (lesson) {
            const folderName = botMemoryFolderName(bot.id);
            let folder = findFolderByName(folderName);
            if (!folder) folder = await createMemoryFolder(folderName, opts.username);
            const existing = getMemoryFiles().files.find(f => f.folderId === folder.id && f.name === 'memory.md');
            const stamp = phtDayKey();
            const line = `- [${stamp}] ${lesson.slice(0, BOT_LESSON_MAX_CHARS)}`;
            const next = existing
                ? `${existing.content.trimEnd()}\n${line}`.slice(-BOT_MEMORY_FILE_MAX_CHARS)
                : `# ${bot.name} — learned memory\n\n${line}`;
            if (existing) await updateMemoryFile(existing.id, { content: next }, opts.username);
            else await createMemoryFile(folder.id, 'memory.md', next, opts.username, true);
        }

        // Its closed trades: a diary entry, and repeated mistakes.
        const seen = foldedTrades.get(bot.id) ?? new Set<string>();
        const botTrades = opts.trades.filter(t => {
            const keys = Object.keys(t.modelsUsed ?? {});
            return Boolean(bot.modelId)
                && keys.length === 1 && keys[0] === bot.providerId
                && t.modelsUsed?.[bot.providerId] === bot.modelId
                && (t.outcome === 'WIN' || t.outcome === 'LOSS')
                && !seen.has(t.id);
        });
        for (const trade of botTrades.slice(-2)) {
            seen.add(trade.id);
            foldedTrades.set(bot.id, seen);
            await appendDiaryEntry(trade, opts.username);
            await syncRecurringMistakes(opts.trades, opts.username);
        }
    } catch (e) {
        console.warn('[BotLearning] outcome write failed (non-fatal):', e instanceof Error ? e.message : e);
    }
};

/** How many lesson lines this bot has earned. The cheap read side of the
 *  per-bot learning stats the roster surfaces, and the only way to tell a
 *  written lesson apart from an empty notebook. */

/** Per-bot learning stats for the roster rail / Learning surface (WS-3.4). */
