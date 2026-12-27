import { useCallback } from 'react';
import type { ImageMetadata } from '../types';
import type { ProviderConfig } from '../types/provider';
import type { useAnalysisPipeline } from './useAnalysisPipeline';
import * as chatStore from '../services/trade/chatStore';
import { holdQueued, releaseQueued } from '../services/trade/queuedFollowUp';

/**
 * The coin and timeframe of the active chat. Without this, a question that names no coin would have no data. A coin
 * named in the text still wins.
 */
const activeInstrument = (): { symbol?: string; interval?: string } => {
    const snap = chatStore.getSnapshot();
    const s = snap.sessions.find(x => x.id === snap.activeId);
    return s?.symbol || s?.interval ? { symbol: s.symbol, interval: s.interval } : {};
};

/**
 * Starts a full analysis, for chat and dock. It runs in the active conversation, so both show it. It ends when the run
 * ends, and throws with the reason when it didn't start or had no result; the caller shows that as a message.
 */
export function useRunAnalysisFromChat({
    isAnalysisInProgress, readyProviders, handleSendMessage, activeConversationId,
}: {
    isAnalysisInProgress: boolean;
    readyProviders: ProviderConfig[];
    handleSendMessage: ReturnType<typeof useAnalysisPipeline>['handleSendMessage'];
    activeConversationId: string | null;
}) {
    const handleRunAnalysisFromChat = useCallback(async (prompt: string, chatImages: Array<{ name: string; dataURL: string }>, fullAnalysis = false): Promise<void> => {
        if (isAnalysisInProgress) throw new Error('an analysis is already running — wait for it or stop it first');
        if (readyProviders.length === 0) throw new Error('no AI providers are configured');
        // First connect the dock to this conversation, or it wouldn't show the result. A chart-only chat keeps its own
        // messages, and a new session is opened instead.
        if (activeConversationId) chatStore.bindConversation(activeConversationId);
        const chat = chatStore.getActiveId();
        holdQueued(chat);
        const images: ImageMetadata[] = chatImages.map(img => ({
            file: new File([], img.name, { type: 'image/png' }),
            dataURL: img.dataURL,
            isLoading: false,
        }));
        const outcome = await handleSendMessage(prompt, images, undefined, {
            ...activeInstrument(),
            reasoningEffort: chatStore.getActiveEffort(),
            // Set by the button. The text of the question doesn't decide it.
            fullAnalysis,
        });
        // `ok: false` means there was no result. Stopping it by hand counts as `ok: true`.
        if (!outcome?.ok) throw new Error('the analysis ended without a verdict (rate limit, quota, or a pre-run block)');
        // What was queued in this chat meanwhile may go now.
        if (!outcome.unanswered) releaseQueued(chat);
    }, [isAnalysisInProgress, readyProviders, handleSendMessage, activeConversationId]);
    return handleRunAnalysisFromChat;
}
