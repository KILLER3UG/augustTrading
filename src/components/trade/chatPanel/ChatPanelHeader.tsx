/** The chat panel's title row, with the past conversations list. */

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useEscapeClose } from '../../../hooks/useEscapeClose';
import { isEditableKeyboardTarget } from '../../../services/trade/chartDeckCore';
import type { ChatSession } from '../../../services/trade/chatSessionTypes';
import * as chatStore from '../../../services/trade/chatStore';
import {
    createNavHistory,
    pushNavHistory,
    stepNavBack,
    stepNavForward,
    type NavHistoryState,
} from '../../../services/trade/toolVisualCore';
import type { ProviderConfig } from '../../../types/provider';
import {
    cycleTranscriptViewMode,
    getHarnessSettings,
    saveHarnessSettings,
    subscribeHarnessSettings,
} from '../../../utils/harnessSettings';
import { ArrowLeft, ArrowRight, ChevronDown, History, MoreHorizontal, Plus, X } from '../../shared/Icons';
import { LoadingFallback } from '../../shared/LoadingFallback';
import ChatHistoryPalette from '../panels/ChatHistoryPalette';
import ChatPanelMenu, { type ChatPanelMenuActions } from './ChatPanelMenu';

const AutonomyControl = React.lazy(() => import('../panels/AutonomyDrawer').then(m => ({ default: m.AutonomyControl })));

/** Back and forward through the chats opened in this panel. */
const useSessionNavigation = (activeId: string, sessions: ChatSession[]) => {
    const [navHistory, setNavHistory] = useState<NavHistoryState>(() => createNavHistory(activeId));
    const navSteppingRef = useRef(false);
    useEffect(() => {
        if (!activeId) return;
        if (navSteppingRef.current) {
            navSteppingRef.current = false;
            return;
        }
        setNavHistory(prev => pushNavHistory(prev, activeId));
    }, [activeId]);
    const canNavBack = navHistory.index > 0;
    const canNavForward = navHistory.index >= 0 && navHistory.index < navHistory.stack.length - 1;
    const handleNavBack = useCallback((): void => {
        setNavHistory(prev => {
            const { next, targetId } = stepNavBack(prev);
            if (targetId && sessions.some(s => s.id === targetId)) {
                navSteppingRef.current = true;
                chatStore.setActiveId(targetId);
            }
            return next;
        });
    }, [sessions]);
    const handleNavForward = useCallback((): void => {
        setNavHistory(prev => {
            const { next, targetId } = stepNavForward(prev);
            if (targetId && sessions.some(s => s.id === targetId)) {
                navSteppingRef.current = true;
                chatStore.setActiveId(targetId);
            }
            return next;
        });
    }, [sessions]);
    return { canNavBack, canNavForward, handleNavBack, handleNavForward };
};

/** Normal, Audit or Calm. Ctrl+O steps through them. */
const useTranscriptViewMode = () => {
    const { transcriptViewMode } = useSyncExternalStore(
        subscribeHarnessSettings,
        getHarnessSettings,
        getHarnessSettings,
    );
    const cycleViewMode = useCallback((): void => {
        const current = getHarnessSettings().transcriptViewMode;
        saveHarnessSettings({ transcriptViewMode: cycleTranscriptViewMode(current) });
    }, []);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent): void => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
            if (e.key.toLowerCase() !== 'o') return;
            const target = e.target as HTMLElement | null;
            if (isEditableKeyboardTarget(target?.tagName, target?.isContentEditable)) return;
            e.preventDefault();
            cycleViewMode();
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [cycleViewMode]);
    return { transcriptViewMode, cycleViewMode };
};

interface ChatPanelHeaderProps extends ChatPanelMenuActions {
    activeId: string;
    providers: ProviderConfig[];
    leadingChrome?: React.ReactNode;
    onNewSession: (kind: 'solo' | 'panel') => void;
    onRemoveSession: (id: string) => void;
    onToggleCollapsed?: () => void;
}

const ChatPanelHeader: React.FC<ChatPanelHeaderProps> = props => {
    const { activeId, activeSession, sessions, isChatFocus, providers, leadingChrome, onNewSession, onRemoveSession, onToggleCollapsed } = props;
    const [showNewMenu, setShowNewMenu] = useState(false);
    useEscapeClose(showNewMenu, () => setShowNewMenu(false));
    const [historyOpen, setHistoryOpen] = useState(false);
    const [historyQuery, setHistoryQuery] = useState('');
    const [historySel, setHistorySel] = useState(0);
    const [historyShowAll, setHistoryShowAll] = useState(false);
    const { transcriptViewMode, cycleViewMode } = useTranscriptViewMode();
    const { canNavBack, canNavForward, handleNavBack, handleNavForward } = useSessionNavigation(activeId, sessions);

    const closePopovers = (): void => {
        setShowNewMenu(false);
        setHistoryOpen(false);
    };
    useEffect(closePopovers, [activeId]);
    const startSession = (kind: 'solo' | 'panel'): void => {
        closePopovers();
        onNewSession(kind);
    };
    const toggleHistory = (): void => {
        setHistoryOpen(v => !v);
        setHistoryQuery('');
        setHistorySel(0);
        setHistoryShowAll(false);
    };

    // Newest first, eight until "Show more".
    const historyFiltered = [...sessions]
        .filter(s => !historyQuery.trim() || s.title.toLowerCase().includes(historyQuery.trim().toLowerCase()))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    const historyRows = historyShowAll ? historyFiltered : historyFiltered.slice(0, 8);
    const historyHidden = historyFiltered.length - historyRows.length;

    return (
        <>
            <div className={`@container flex shrink-0 items-center gap-1 ${
                isChatFocus
                    ? 'bg-transparent px-6 py-3'
                    : 'bg-transparent px-3 py-2.5'
            }`}>
                {isChatFocus && leadingChrome}
                {(isChatFocus || canNavBack || canNavForward) && (
                    <div className="flex shrink-0 items-center gap-0.5">
                        <button
                            type="button"
                            onClick={handleNavBack}
                            disabled={!canNavBack}
                            aria-label="Previous conversation"
                            title="Previous conversation"
                            data-testid="nav-history-back"
                            className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-30"
                        >
                            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                            type="button"
                            onClick={handleNavForward}
                            disabled={!canNavForward}
                            aria-label="Next conversation"
                            title="Next conversation"
                            data-testid="nav-history-forward"
                            className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-30"
                        >
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                    </div>
                )}
                <button
                    type="button"
                    onClick={toggleHistory}
                    aria-expanded={historyOpen}
                    title={`${activeSession.title} — switch conversation`}
                    className="group flex min-w-0 flex-1 items-center gap-1 rounded-control px-1.5 py-1 text-left transition-colors hover:bg-white/[0.05]"
                >
                    <span className="min-w-0 truncate text-ui-sm font-medium tracking-[-0.01em] text-zinc-100">
                        {activeSession.title}
                    </span>
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-colors group-hover:text-zinc-300" aria-hidden="true" />
                </button>
                <div className="ml-auto flex shrink-0 items-center gap-0.5">
                    <React.Suspense fallback={<LoadingFallback variant="control" />}>
                        <AutonomyControl providers={providers} />
                    </React.Suspense>
                    <button type="button" onClick={() => startSession('solo')} aria-label="New chat" title="New chat"
                        className="hit-target flex items-center justify-center rounded-control p-1.5 text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-100">
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button type="button" onClick={toggleHistory}
                        aria-label="Past conversations" aria-expanded={historyOpen} title="Past conversations"
                        className={`hit-target flex items-center justify-center rounded-control p-1.5 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 ${historyOpen ? 'bg-white/[0.07] text-zinc-100' : 'text-zinc-500'}`}>
                        <History className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <div className="relative">
                        <button type="button" onClick={() => setShowNewMenu(v => !v)} aria-label="Customization" aria-expanded={showNewMenu} title="Customization"
                            className={`hit-target flex items-center justify-center rounded-control p-1.5 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 ${showNewMenu ? 'bg-white/[0.07] text-zinc-100' : 'text-zinc-500'}`}>
                            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        {showNewMenu && (
                            <ChatPanelMenu
                                {...props}
                                transcriptViewMode={transcriptViewMode}
                                cycleViewMode={cycleViewMode}
                                onNewPanel={() => startSession('panel')}
                                onClose={() => setShowNewMenu(false)}
                            />
                        )}
                    </div>
                    {/* No handler on a small window, where this panel is the whole screen. */}
                    {onToggleCollapsed && (
                        <button type="button" onClick={onToggleCollapsed} aria-label="Collapse Chart AI" title="Collapse"
                            className="rounded-control p-1.5 text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100">
                            <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                    )}
                </div>
            </div>

            {historyOpen && (
                <ChatHistoryPalette
                    rows={historyRows}
                    hidden={historyHidden}
                    sel={historySel}
                    query={historyQuery}
                    activeId={activeId}
                    canDelete={sessions.length > 1}
                    onQueryChange={v => { setHistoryQuery(v); setHistorySel(0); }}
                    onSelChange={setHistorySel}
                    onSelect={id => { chatStore.setActiveId(id); setHistoryOpen(false); }}
                    onDelete={onRemoveSession}
                    onShowAll={() => setHistoryShowAll(true)}
                    onClose={() => setHistoryOpen(false)}
                />
            )}
        </>
    );
};

export default ChatPanelHeader;
