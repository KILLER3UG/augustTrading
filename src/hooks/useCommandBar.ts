import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Conversation } from '../types';
import type { SettingsTab } from '../components/settings/settingsSections';
import * as chatStore from '../services/trade/chatStore';
import { buildCommandBarItems, DEFAULT_COMMAND_BAR_TIMEFRAMES, type CommandBarItem } from '../utils/commandBarCore';
import { cycleTranscriptViewMode, getHarnessSettings, saveHarnessSettings } from '../utils/harnessSettings';
import { getWorkspaceLayout, toggleWorkspaceLayoutPersisted } from '../utils/workspaceLayout';
import { FALLBACK_SYMBOLS } from './useSymbolUniverse';

interface CommandBarInput {
    conversationHistory: Conversation[];
    handleLoadConversation: (id: string) => void;
    /** Filled by App during render once `startDeskChat` exists. */
    startDeskChatRef: { current: () => void };
    setSettingsSection: (section: SettingsTab) => void;
    setIsSettingsMenuVisible: (visible: boolean) => void;
}

/**
 * The command bar on Ctrl+K. `utils/commandBarCore` has the list and the search; what a command does is here. Coin,
 * timeframe and plan mode go through chatStore, and the larger chart through the event `august:toggle-chart-focus`.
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
        // A session with a stored conversation goes by the conversation's id, others by their own. Several can belong
        // to one conversation, so keep the newest of each.
        conversations: chatStore.getSnapshot().sessions
            .slice()
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map(s => ({ id: s.conversationId ?? s.id, title: s.title }))
            .filter((c, i, all) => all.findIndex(x => x.id === c.id) === i)
            .slice(0, 6),
        // Built anew when the bar opens, so that it shows the current states.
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
            // The same two kinds: a stored conversation is loaded by the app, others by the store of the dock.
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
