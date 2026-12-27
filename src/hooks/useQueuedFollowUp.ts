import { useEffect, useSyncExternalStore } from 'react';
import type { SendOptions } from './useChatAttachments';
import type { LiveSession } from '../services/trade/chatStore';
import { getQueuedVersion, sendReleased, subscribeQueued } from '../services/trade/queuedFollowUp';

/**
 * Sends the waiting messages of the open chat. It is part of the panel, so that a message goes with what the trader
 * sees; after a change of chat it waits until the panel shows the right coin. Runs after every render.
 */
export function useQueuedFollowUp(
    chat: LiveSession,
    ready: boolean,
    shown: { symbol: string; interval: string; conversationId?: string | null },
    send: (raw: string, retryOf?: string, opts?: SendOptions) => Promise<void>,
): void {
    useSyncExternalStore(subscribeQueued, getQueuedVersion, getQueuedVersion);
    const caughtUp = (!chat.symbol || chat.symbol === shown.symbol)
        && (!chat.interval || chat.interval === shown.interval)
        // A bot's thread is its own, not the open conversation.
        && (!!chat.botId || !chat.conversationId || !shown.conversationId || chat.conversationId === shown.conversationId);
    useEffect(() => {
        // `held: []`: the composer's draft and pictures are the next message's.
        if (ready && caughtUp) sendReleased(chat.id, (text, onUnsent) => send(text, undefined, { held: [], onUnsent }));
    });
}
