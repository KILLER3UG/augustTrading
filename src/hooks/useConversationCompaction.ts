import { useCallback, useMemo } from 'react';
import { MessageRole, type Message } from '../types';
import type { ProviderConfig } from '../types/provider';
import type { ChatMessage } from '../services/providers/GenericProviderService';
import { resolveCompactionComplete } from '../services/trade/contextCompactionJob';
import { resetStableSystemPrompt, surfacePrefixKey } from '../services/trade/systemPrefixCore';
import { resolveContextWindow } from '../utils/contextWindow';
import { chatModelIdOf } from '../utils/providerUtils';
import { useBackgroundCompaction, type CompactionComplete } from './useBackgroundCompaction';

export interface ConversationCompactionInput {
    activeConversationId: string | null | undefined;
    messages: Message[];
    existingSummary: string | undefined;
    /** The conversation store's writer (`useConversations` › `setThreadSummary`),
     *  id first. */
    setThreadSummary: (conversationId: string, threadSummary: string) => void;
    busy: boolean;
    readyProviders: ProviderConfig[];
    selectedChatModel: string;
    activeModelPairValue: string;
    /** The model call; defaults to the background seat
     *  (`resolveCompactionComplete`). Injected by tests. */
    complete?: CompactionComplete;
}

/**
 * Background compaction lives at App level, not on one surface: the
 * conversation store is global, and the dock (Analyze) and the Chat surface
 * both read `threadSummary` on their next send. A hook mounted only in
 * AgentsView never wrote a digest for a trader who only used the dock. The
 * window is the selected model's resolved window, so a 128k model compacts at
 * 80% of 128k — not 80% of the 1M default. Lifted out of `App` (O-105).
 */
export function useConversationCompaction({
    activeConversationId, messages, existingSummary, setThreadSummary, busy,
    readyProviders, selectedChatModel, activeModelPairValue, complete,
}: ConversationCompactionInput): void {
    const compactionComplete = useCallback(async (prompt: string): Promise<string> => {
        if (complete) return complete(prompt);
        const fn = await resolveCompactionComplete();
        if (!fn) throw new Error('No ready provider for background compaction.');
        return fn(prompt);
    }, [complete]);
    // The hook reports (summary, conversationId); the store writes
    // (conversationId, summary). Handing the store's writer straight over —
    // as App once did — keyed every digest by its own text, so none was saved.
    const onSummary = useCallback((summary: string, conversationId: string): void => {
        setThreadSummary(conversationId, summary);
        resetStableSystemPrompt(surfacePrefixKey(conversationId));
    }, [setThreadSummary]);
    const compactionMessages = useMemo<ChatMessage[]>(
        () => messages.map(m => ({
            role: m.role === MessageRole.AI ? 'assistant' : m.role === MessageRole.SYSTEM ? 'system' : 'user',
            content: typeof m.text === 'string' ? m.text : '',
        })),
        [messages],
    );
    const compactionOwner = useMemo(() => {
        const pair = activeModelPairValue || selectedChatModel;
        if (pair && pair.includes('::')) {
            const [pid, ...rest] = pair.split('::');
            const mid = rest.join('::');
            const match = readyProviders.find(p => p.id === pid && (!mid || p.selectedModel === mid || p.models.includes(mid)));
            if (match) return mid ? { ...match, selectedModel: mid } : match;
        }
        return readyProviders.find(p => p.selectedModel === selectedChatModel)
            ?? readyProviders.find(p => p.models.includes(selectedChatModel))
            ?? readyProviders[0];
    }, [readyProviders, selectedChatModel, activeModelPairValue]);
    const compactionWindowTokens = useMemo(
        () => resolveContextWindow({
            id: compactionOwner?.id,
            name: compactionOwner?.name,
            selectedModel: compactionOwner?.selectedModel || chatModelIdOf(selectedChatModel),
            contextWindowTokens: compactionOwner?.contextWindowTokens,
            modelContextWindows: compactionOwner?.modelContextWindows,
        }).tokens,
        [compactionOwner, selectedChatModel],
    );
    useBackgroundCompaction({
        conversationId: activeConversationId ?? null,
        messages: compactionMessages,
        windowTokens: compactionWindowTokens,
        busy,
        existingSummary,
        complete: compactionComplete,
        onSummary,
    });
}
