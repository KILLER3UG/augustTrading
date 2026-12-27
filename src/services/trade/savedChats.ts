/**
 * A desk chat as the trader sees it, for a reader outside the panel: the dock's
 * own rows merged with the saved conversation (or bot thread) behind it, by the
 * same `entriesForSession` the panel renders with.
 */
import type { Conversation, Message } from '../../types';
import { threadForProvider } from '../../utils/agentThreads';
import { getBots } from '../agents/agentRoster';
import type { ProjectedChatEntry } from './chatSessionTypes';
import { entriesForSession } from './chatThread';

type ChatRef = { entries: ProjectedChatEntry[]; conversationId?: string; botId?: string };

/** The conversations as the app holds them now; null until they are loaded. */
let source: () => readonly Conversation[] | null = () => [];
export const setSavedChatsSource = (read: typeof source): void => { source = read; };

export const savedConversations = (): readonly Conversation[] => {
    const saved = source();
    if (!saved) throw new Error('August has not loaded its saved chats yet: open August and try again in a moment');
    return saved;
};

export const savedMessages = (conversationId?: string): Message[] | undefined =>
    source()?.find(c => c.id === conversationId)?.messages;

const savedRows = (chat: ChatRef, saved: readonly Conversation[]): Message[] | undefined => {
    if (!chat.botId) return saved.find(c => c.id === chat.conversationId)?.messages;
    const bot = getBots().find(b => b.id === chat.botId);
    if (!bot) return undefined;
    // A bot is asked in several conversations: its turns in each, by time.
    return saved
        .flatMap(c => threadForProvider(c.messages, bot.providerId, bot.modelId, bot.id).map(m => ({ m, at: Date.parse(m.createdAt ?? '') || c.timestamp })))
        .sort((a, b) => a.at - b.at)
        .map(x => x.m);
};

export const wholeChat = (chat: ChatRef, saved: readonly Conversation[]): ProjectedChatEntry[] =>
    entriesForSession(chat.entries, savedRows(chat, saved));
