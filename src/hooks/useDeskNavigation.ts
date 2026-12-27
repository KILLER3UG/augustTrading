import { useCallback, useEffect, type Dispatch, type SetStateAction } from 'react';
import type { Conversation } from '../types';
import type { AppSurface } from './useSurface';
import type { ThreadSelection } from '../utils/agentThreads';
import type { useToastActions } from '../components/shared/Toast';
import * as chatStore from '../services/trade/chatStore';
import { sessionById } from '../services/trade/sessionSearchTool';
import { OPEN_TURN_EVENT, type TurnCitation } from '../utils/turnCitation';

interface DeskNavigationInput {
    conversationHistory: Conversation[];
    surface: AppSurface;
    setSurface: (s: AppSurface) => void;
    setActiveThread: Dispatch<SetStateAction<ThreadSelection>>;
    bindDockConversation: (conversationId: string, opts?: chatStore.BindConversationOpts) => void;
    handleLoadConversation: (id: string) => void;
    handleStartNewConversation: () => string;
    scrollToMessageRef: { current: ((messageId: string) => boolean) | null };
    pendingLocateRef: { current: string | null };
    toast: ReturnType<typeof useToastActions>;
}

/**
 * Opens a conversation, a new chat or an old message. Always connect the dock first and load second, or page and dock
 * would show different conversations.
 */
export function useDeskNavigation({
    conversationHistory, surface, setSurface, setActiveThread, bindDockConversation,
    handleLoadConversation, handleStartNewConversation, scrollToMessageRef, pendingLocateRef, toast,
}: DeskNavigationInput) {
    const selectTeamThread = useCallback(() => setActiveThread({ kind: 'team' }), [setActiveThread]);
    // The list of conversations starts closed on the chat page. Not stored.
    const openDeskConversation = useCallback((id: string) => {
        // First connect, then load. Otherwise the messages would appear in the session that was open before, and the
        // next message would switch the page back.
        bindDockConversation(id);
        handleLoadConversation(id);
        selectTeamThread();
        if (surface !== 'trade' && surface !== 'agents') setSurface('agents');
    }, [bindDockConversation, handleLoadConversation, selectTeamThread, surface, setSurface]);
    const startDeskChat = useCallback((opts?: chatStore.BindConversationOpts) => {
        const newId = handleStartNewConversation();
        bindDockConversation(newId, opts);
        selectTeamThread();
        if (surface !== 'trade' && surface !== 'agents') setSurface('agents');
    }, [bindDockConversation, handleStartNewConversation, selectTeamThread, surface, setSurface]);
    /**
     * Opens a message where it was written, from the search or from a link in an answer. The dock shows it only a
     * moment later, so scrolling is tried several times.
     */
    const openSessionTurn = useCallback((c: TurnCitation): void => {
        const desk = c.surface === 'desk' ? sessionById(c.sessionId) : null;
        const conversationId = c.surface === 'chat' ? c.sessionId : desk?.conversationId;
        if (conversationId && conversationHistory.some(conv => conv.id === conversationId)) {
            openDeskConversation(conversationId);
        } else if (desk) {
            chatStore.setActiveId(desk.id);
            if (surface !== 'trade' && surface !== 'agents') setSurface('agents');
        } else {
            toast.warning('Chat not found', 'That chat was deleted or trimmed, so the cited turn cannot be opened.');
            return;
        }
        const turnId = c.turnId;
        if (!turnId) return;
        let tries = 0;
        const attempt = (): void => {
            const scroll = scrollToMessageRef.current;
            if (scroll?.(turnId)) return;
            tries += 1;
            if (tries < 12) { window.setTimeout(attempt, 80); return; }
            // No dock mounted yet: park it, the dock replays it on register.
            if (!scroll) pendingLocateRef.current = turnId;
        };
        window.setTimeout(attempt, 0);
    }, [conversationHistory, openDeskConversation, surface, setSurface, toast, scrollToMessageRef, pendingLocateRef]);
    useEffect(() => {
        const onOpenTurn = (e: Event): void => {
            const detail = (e as CustomEvent<TurnCitation>).detail;
            if (detail && typeof detail.sessionId === 'string') openSessionTurn(detail);
        };
        window.addEventListener(OPEN_TURN_EVENT, onOpenTurn);
        return () => window.removeEventListener(OPEN_TURN_EVENT, onOpenTurn);
    }, [openSessionTurn]);
    const startDockNewChat = useCallback((opts?: chatStore.BindConversationOpts) => {
        startDeskChat(opts);
    }, [startDeskChat]);

    return { openDeskConversation, startDeskChat, openSessionTurn, startDockNewChat };
}
