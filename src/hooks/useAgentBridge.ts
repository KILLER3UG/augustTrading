import { useEffect, type RefObject } from 'react';
import type { Conversation, LoggedTrade } from '../types';
import { setSavedChatsSource } from '../services/trade/savedChats';
import { setAppSettingsSource, type AppSettings } from '../services/infrastructure/agentSettingsHost';

/**
 * Agent access (desktop): answer external agents' requests with the desk's
 * own executor. A no-op in the browser build and while access is off (main
 * has no endpoint then, so nothing is ever forwarded). Lifted out of `App`
 * (O-105) unchanged.
 *
 * The cleanup stops only what THIS effect started. A cleanup with its own
 * import() raced StrictMode's mount → cleanup → mount: its stop could land
 * after the remount's start and drop the only listener, so main never heard
 * `agent-bridge:ready` and every agent call answered "not ready".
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
