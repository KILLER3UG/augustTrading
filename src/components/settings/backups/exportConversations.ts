import { getUserProfile } from '../../../services/infrastructure/dbService';
import { loadSessions } from '../../../services/trade/chatSessions';
import { exportMessagesCSV, exportMessagesMarkdown } from '../../../utils/reportExport';

export type MessageFormat = 'md' | 'csv';

/**
 * Saves every stored message as a file, also of chats that are not open. Null when there are none, because an empty file
 * would look like a good export.
 */
export async function exportConversations(username: string, format: MessageFormat): Promise<{ messages: number; chats: number } | null> {
    const conversations = (await getUserProfile(username))?.conversations ?? [];
    // A session with a `conversationId` is in the profile already, so its messages would be in the file twice.
    const otherSessions = loadSessions()
        .filter(s => !s.conversationId && s.entries?.length)
        .map(s => ({
            id: s.id,
            title: s.title,
            at: s.createdAt,
            model: s.soloModel,
            entries: s.entries ?? [],
        }));
    if (otherSessions.length === 0 && !conversations.some(c => c.messages?.length)) return null;
    return format === 'md'
        ? exportMessagesMarkdown(conversations, otherSessions)
        : exportMessagesCSV(conversations, otherSessions);
}
