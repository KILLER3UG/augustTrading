import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Conversation } from '../types';
import type { SettingsTab } from '../components/settings/settingsSections';
import * as chatStore from '../services/trade/chatStore';
import { buildCommandBarItems, DEFAULT_COMMAND_BAR_TIMEFRAMES, type CommandBarItem } from '../utils/commandBarCore';
import { cycleTranscriptViewMode, getHarnessSettings, saveHarnessSettings } from '../utils/harnessSettings';
import { getWorkspaceLayout, toggleWorkspaceLayoutPersisted } from '../utils/workspaceLayout';
import { FALLBACK_SYMBOLS } from './useSymbolUniverse';

export interface CommandBarInput {
    conversationHistory: Conversation[];
    handleLoadConversation: (id: string) => void;
    /** Filled by App during render once `startDeskChat` exists. */
    startDeskChatRef: { current: () => void };
    setSettingsSection: (section: SettingsTab) => void;
    setIsSettingsMenuVisible: (visible: boolean) => void;
}

/**
 * ─── The unified Ctrl+K command bar (v1.8.1) ─────────────────────────────
 * One chord opens one unified palette — the old "Ctrl K = New chat" behavior
 * lives on as the New Chat command INSIDE the bar. Data lives in
 * `utils/commandBarCore` (list + ranking); execution stays here, beside every
 * command's target. Session-scoped state (symbol, interval, plan mode) routes
 * through chatStore — the ONE writer TradeView follows — and TradeView-local
 * chart focus rides its own `august:toggle-chart-focus` event, the same
 * pattern as the rail's `august:open-search`. Lifted out of `App` (O-105).
 */
export function useCommandBar({
    conversationHistory, handleLoadConversation, startDeskChatRef, setSettingsSection, setIsSettingsMenuVisible,
}: CommandBarInput) {
    const [isCommandBarOpen, setIsCommandBarOpen] = useState(false);

    // Ctrl/Cmd+K is THE command bar chord.
    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
            if (e.key !== 'k' && e.key !== 'K') return;
            e.preventDefault();
            setIsCommandBarOpen(true);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, []);

    const commandBarItems = useMemo(() => buildCommandBarItems({
        transcriptMode: getHarnessSettings().transcriptViewMode,
        chatLayout: getWorkspaceLayout() === 'chat',
        symbols: FALLBACK_SYMBOLS.map(s => s.symbol),
        timeframes: DEFAULT_COMMAND_BAR_TIMEFRAMES,
        // Two kinds of rows sit behind a desk session: sessions bound to a
        // persisted conversation (switch those through the conversation id)
        // and desk-only sessions (switch through the session id). Dedupe AFTER
        // the id resolution — one conversation can back several sessions — and
        // keep the most recent row per id (the list is already recency-sorted).
        conversations: chatStore.getSnapshot().sessions
            .slice()
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map(s => ({ id: s.conversationId ?? s.id, title: s.title }))
            .filter((c, i, all) => all.findIndex(x => x.id === c.id) === i)
            .slice(0, 6),
        // Rebuilt when the bar opens (and while it stays open on store ticks),
        // so the ON/OFF and Desk/Chat details read the live snapshot.
    }), [isCommandBarOpen]);

    const executeCommandBarItem = useCallback((item: CommandBarItem): void => {
        if (item.id.startsWith('symbol:')) {
            chatStore.setActiveSymbol(item.id.slice('symbol:'.length));
            return;
        }
        if (item.id.startsWith('timeframe:')) {
            const tf = item.id.slice('timeframe:'.length);
            const sid = chatStore.getActiveId();
            if (sid) chatStore.mutate(sid, s => ({ ...s, interval: tf }));
            return;
        }
        if (item.id.startsWith('conversation:')) {
            const id = item.id.slice('conversation:'.length);
            // Two homes, one command: a persisted conversation loads through
            // App's loader; a desk-only session has no conversation row, so it
            // switches through the store the dock follows.
            if (conversationHistory.some(c => c.id === id)) {
                void handleLoadConversation(id);
            } else {
                chatStore.setActiveId(id);
            }
            return;
        }
        switch (item.id) {
            case 'new-chat':
                startDeskChatRef.current();
                return;
            case 'cycle-transcript-mode':
                saveHarnessSettings({
                    transcriptViewMode: cycleTranscriptViewMode(getHarnessSettings().transcriptViewMode),
                });
                return;
            case 'toggle-chart-focus':
                window.dispatchEvent(new CustomEvent('august:toggle-chart-focus'));
                return;
            case 'switch-layout':
                toggleWorkspaceLayoutPersisted();
                return;
            case 'run-compact':
            case 'run-dream':
            case 'run-context':
            case 'run-doctor':
                window.dispatchEvent(new CustomEvent('august:run-slash', {
                    detail: { command: `/${item.id.slice('run-'.length)}` },
                }));
                return;
            case 'settings-models':
                setSettingsSection('models');
                setIsSettingsMenuVisible(true);
                return;
            case 'settings-data':
                setSettingsSection('actions');
                setIsSettingsMenuVisible(true);
                return;
            default:
                return;
        }
    }, [handleLoadConversation, conversationHistory, setSettingsSection, setIsSettingsMenuVisible, startDeskChatRef]);

    const closeCommandBar = useCallback(() => setIsCommandBarOpen(false), []);
    return { isCommandBarOpen, closeCommandBar, commandBarItems, executeCommandBarItem };
}
