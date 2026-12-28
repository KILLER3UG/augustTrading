import { useCallback, useEffect, useRef, useState } from 'react';
import { extractSymbolFromPrompt } from '../services/analysis/MarketDataService';
import type { HybridDataPacket } from '../services/analysis/hybridPacket/types';
import { isConversationMemoryOff } from '../services/trade/chatStore';
import { holdUntilOpen } from '../services/trade/workspaceOpening';
import { MessageRole, type Conversation, type ImageMetadata, type LoggedTrade, type Message } from '../types';
import type { ProviderConfig } from '../types/provider';
import { formatComposerSteer, parseComposerIntent } from '../utils/composerMentions';
import { readyProviderModels } from '../utils/providerUtils';
import { answerQuestion } from './analysisPipeline/answerQuestion';
import { pickAnswerer } from './analysisPipeline/answerer';
import { reusableMarketData } from './analysisPipeline/deskContext';
import { isNotebookQuickSaveRequest, runNotebookQuickSave } from './analysisPipeline/notebookQuickSave';
import type { ActiveBot, ChatRunOutcome, SendOptions, UpdateMessages } from './analysisPipeline/sendTypes';
import { useConversationRuns, useSendWaiting } from './analysisPipeline/useConversationRuns';
import { useRateLimitPause } from './analysisPipeline/useRateLimitPause';
import { buildUserMessage } from './analysisPipeline/userMessage';

interface UseAnalysisPipelineParams {
    messagesRef: React.MutableRefObject<Message[]>;
    updateMessages: UpdateMessages;
    activeConversation: Conversation | undefined;
    activeConversationId: string | null;

    providerConfigs: ProviderConfig[];
    /** `providerId::modelId`. Empty or no longer there: the first provider that is ready answers. */
    selectedChatModel: string;
    /** From Settings → Memory. Writes notes. */
    memoryConfig?: ProviderConfig | null;
    /** The bot whose chat is open. A function, because App makes the list of bots after this hook. */
    getActiveBot?: () => ActiveBot | null;
    /** Gets a bot's finished answer with its marks for other bots (`[[dm:@…]]`). */
    onBotReply?: (messageId: string, rawText: string) => void;

    loggedTrades: LoggedTrade[];
    currentHybridData: HybridDataPacket | null;
    isGlobalMemoryEnabled: boolean;
    /** The switch for uploaded strategy books (Settings → Strategies). */
    isStrategiesEnabled: boolean;

    isAnalysisInProgress: boolean;
    setIsAnalysisInProgress: (busy: boolean) => void;
    toast: { warning: (title: string, message?: string) => void };
    confirmDialog: (options: { title: string; message?: string; destructive?: boolean }) => Promise<boolean>;
}

const NO_PROVIDER = 'No AI models are ready yet. Add an API key and enable at least one provider in Settings → AI Models, then send this again.';

/** Turns `/slug` into words that the model understands: use this skill. */
const withSkillNames = (text: string): string => formatComposerSteer(parseComposerIntent(text)) || text;

/** Sends what the trader writes in a chat, and shows the answer. Every conversation has its own run. */
export function useAnalysisPipeline(params: UseAnalysisPipelineParams) {
    const {
        messagesRef, updateMessages, activeConversation, activeConversationId,
        providerConfigs, selectedChatModel, memoryConfig, getActiveBot, onBotReply,
        loggedTrades, currentHybridData, isGlobalMemoryEnabled, isStrategiesEnabled,
        isAnalysisInProgress, setIsAnalysisInProgress, toast, confirmDialog,
    } = params;

    const runs = useConversationRuns(activeConversationId, setIsAnalysisInProgress);
    const { isPaused, pause } = useRateLimitPause();
    /** The conversation whose note is being written. */
    const [savingNoteIn, setSavingNoteIn] = useState<string | null>(null);
    const sendRef = useRef<typeof handleSendMessage>(undefined);

    // Changes with what it uses, on purpose: the offline queue then tries again (`useOfflineQueueReplay`).
    const handleSendMessage = useCallback(async (
        prompt: string,
        images: ImageMetadata[] = [],
        /** For the model only. The chat shows just the prompt. */
        hiddenContext?: string,
        options: SendOptions = {},
    ): Promise<ChatRunOutcome> => {
        const waiting = holdUntilOpen('chat', prompt,
            () => (sendRef.current ?? handleSendMessage)(prompt, images, hiddenContext, options));
        if (waiting) return waiting;

        const text = withSkillNames(prompt);
        if (isAnalysisInProgress || runs.isRunning(activeConversationId)) {
            if (text.trim()) runs.wait(activeConversationId, text);
            return { ok: true };
        }

        const followSource = options.followUpFromMessageId
            ? messagesRef.current.find(m => m.id === options.followUpFromMessageId)
            : undefined;
        const charts = followSource ? [] : images;
        const savingNote = savingNoteIn !== null && savingNoteIn === activeConversationId;
        if (savingNote || isPaused || (!text.trim() && charts.length === 0)) return { ok: false };

        const question = buildUserMessage(text, charts, followSource);
        const readyModels = readyProviderModels(providerConfigs);
        if (readyModels.length === 0) {
            // In the chat and not as a toast, because a toast disappears.
            updateMessages(prev => [...prev, question, {
                id: `blocked-${Date.now()}`,
                role: MessageRole.AI,
                text: NO_PROVIDER,
                createdAt: new Date().toISOString(),
            }], activeConversationId);
            return { ok: false };
        }

        if (isNotebookQuickSaveRequest(text)) {
            await runNotebookQuickSave(text, {
                provider: memoryConfig || readyModels[0].config,
                setSaving: saving => setSavingNoteIn(saving ? activeConversationId : null),
                messagesRef, updateMessages, activeConversationId,
            });
            // Also when it failed: the chat already says so.
            return { ok: true };
        }

        const symbol = extractSymbolFromPrompt(text) ?? options.symbol ?? null;
        if (charts.length === 0 && !symbol) {
            toast.warning('Tip: include a coin', 'For a full analysis add a symbol like BTC, SOL or ETH — e.g. “analyze BTC”.');
        }
        return answerQuestion({
            runs,
            run: runs.start(activeConversationId),
            question, hiddenContext, symbol, options, readyModels, updateMessages, onBotReply,
            history: messagesRef.current,
            threadSummary: activeConversation?.threadSummary,
            answerer: pickAnswerer(providerConfigs, selectedChatModel, getActiveBot?.() ?? null, readyModels[0]),
            configs: providerConfigs,
            marketData: reusableMarketData(currentHybridData, symbol),
            trades: loggedTrades,
            memoryEnabled: isGlobalMemoryEnabled && !isConversationMemoryOff(activeConversationId),
            memoryWindowTokens: memoryConfig?.contextWindowTokens,
            strategiesEnabled: isStrategiesEnabled,
            pauseSending: pause,
        });
    }, [
        runs, isPaused, pause, savingNoteIn, isAnalysisInProgress, messagesRef, updateMessages, activeConversation,
        activeConversationId, providerConfigs, selectedChatModel, memoryConfig, getActiveBot, onBotReply, loggedTrades,
        currentHybridData, isGlobalMemoryEnabled, isStrategiesEnabled, toast,
    ]);
    sendRef.current = handleSendMessage;
    useSendWaiting(runs, activeConversationId, isAnalysisInProgress, text => void handleSendMessage(text));

    /** Clears the conversation on screen, or another one without opening it. */
    const handleClearChat = async (conversationId?: string): Promise<void> => {
        const ok = await confirmDialog({ title: 'Clear chat?', message: 'Clear current chat messages?', destructive: true });
        if (ok) updateMessages(() => [], conversationId ?? null);
    };

    // The dock asks for this when the trader takes back a `/compact`.
    const { activeIdRef } = runs;
    useEffect(() => {
        const restore = (event: Event): void => {
            const detail = (event as CustomEvent<{ targetId?: string; messages?: Message[] }>).detail;
            const messages = detail?.messages;
            const targetId = detail?.targetId || activeIdRef.current;
            if (Array.isArray(messages) && targetId) updateMessages(() => messages, targetId);
        };
        window.addEventListener('august:undo-compact', restore);
        return () => window.removeEventListener('august:undo-compact', restore);
    }, [updateMessages, activeIdRef]);

    return { handleSendMessage, handleCancelAnalysis: runs.cancel, handleClearChat };
}
