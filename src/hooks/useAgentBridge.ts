import { useEffect, type RefObject } from 'react';
import type { Conversation, LoggedTrade } from '../types';
import { setSavedChatsSource } from '../services/trade/savedChats';
import { setAppSettingsSource, type AppSettings } from '../services/infrastructure/agentSettingsHost';

/**
 * Answers agents that are connected to the desktop app. Only what this effect started is stopped by it. Otherwise a
 * late stop could end the next start, and agents would get "not ready" from then on.
 */
export function useAgentBridge(tradesRef: RefObject<LoggedTrade[]>, loadedRef: RefObject<boolean>, conversations: readonly Conversation[], settings: AppSettings): void {
    // The settings tools read and set what App holds, as it is on this render.
    useEffect(() => { setAppSettingsSource(() => (loadedRef.current ? settings : null)); });
    // desk_state and august_read show saved chats as the app holds them now.
    useEffect(() => { setSavedChatsSource(() => (loadedRef.current ? conversations : null)); }, [loadedRef, conversations]);
    useEffect(() => {
        let cancelled = false;
        let started: { stopAgentBridge: () => void } | null = null;
        void import('../services/infrastructure/agentBridgeService').then((m) => {
            if (cancelled) return;
            started = m;
            m.startAgentBridge(() => (loadedRef.current ? tradesRef.current : null));
        });
        return () => {
            cancelled = true;
            started?.stopAgentBridge();
        };
    }, [tradesRef, loadedRef]);
}
