/**
 * Keeps the Chart AI dock and the app on the same conversation. The dock only shows the app's messages, so this hook:
 * - follows the dock when it switches to another conversation;
 * - picks the messages of the bot the dock shows;
 * - writes the dock's turns into the conversation;
 * - finds or creates the conversation for a turn without one.
 * The app itself binds the dock only through `bindDockConversation`, so that the two don't switch each other back.
 */

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import { MessageRole, type Conversation, type Message } from '../types';
import type { AgentBot } from '../services/agents/agentRoster';
import type { SoloTurnRow } from '../services/trade/chatTurnMirror';
import * as chatStore from '../services/trade/chatStore';
import { threadForProvider } from '../utils/agentThreads';
import { createNewConversation, findReusableThrowawayConversation } from '../utils/conversationUtils';

interface UseDockConversationSyncArgs {
    conversationHistory: Conversation[];
    setConversationHistory: Dispatch<SetStateAction<Conversation[]>>;
    activeConversationId: string | null;
    setActiveConversationId: (id: string | null) => void;
    activeConversation: Conversation | undefined;
    messages: Message[];
    updateMessages: (updater: (prev: Message[]) => Message[], conversationId?: string | null) => void;
    handleLoadConversation: (id: string) => void;
    bots: AgentBot[];
}

interface UseDockConversationSyncResult {
    /** The canonical rows of the bot the dock is bound to. */
    tradeBotThread: Message[];
    commitDockBotTurn: (bot: AgentBot, row: SoloTurnRow) => void;
    commitSoloChatTurn: (row: SoloTurnRow, conversationId: string) => void;
    ensureDockTurnConversation: (conversationId?: string) => string | null;
    /** Bind the dock to `conversationId` as App's own choice: recorded as
     *  already followed, then bound in the store. */
    bindDockConversation: (conversationId: string, opts?: chatStore.BindConversationOpts) => void;
}

export const useDockConversationSync = ({
    conversationHistory, setConversationHistory, activeConversationId, setActiveConversationId,
    activeConversation, messages, updateMessages, handleLoadConversation, bots,
}: UseDockConversationSyncArgs): UseDockConversationSyncResult => {
    /**
     * The conversation the dock really shows, from its own store. `tradeBotRequest` is only a request to open a bot,
     * and the app's active conversation can be another one.
     */
    const dockSnapshot = useSyncExternalStore(chatStore.subscribe, chatStore.getSnapshot, chatStore.getSnapshot);
    const dockActiveSession = useMemo(
        () => dockSnapshot.sessions.find(s => s.id === dockSnapshot.activeId),
        [dockSnapshot],
    );
    // When the dock switches to a session of another conversation, the app switches too. Otherwise the dock would show
    // the new session's entries under the old conversation's messages. A chart-only session has no conversation and
    // changes nothing.
    const lastFollowedConversationRef = useRef<string | null>(null);
    useEffect(() => {
        const bound = dockActiveSession?.conversationId ?? null;
        if (!bound || conversationHistory.length === 0) return;
        if (!conversationHistory.some(c => c.id === bound)) {
            // An orphaned/pre-seed dock binding must yield to App's loaded
            // active conversation so reloaded/seeded threads render intact.
            if (activeConversationId && conversationHistory.some(c => c.id === activeConversationId)) {
                lastFollowedConversationRef.current = activeConversationId;
                chatStore.bindConversation(activeConversationId);
            }
            return;
        }
        if (bound === lastFollowedConversationRef.current) return;
        lastFollowedConversationRef.current = bound;
        if (bound !== activeConversationId) handleLoadConversation(bound);
    }, [dockActiveSession?.conversationId, activeConversationId, conversationHistory, handleLoadConversation]);

    /**
     * The bot's messages, picked fresh whenever `messages` changes, so that a turn from the Chat page shows up in an
     * open dock.
     */
    const tradeBotThread = useMemo(() => {
        const botId = dockActiveSession?.botId;
        if (!botId) return [];
        const b = bots.find(x => x.id === botId);
        if (!b) return [];
        return threadForProvider(messages, b.providerId, b.modelId, b.id);
    }, [dockActiveSession, bots, messages]);

    /**
     * Writes a bot's turn from the dock into its conversation, first the question and then the finished answer.
     * - Both keep the dock entry's id; with a new one the exchange would show twice.
     * - `botId` and `modelsUsed` mark the pair as this bot's, and keep it out of the desk's thread.
     */
    const commitDockBotTurn = useCallback((bot: AgentBot, { id, role, text, workedMs, effort, cards }: SoloTurnRow): void => {
        const at = new Date().toISOString();
        const row: Message = role === 'user'
            ? { id, role: MessageRole.USER, text, createdAt: at }
            : {
                id,
                role: MessageRole.AI,
                text,
                createdAt: at,
                modelsUsed: { [bot.providerId]: bot.modelId },
                botId: bot.id,
                // The measured working time, so that the Chat page shows the same "Analyzed for …" also after a reload.
                // The start is counted back from it.
                ...(typeof workedMs === 'number' ? { runStats: { runId: `dock-${bot.id}-${Date.now()}`, startedAt: new Date(Date.parse(at) - workedMs).toISOString(), finishedAt: at, durationMs: workedMs, ...(effort ? { effort } : {}) } } : {}),
                ...(cards ?? {}),
            };
        // A retried question is already there.
        updateMessages(prev => (prev.some(m => m.id === id) ? prev.map(m => (m.id === id ? { ...m, ...row, createdAt: m.createdAt } : m)) : [...prev, row]), activeConversationId ?? null);
    }, [updateMessages, activeConversationId]);

    /**
     * Writes a desk turn from the dock into its conversation, under the id of the entry that is already on screen. With
     * a new id the answer would show twice. It has no `botId`: a desk answer belongs to no bot.
     */
    const commitSoloChatTurn = useCallback((
        row: SoloTurnRow,
        conversationId: string,
    ): void => {
        // When the turn was sent. This write comes a few seconds later, and the running clock would show too little.
        const at = typeof row.at === 'number' && Number.isFinite(row.at)
            ? new Date(row.at).toISOString()
            : new Date().toISOString();
        // What a desk turn sets on the message. The thinking goes under the provider's id, where the Chat page writes
        // it too.
        const live = (createdAt: string): Partial<Message> => ({
            isStreaming: !!row.streaming,
            ...(row.reasoning ? { thoughtProcesses: { [row.speakerKey ?? 'desk']: row.reasoning } } : {}),
            ...(row.tools ? { toolEvents: row.tools } : {}),
            ...(row.toolIds ? { toolIds: row.toolIds } : {}),
            ...(row.error ? { error: row.error } : {}),
            ...(typeof row.workedMs === 'number'
                ? { runStats: { runId: `desk-${row.id}`, startedAt: createdAt, finishedAt: createdAt, durationMs: row.workedMs, ...(row.effort ? { effort: row.effort } : {}) } }
                : {}),
            // Kept with the message, so that an open card is still there after a reload.
            ...(row.cards ? { ...row.cards } : {}),
        });
        updateMessages(prev => {
            const idx = prev.findIndex(m => m.id === row.id);
            if (idx < 0) {
                return [...prev, {
                    id: row.id,
                    role: row.role === 'user' ? MessageRole.USER : MessageRole.AI,
                    text: row.text,
                    createdAt: at,
                    ...(row.role === 'ai' ? live(at) : {}),
                }];
            }
            // Runs about every 200 ms, so only its own fields change. The analysis, plan id or picture come from
            // elsewhere and must stay.
            return prev.map((m, i) => (i === idx
                ? { ...m, text: row.text, ...(row.role === 'ai' ? live(m.createdAt ?? at) : {}) }
                : m));
        }, conversationId);
    }, [updateMessages]);

    /**
     * The conversation for a desk turn from the dock: the session's own if it still exists, else the unused blank one,
     * else a new one. It also becomes the app's active one.
     */
    const ensureDockTurnConversation = useCallback((conversationId?: string): string | null => {
        if (conversationId && conversationHistory.some(c => c.id === conversationId)) {
            if (conversationId !== activeConversationId) setActiveConversationId(conversationId);
            return conversationId;
        }
        // A conversation with only a prompt and an error is used again, so that a failed try doesn't leave a new row
        // each time. Ctrl+N reuses only a blank one.
        const reusable = findReusableThrowawayConversation(conversationHistory, activeConversationId);
        if (reusable && !chatStore.isConversationRunning(reusable.id)) {
            if (reusable.id !== activeConversationId) {
                setConversationHistory(prev => [
                    { ...reusable, timestamp: Date.now() },
                    ...prev.filter(c => c.id !== reusable.id),
                ]);
                setActiveConversationId(reusable.id);
            }
            return reusable.id;
        }
        const newConv = createNewConversation();
        if (activeConversation) {
            newConv.ocrModel = activeConversation.ocrModel;
            newConv.leverage = activeConversation.leverage;
        }
        setConversationHistory(prev => [newConv, ...prev]);
        setActiveConversationId(newConv.id);
        return newConv.id;
    }, [conversationHistory, activeConversationId, setActiveConversationId, activeConversation, setConversationHistory]);

    const bindDockConversation = useCallback((conversationId: string, opts?: chatStore.BindConversationOpts): void => {
        lastFollowedConversationRef.current = conversationId;
        chatStore.bindConversation(conversationId, opts);
    }, []);

    return { tradeBotThread, commitDockBotTurn, commitSoloChatTurn, ensureDockTurnConversation, bindDockConversation };
};
