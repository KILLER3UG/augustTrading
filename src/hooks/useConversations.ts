import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Conversation, Message, MessageRole } from '../types';
import { messageTraceText } from '../utils/traceText';
import { MANUAL_TITLE_MAX_CHARS } from '../utils/conversationTitle';
import { generateSessionTitle, modelTitleMayReplace } from '../services/trade/sessionTitle';
import { resetStableSystemPrompt, surfacePrefixKey } from '../services/trade/systemPrefixCore';
import {
    activeIndex,
    hasVersions,
    mergeParked,
    parkById,
    popParked,
    unparkById,
    pushEdit,
    splitAt,
    stepIndex,
    versionCount,
    type PromptEdit,
    type TurnSnapshot,
} from '../utils/messageVersions';

// Messages per conversation have no limit: the owner wants everything kept. Only the storage itself can run full, and
// then the failed save is reported (getNotebookWriteFailure).

/** A name the trader types: spaces are tidied, and very long text is cut. */

type ConversationRenameApplier = (id: string, title: string) => void;

/** Set while the conversations are loaded. The menu of a row only gets the list to read, so it renames through this. */
let applyConversationRename: ConversationRenameApplier | null = null;

/** Renames a conversation. After that no model replaces the name. Does nothing while no conversations are loaded. */
export const renameConversationRow = (id: string, title: string): void => {
    applyConversationRename?.(id, title);
};

export function useConversations() {
    // Master state for all conversation data.
    const [conversationHistory, setConversationHistory] = useState<Conversation[]>([]);
    const [activeConversationId, setActiveConversationId] = useState<string | null>(null);

    // Derived state for the active conversation.
    const activeConversation = useMemo(() =>
        conversationHistory.find(c => c.id === activeConversationId),
        [conversationHistory, activeConversationId]);

    const messages = activeConversation?.messages || [];

    // The newest messages for code that waits for something. It is set during render, because an effect would be one
    // step late.
    const messagesRef = useRef<Message[]>([]);
    messagesRef.current = messages;

    // Per-conversation selections. Provider enable/disable + per-provider model
    // selection now live in ProviderConfig (global, via useProviderConfigs).
    // The conversation only tracks the moderator provider/model and the vision model.
    const selectedOcrModel = activeConversation?.ocrModel || '';
    const moderatorProviderId = activeConversation?.moderatorProviderId || '';
    const moderatorModel = activeConversation?.moderatorModel || '';

    const updateMessages = useCallback((updater: (prevMessages: Message[]) => Message[], conversationId: string | null = activeConversationId) => {
        setConversationHistory(prevHistory => {
            return prevHistory.map(conv => {
                if (conv.id === conversationId) {
                    // Every turn the updater returns is kept. The trim that used
                    // to live here evicted the trader's own history; see the
                    // note at the top of this file.
                    return { ...conv, messages: updater(conv.messages) };
                }
                return conv;
            });
        });
    }, [activeConversationId]);

    const updateActiveConversation = useCallback((updater: (conv: Conversation) => Conversation) => {
        setConversationHistory(prev => prev.map(c =>
            c.id === activeConversationId ? updater(c) : c
        ));
    }, [activeConversationId]);

    /* Names. Without a stored one, `conversationTitle` uses the first question. A model may name a thread once; a
       name from the trader always wins. */

    // Bound while the store is mounted; `renameConversationRow` is how the
    // shared row menu reaches it.
    useEffect(() => {
        applyConversationRename = (id, title) => {
            const clean = title.replace(/\s+/g, ' ').trim().slice(0, MANUAL_TITLE_MAX_CHARS);
            if (!clean) return;
            setConversationHistory(prev => prev.map(c => (
                c.id === id ? { ...c, title: clean, titleSource: 'user' as const } : c
            )));
        };
        return () => { applyConversationRename = null; };
    }, []);

    /** Sets the model's name only while the row still has the first question as its name. */
    const applyModelTitle = useCallback((conversationId: string, title: string): void => {
        setConversationHistory(prev => prev.map(c => (
            c.id === conversationId && modelTitleMayReplace(c.titleSource)
                ? { ...c, title, titleSource: 'model' as const }
                : c
        )));
    }, []);

    /** One attempt per conversation per mount. A provider that cannot answer
     *  must not be re-asked after every later turn. */
    const titledConversations = useRef<Set<string>>(new Set());

    /** Conversations whose last row this mount has SEEN streaming. A title is
     *  generated only for a turn that settled HERE; without this, opening the
     *  app would spend one background call per legacy thread at once. */
    const sawStreaming = useRef<Set<string>>(new Set());

    /** The SETTLE boundary, cheap to compare: a turn finishing flips the last
     *  row's `isStreaming`, a new row changes the length. Streaming text churn
     *  changes neither, so the effect below does not run per token. */
    const settleSignature = useMemo(
        () => conversationHistory.map(c => (
            `${c.id}:${c.messages.length}:${c.messages[c.messages.length - 1]?.isStreaming ? 'live' : 'idle'}:${c.titleSource ?? ''}`
        )).join('|'),
        [conversationHistory],
    );

    // After the FIRST exchange settles, ask the background model for a name.
    // Fire-and-forget: the promise is never awaited and a null/throw leaves
    // the first-message fallback exactly as it was.
    useEffect(() => {
        for (const conv of conversationHistory) {
            if (conv.messages[conv.messages.length - 1]?.isStreaming) sawStreaming.current.add(conv.id);
        }
        for (const conv of conversationHistory) {
            if (!sawStreaming.current.has(conv.id)) continue;
            // Never while an answer is running.
            if (conv.messages[conv.messages.length - 1]?.isStreaming) continue;
            if (!modelTitleMayReplace(conv.titleSource)) continue;
            if (titledConversations.current.has(conv.id)) continue;
            const questionAt = conv.messages.findIndex(m => m.role === MessageRole.USER && (m.text || '').trim());
            if (questionAt < 0) continue;
            const answer = conv.messages.slice(questionAt + 1).find(m => (
                m.role === MessageRole.AI && !m.isStreaming && (m.text || '').trim().length > 0
            ))?.text;
            if (!answer) continue;
            titledConversations.current.add(conv.id);
            void generateSessionTitle({ question: conv.messages[questionAt].text, answer })
                .then(title => { if (title) applyModelTitle(conv.id, title); })
                .catch(() => { /* the first-message fallback stays */ });
        }
    }, [settleSignature, applyModelTitle]);

    /** Store the silent compaction digest. Keyed by id, not by "active": the
     *  summary finishes on an idle callback and the trader may well have
     *  switched conversations by then. */
    const setThreadSummary = useCallback((conversationId: string, threadSummary: string) => {
        setConversationHistory(prev => prev.map(c =>
            c.id === conversationId ? { ...c, threadSummary } : c
        ));
    }, []);

    const handleSetVisionModel = (modelId: string) => updateActiveConversation(c => ({ ...c, ocrModel: modelId }));
    const handleSetSelectedOcrModel = (id: string) => updateActiveConversation(c => ({ ...c, ocrModel: id }));

    /* Going back, and versions of a turn. This belongs here and not in a page: the Chat page and the dock show the
       same conversation, and one would undo the other's change. The list work is in utils/messageVersions.ts. */

    /** A message's live fields, as one generation. */
    const snapshot = (m: Message): TurnSnapshot => ({
        text: m.text ?? '',
        reasoning: messageTraceText(m),
        processes: m.thoughtProcesses,
        tools: m.toolEvents ?? [],
        toolIds: m.toolIds ?? [],
        actions: m.toolActions ?? [],
        workedMs: typeof m.runStats?.durationMs === 'number' ? m.runStats.durationMs : undefined,
        effort: m.runStats?.effort,
        error: m.error,
        at: Number.isFinite(Date.parse(m.createdAt)) ? Date.parse(m.createdAt) : Date.now(),
    });

    /** Makes a version the visible one. Answer, thinking and tools change together, so they always belong to each other. */
    const withSnapshot = (m: Message, snap: TurnSnapshot): Message => ({
        ...m,
        text: snap.text,
        thoughtProcesses: snap.processes,
        toolEvents: snap.tools.length ? snap.tools : undefined,
        toolIds: snap.toolIds.length ? snap.toolIds : undefined,
        toolActions: snap.actions?.length ? snap.actions : undefined,
        error: snap.error,
        // The run ledger is the pipeline's own record; only the two numbers a
        // generation actually changes are rewritten, and a row that never had
        // one stays without one rather than gaining a fabricated stub.
        runStats: m.runStats
            ? { ...m.runStats, durationMs: snap.workedMs ?? m.runStats.durationMs, effort: snap.effort ?? m.runStats.effort }
            : m.runStats,
    });

    /**
     * Takes all turns after this message off the thread and keeps them. Returns how many; 0 also when the message
     * doesn't exist.
     */
    const revertToMessage = useCallback((messageId: string): number => {
        let moved = 0;
        updateActiveConversation(conv => {
            const { keep, parked } = splitAt(conv.messages, messageId);
            if (!parked) return conv;
            moved = parked.rows.length;
            return { ...conv, messages: keep, parked: [...(conv.parked ?? []), parked], threadSummary: undefined };
        });
        resetStableSystemPrompt(surfacePrefixKey(activeConversationId));
        return moved;
    }, [updateActiveConversation, activeConversationId]);

    /** Puts the last turns taken off back, except those that are already there again. Returns how many. */
    const restoreParkedTurns = useCallback((): number => {
        let back = 0;
        updateActiveConversation(conv => {
            const popped = popParked(conv.parked);
            if (!popped.rest) return conv;
            const merged = mergeParked(conv.messages, popped.rows);
            back = merged.length - conv.messages.length;
            return { ...conv, messages: merged, parked: popped.rest.length ? popped.rest : undefined };
        });
        resetStableSystemPrompt(surfacePrefixKey(activeConversationId));
        return back;
    }, [updateActiveConversation, activeConversationId]);

    /**
     * Takes off exactly the rows the dock names, because a bot's thread is only part of a conversation. Returns a
     * function that puts them back, for when the new turn never gets sent. The conversation is named, because another
     * one can be active by now.
     */
    const parkConversationRows = useCallback((conversationId: string, ids: readonly string[]): (() => void) => {
        const idSet = new Set(ids);
        if (!conversationId || idSet.size === 0) return () => {};
        let prevSummary: string | undefined;
        setConversationHistory(prev => prev.map(c => {
            if (c.id !== conversationId) return c;
            const { keep, parked } = parkById(c.messages, idSet);
            if (!parked) return c;
            prevSummary = c.threadSummary;
            return { ...c, messages: keep, parked: [...(c.parked ?? []), parked], threadSummary: undefined };
        }));
        resetStableSystemPrompt(surfacePrefixKey(conversationId));
        return () => {
            setConversationHistory(prev => prev.map(c => {
                if (c.id !== conversationId) return c;
                const back = unparkById(c.messages, c.parked, idSet);
                return back.live === c.messages
                    ? c
                    : { ...c, messages: back.live, parked: back.parked, ...(prevSummary !== undefined ? { threadSummary: prevSummary } : {}) };
            }));
            resetStableSystemPrompt(surfacePrefixKey(conversationId));
        };
    }, []);

    /**
     * Changes a question that was already sent. The first wording stays, and the old answer becomes a version of the
     * same row. Later turns are taken off, as with going back. Returns the old answer for the new run.
     */
    const editMessageText = useCallback((messageId: string, newText: string): {
        ok: boolean; parked: number; prior: PromptEdit[];
    } => {
        let out = { ok: false, parked: 0, prior: [] as PromptEdit[] };
        updateActiveConversation(conv => {
            const idx = conv.messages.findIndex(m => m.id === messageId);
            if (idx < 0) return conv;
            const target = conv.messages[idx];
            if (target.role !== MessageRole.USER) return conv;   // only a prompt you sent
            const trimmed = newText.trim();
            if (!trimmed || trimmed === target.text) return conv; // nothing changed, nothing recorded
            const edits = pushEdit(target.edits, target.text, Date.now());
            const { keep, parked } = splitAt(
                conv.messages.map((m, i) => (i === idx ? { ...m, edits, text: trimmed } : m)),
                messageId,
            );
            out = { ok: true, parked: parked?.rows.length ?? 0, prior: edits };
            return {
                ...conv,
                messages: keep,
                parked: parked ? [...(conv.parked ?? []), parked] : conv.parked,
                threadSummary: undefined,
            };
        });
        resetStableSystemPrompt(surfacePrefixKey(activeConversationId));
        return out;
    }, [updateActiveConversation, activeConversationId]);

    /** Step the answer shown between the versions this row holds. */
    const stepMessageGeneration = useCallback((messageId: string, delta: number): void => {
        updateMessages(prev => prev.map(m => {
            if (m.id !== messageId || !hasVersions(m)) return m;
            const to = stepIndex(m, delta);
            const count = versionCount(m);
            const gens = m.gens ?? [];
            // The newest generation is the live row itself, so the last index
            // means "exchange whatever is parked for what is showing".
            const target = to === count - 1 ? snapshot(m) : gens[to];
            if (!target) return m;
            const nextGens = to === count - 1
                ? gens
                : gens.map((g, i) => (i === to ? snapshot(m) : g));
            return withSnapshot({ ...m, gens: nextGens }, { ...target, at: target.at });
        }));
    }, [updateMessages]);

    /** Whether a row can be stepped, so the host draws a stepper only where
     *  there is a choice to make. */
    const versionInfo = useCallback((m: Message) => ({
        show: hasVersions(m),
        index: activeIndex(m),
        total: versionCount(m),
    }), []);

    return {
        conversationHistory,
        setConversationHistory,
        activeConversationId,
        setActiveConversationId,
        activeConversation,
        messages,
        messagesRef,
        updateMessages,
        updateActiveConversation,
        setThreadSummary,
        selectedOcrModel,
        moderatorProviderId,
        moderatorModel,
        handleSetVisionModel,
        handleSetSelectedOcrModel,
        revertToMessage,
        restoreParkedTurns,
        parkConversationRows,
        editMessageText,
        stepMessageGeneration,
        versionInfo,
    };
}
