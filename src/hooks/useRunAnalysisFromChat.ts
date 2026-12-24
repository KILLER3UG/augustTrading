import { useCallback } from 'react';
import type { ImageMetadata } from '../types';
import type { ProviderConfig } from '../types/provider';
import type { useAnalysisPipeline } from './useAnalysisPipeline';
import * as chatStore from '../services/trade/chatStore';
import { holdQueued, releaseQueued } from '../services/trade/queuedFollowUp';

/**
 * The instrument the active chat session is bound to. Both surfaces pass this
 * into the analysis so a coin picker means something: the pipeline otherwise
 * reads the coin out of the prompt TEXT, so selecting ETH and typing a
 * question that names no coin would fetch nothing. Text still wins when it
 * names one — the picker says where you are looking, not what to analyse.
 */
const activeInstrument = (): { symbol?: string; interval?: string } => {
    const snap = chatStore.getSnapshot();
    const s = snap.sessions.find(x => x.id === snap.activeId);
    return s?.symbol || s?.interval ? { symbol: s.symbol, interval: s.interval } : {};
};

/**
 * ONE analysis entry, for both chat homes.
 *
 * The Chart AI dock used to run with the scheduler's private-run option,
 * which sent the run into a message list built in App, so a Full analysis
 * started on the chart never appeared in the Agents surface's thread or the
 * rail's list. The Agents surface ran on the active conversation instead.
 * Two entries for one feature is how the two homes ended up showing
 * different answers to the same question, so there is now one: the run
 * writes the active conversation, which is the thread `entriesForSession`
 * already feeds the dock.
 *
 * Resolves when the run ENDS and throws with the reason when it never
 * started or ended without a verdict — neither has a transcript row to
 * carry it, which is why both surfaces route this to a toast. Lifted out of
 * `App` (O-105) unchanged.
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
        // Bind before the run: the session that stands for this conversation is
        // what the dock renders, and it only merges the conversation's rows
        // once that link exists. A chart-side session with a transcript of its
        // own is not blank, so this mints the conversation's session and makes
        // it active — the analysis lands where the Agents surface can see it, and
        // the earlier chart-only chat stays in the rail as itself.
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
            // Stamped by the CALLER that means it (the dock's Full-analysis
            // button), never guessed from the prompt text — 20c deleted the
            // wording gate, so intent has to travel as data.
            fullAnalysis,
        });
        // `ok:false` is the pipeline's own "this attempt produced no completed
        // analysis" verdict (rate limit, quota, a pre-run block). `ok:true`
        // covers a finished run AND a deliberate stop, and a stop is not a
        // failure worth reporting.
        if (!outcome?.ok) throw new Error('the analysis ended without a verdict (rate limit, quota, or a pre-run block)');
        // What was queued in this chat meanwhile may go now.
        if (!outcome.unanswered) releaseQueued(chat);
    }, [isAnalysisInProgress, readyProviders, handleSendMessage, activeConversationId]);
    return handleRunAnalysisFromChat;
}
