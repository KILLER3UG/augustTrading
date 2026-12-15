import { useCallback, useEffect, type Dispatch, type SetStateAction } from 'react';
import type { Conversation } from '../types';
import type { AppSurface } from './useSurface';
import type { ThreadSelection } from '../utils/agentThreads';
import type { useToastActions } from '../components/shared/Toast';
import * as chatStore from '../services/trade/chatStore';
import { sessionById } from '../services/trade/sessionSearchTool';
import { OPEN_TURN_EVENT, type TurnCitation } from '../utils/turnCitation';

export interface DeskNavigationInput {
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
 * The desk's openers: open a conversation, start a chat, open a recalled turn
 * (and the `OPEN_TURN_EVENT` listener that routes to it). Every opener binds
 * the dock BEFORE it loads, so App's active conversation and the dock's active
 * session name the same conversation by construction. Lifted out of `App`
 * (O-105) unchanged.
 */
export function useDeskNavigation({
    conversationHistory, surface, setSurface, setActiveThread, bindDockConversation,
    handleLoadConversation, handleStartNewConversation, scrollToMessageRef, pendingLocateRef, toast,
}: DeskNavigationInput) {
    const selectTeamThread = useCallback(() => setActiveThread({ kind: 'team' }), [setActiveThread]);
    // The Chat surface is a CENTRED thread in the mock: its conversation column
    // starts closed and the rail's Chats icon opens it. Session state, not a
    // stored preference — the column is a peek, not a layout.
    const openDeskConversation = useCallback((id: string) => {
        // Bind BEFORE loading: the dock renders `conversationRows` (App's
        // `messages`, i.e. the active conversation) into the session bound to
        // THAT conversation. Without the bind, a rail open used to change
        // App's active conversation while the dock kept showing the PREVIOUS
        // session — the newly-opened rows stitched into the wrong transcript,
        // or invisible when the active dock session was chart-side — and the
        // next dock send silently flipped App back to the session's own
        // binding. bindConversation finds or mints the conversation's session
        // and makes it active, so App's active conversation and the dock's
        // active session name the same conversation by construction.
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
    /** Open a recalled turn where it was said: the search drawer's rows and the
     *  seat's `session_search` citations (utils/turnCitation) both land here.
     *  A desk session bound to a conversation opens through that conversation
     *  (one thread, two homes); a desk-only session opens in the dock. The
     *  scroll retries briefly because the switch renders on the next frame and
     *  the dock only knows the new rows after it. */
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
