import { useMemo } from 'react';
import type * as chatStore from '../../../services/trade/chatStore';
import type { LiveEntry, LiveSession } from '../../../services/trade/chatStore';
import { entriesForSession } from '../../../services/trade/chatThread';
import type { Message } from '../../../types';
import type { TradeChatPanelProps } from './chatPanelProps';

interface ChatRows {
    /** The rows that belong to App. Undefined for a chat that lives only in this panel. */
    canonicalRows: Message[] | undefined;
    /** What the panel shows: those rows, and the answer that is still being written. */
    entries: LiveEntry[];
    /** True for an answer started on the Chat page too, so Stop shows and a second send is refused. */
    busy: boolean;
}

/** The rows of one chat. A bot's chat, and a chat opened from the Chat page, belong to App's `messages`; other chats keep
 *  their own. `entriesForSession` puts both together, here and for the history that the model gets. */
export const useChatRows = (
    snap: ReturnType<typeof chatStore.getSnapshot>,
    session: LiveSession,
    app: { isBotChat: boolean } & Pick<TradeChatPanelProps, 'botThreadRows' | 'conversationRows' | 'activeConversationId'>,
): ChatRows => {
    const { conversationId } = session;
    const isOpenConversation = !!conversationId
        && (!app.activeConversationId || conversationId === app.activeConversationId);
    const conversationRows = isOpenConversation ? app.conversationRows : undefined;
    const canonicalRows = app.isBotChat ? app.botThreadRows : conversationRows;
    const entries = useMemo(() => entriesForSession(session.entries, canonicalRows), [session.entries, canonicalRows]);
    const busy = !!snap.running[session.id] || (!!conversationId && !!snap.conversationRunning[conversationId]);
    return { canonicalRows, entries, busy };
};
