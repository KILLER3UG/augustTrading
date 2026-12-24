import { useEffect, useSyncExternalStore } from 'react';
import type { SendOptions } from './useChatAttachments';
import type { LiveSession } from '../services/trade/chatStore';
import { getQueuedVersion, sendReleased, subscribeQueued } from '../services/trade/queuedFollowUp';

/**
 * Sends the queue of the chat on screen. It lives in the panel so the message
 * goes out with what the trader is looking at: a closed panel cannot send, and
 * after a chat switch it waits until the panel shows that chat's own coin,
 * interval and conversation (each arrives a render later).
 * Runs after every render: each reason to wait ends in one.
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
