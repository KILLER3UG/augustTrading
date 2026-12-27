import { useCallback, useEffect, useRef } from 'react';
import { createNewConversation, isEmptyConversation, isThrowawayConversation } from '../utils/conversationUtils';
import { resetStableSystemPrompt, surfacePrefixKey } from '../services/trade/systemPrefixCore';
import type { ConfirmOptions } from '../components/shared/ConfirmDialog';
import type { Conversation, Message } from '../types';

interface UseConversationHousekeepingArgs {
    conversationHistory: Conversation[];
    setConversationHistory: React.Dispatch<React.SetStateAction<Conversation[]>>;
    activeConversation: Conversation | undefined;
    activeConversationId: string | null;
    setActiveConversationId: React.Dispatch<React.SetStateAction<string | null>>;
    updateMessages: (updater: (prev: Message[]) => Message[], conversationId?: string) => void;
    /** Stops the run of this conversation. Without an id it stops the active one's, and runs of another trader. */
    handleCancelAnalysis: (conversationId?: string) => void;
    /** Is the conversation also empty in the dock? */
    isConversationBlank?: (conv: Conversation) => boolean;
    /** Called by Ctrl/Cmd+N, so that the dock follows too. */
    onNewConversationShortcut?: () => void;
    confirmDialog: (opts: ConfirmOptions) => Promise<boolean>;
    toast: { success: (title: string, message?: string) => void };
}

interface UseConversationHousekeepingResult {
    handleClearAllConversations: () => Promise<void>;
    handleNewConversation: () => string;
    handleLoadConversation: (id: string) => void;
    handleDeleteConversations: (ids: string[]) => void;
    handleDeleteConversationFromSidebar: (id: string) => Promise<void>;
    handleDeleteSelectedConversations: (ids: string[]) => Promise<boolean>;
    handleEditUserMessage: (messageId: string, text: string) => void;
}

/** Creates, opens and deletes conversations, and changes a sent message. Also Ctrl/Cmd+N. */
export const useConversationHousekeeping = (args: UseConversationHousekeepingArgs): UseConversationHousekeepingResult => {
    const {
        conversationHistory, setConversationHistory,
        activeConversation, activeConversationId, setActiveConversationId,
        updateMessages, handleCancelAnalysis,
        isConversationBlank, onNewConversationShortcut,
        confirmDialog, toast,
    } = args;

    // Once, when the conversations are first loaded: removes those that are empty or have only a prompt and an error.
    // The active and the newest one stay. One with a real answer is never removed.
    const pruneRef = useRef(false);
    useEffect(() => {
        if (pruneRef.current || conversationHistory.length === 0) return;
        pruneRef.current = true;
        setConversationHistory(prev => {
            const throwaways = prev.filter(isThrowawayConversation);
            if (throwaways.length <= 1) return prev;
            const newest = [...throwaways].sort((a, b) => b.timestamp - a.timestamp)[0];
            const keep = new Set<string>([activeConversationId ?? '', newest.id].filter(Boolean));
            const kept = prev.filter(c => !isThrowawayConversation(c) || keep.has(c.id));
            return kept.length === prev.length ? prev : kept;
        });
    }, [conversationHistory.length, activeConversationId]);

    const handleClearAllConversations = async () => {
        const prevHistory = conversationHistory;
        const prevActiveId = activeConversationId;
        const ok = await confirmDialog({
            title: 'Clear all conversation history?',
            message: `This will remove ${conversationHistory.length} conversation(s). You can undo this for 5 seconds.`,
            confirmLabel: 'Clear All',
            destructive: true,
            onUndo: () => {
                setConversationHistory(prevHistory);
                setActiveConversationId(prevActiveId);
                toast.success('Conversations restored');
            },
        });
        if (ok) {
            // Every run is stopped, not only the visible one.
            for (const c of conversationHistory) handleCancelAnalysis(c.id);
            const newConv = createNewConversation();
            setConversationHistory([newConv]);
            setActiveConversationId(newConv.id);
        }
    };

    // A new conversation. An empty one is used again.
    const handleNewConversation = useCallback((): string => {
        // This doesn't stop a run in the old conversation; its answer still goes there.
        const blankCheck = isConversationBlank ?? isEmptyConversation;
        const active = conversationHistory.find(c => c.id === activeConversationId);
        const reusable = (active && blankCheck(active))
            ? active
            : conversationHistory.find(c => c.id !== activeConversationId && blankCheck(c)) ?? null;
        if (reusable) {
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
    }, [conversationHistory, activeConversationId, activeConversation, isConversationBlank, setConversationHistory, setActiveConversationId]);

    // Ctrl/Cmd+N. "/" belongs to AgentsView.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
                e.preventDefault();
                if (onNewConversationShortcut) onNewConversationShortcut();
                else handleNewConversation();
            }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [handleNewConversation, onNewConversationShortcut]);

    /** Opens a conversation. A run in another one goes on, and its answer goes there. */
    const handleLoadConversation = useCallback((id: string) => {
        if (id !== activeConversationId) {
            setActiveConversationId(id);
        }
    }, [activeConversationId, setActiveConversationId]);

    const handleDeleteConversations = (ids: string[]) => {
        // From the same list that is stored, so that the next active one really exists.
        const remaining = conversationHistory.filter(c => !ids.includes(c.id));
        setConversationHistory(remaining);
        // Only the runs of the deleted conversations are stopped.
        for (const id of ids) {
            handleCancelAnalysis(id);
            resetStableSystemPrompt(surfacePrefixKey(id));
        }
        if (activeConversationId && ids.includes(activeConversationId)) {
            if (remaining.length > 0) {
                setActiveConversationId(remaining[0].id);
            } else {
                // Not through handleNewConversation: it still sees the old list and could bring the deleted one back.
                const newConv = createNewConversation();
                setConversationHistory([newConv]);
                setActiveConversationId(newConv.id);
            }
        }
    };

    // Sidebar delete: confirm + undo (5s grace) before removing a session.
    const handleDeleteConversationFromSidebar = async (id: string) => {
        const ok = await confirmDialog({
            title: 'Delete session?',
            message: 'This conversation and its messages will be removed. Logged trades are kept.',
            confirmLabel: 'Delete',
        });
        if (ok) handleDeleteConversations([id]);
    };

    const handleDeleteSelectedConversations = async (ids: string[]): Promise<boolean> => {
        if (ids.length === 0) return false;
        const ok = await confirmDialog({
            title: `Delete ${ids.length} session${ids.length === 1 ? '' : 's'}?`,
            message: `This will remove ${ids.length} selected conversation${ids.length === 1 ? '' : 's'} and their messages. Logged trades are kept.`,
            confirmLabel: 'Delete selected',
            destructive: true,
        });
        if (!ok) return false;
        handleDeleteConversations(ids);
        return true;
    };

    // Edit a sent user message's text in place (persisted to history).
    const handleEditUserMessage = useCallback((messageId: string, text: string) => {
        updateMessages(prev => prev.map(m => m.id === messageId ? { ...m, text } : m));
    }, [updateMessages]);

    return {
        handleClearAllConversations,
        handleNewConversation,
        handleLoadConversation,
        handleDeleteConversations,
        handleDeleteConversationFromSidebar,
        handleDeleteSelectedConversations,
        handleEditUserMessage,
    };
};
