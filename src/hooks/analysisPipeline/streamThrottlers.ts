/** Writes a streaming chat answer into its message, at most once per frame. */

import { useCallback } from 'react';
import { stripLeakedScratchpad } from '../../utils/thinkingSplit';
import type { Message } from '../../types';
import { useRafThrottle } from '../useRafThrottle';

type UpdateMessagesFn = (updater: (prev: Message[]) => Message[], conversationId?: string | null) => void;

interface StreamThrottlersDeps {
    updateMessages: UpdateMessagesFn;
}

/** Put the latest text and reasoning into the streaming message. */
export function applyCasualStreamUpdate(
    prev: Message[],
    messageId: string,
    text: string,
    thinking: string,
    providerId: string,
    streaming: boolean,
): Message[] {
    const messageIndex = prev.findIndex(m => m.id === messageId);
    if (messageIndex === -1) return prev;
    const current = prev[messageIndex];
    // Some gateways send the model's plan as answer text. Move it to the Thinking
    // row while it streams, not only at the end.
    const peeled = stripLeakedScratchpad(text);
    const mergedThinking = [thinking, peeled.leaked].filter(Boolean).join('\n\n');
    const next = {
        ...current,
        text: peeled.visible,
        isStreaming: streaming,
        thoughtProcesses: mergedThinking ? { [providerId]: mergedThinking } : current.thoughtProcesses,
    };
    const newMessages = [...prev];
    newMessages[messageIndex] = next;
    return newMessages;
}

// ─── Hook ───────────────────────────────────────────────────────────────────

type CasualStreamWriter = (
    conversationId: string | null,
    messageId: string,
    text: string,
    thinking: string,
    providerId: string,
    streaming: boolean,
) => void;

interface StreamThrottlers {
    throttledCasualStream: ReturnType<typeof useRafThrottle<CasualStreamWriter>>;
}

/** `throttledCasualStream` keeps one identity across renders. */
export function useStreamThrottlers(deps: StreamThrottlersDeps): StreamThrottlers {
    const { updateMessages } = deps;

    // Keyed by conversation and message, so two live answers do not overwrite each other.
    const throttledCasualStream = useRafThrottle(useCallback((
        conversationId: string | null,
        messageId: string,
        text: string,
        thinking: string,
        providerId: string,
        streaming: boolean,
    ) => {
        updateMessages(prev => applyCasualStreamUpdate(prev, messageId, text, thinking, providerId, streaming), conversationId);
    }, [updateMessages]), (conversationId, messageId) => `${conversationId ?? ''}|${messageId}`);

    return { throttledCasualStream };
}
