import { useEffect, useRef } from 'react';
import * as chatStore from '../../../services/trade/chatStore';
import type { ChatSession } from '../../../services/trade/chatSessionTypes';
import type { HarnessSignal } from '../../../services/trade/chatStoreTypes';
import * as watchService from '../../../services/trade/watchService';

interface HarnessWakeInputs {
    busy: boolean;
    signals: HarnessSignal[];
    sessions: ChatSession[];
    activeId: string;
    runHarnessTurn: (text: string, fullAnalysis?: boolean) => Promise<void>;
}

/** Turns a price alert or a finished watch into a message in the chat it belongs to, once that chat is idle. */
export const useHarnessWakes = ({ busy, signals, sessions, activeId, runHarnessTurn }: HarnessWakeInputs): void => {
    // Signals wait while a group room is open, because it does not show these messages. That is logged once,
    // not on every store change.
    const heldNoticeRef = useRef<string | null>(null);
    useEffect(() => {
        // Finished watches join the same queue.
        if (!busy) watchService.drainIdleSentinelNotices(true, activeId);
        if (busy || signals.length === 0) { heldNoticeRef.current = null; return; }
        const session = sessions.find(s => s.id === activeId) ?? sessions[0];
        if (session && session.kind !== 'solo' && session.kind !== 'panel') {
            if (heldNoticeRef.current !== session.id) {
                heldNoticeRef.current = session.id;
                console.info(`[Chart AI] holding ${signals.length} harness signal(s): the active session is a ${session.kind}, not a chat — it will drain when a chat session is selected.`);
            }
            return;
        }
        heldNoticeRef.current = null;
        // Each signal goes to the chat that set the watch. If only another chat has one, switch to it, and this
        // effect runs again there.
        const forActive = chatStore.takeHarnessSignals(activeId);
        if (forActive.length > 0) {
            void runHarnessTurn(forActive.map(s => s.text).join('\n\n'), forActive.some(s => s.fullAnalysis));
            return;
        }
        const owned = signals.find(s => s.sid && sessions.some(x => x.id === s.sid && (x.kind === 'solo' || x.kind === 'panel')));
        if (owned?.sid && owned.sid !== activeId) {
            chatStore.setActiveId(owned.sid);
            return; // this effect re-runs with the owning session active
        }
        // Signals that belong to no chat are answered here.
        const unbound = chatStore.takeHarnessSignals('unbound');
        if (unbound.length > 0) void runHarnessTurn(unbound.map(s => s.text).join('\n\n'));
    }, [busy, signals, runHarnessTurn, activeId, sessions]);
};
