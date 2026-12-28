import { useCallback, useEffect, useState } from 'react';
import type { AgentScope } from '../../../services/infrastructure/agentBridgeCore';
import {
    agentBridgeAvailable, configureAgentBridge, connectAgentClient, detectAgentClients,
    getAgentAutostart, getAgentBridgeStatus, setAgentAutostart,
    type AgentAutostart, type AgentBridgeStatus, type DetectedAgentClient,
} from '../../../services/infrastructure/agentBridgeService';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The local connection for agents, its start at login, and the agent programs on this computer. */
export function useAgentAccess() {
    const available = agentBridgeAvailable();
    /** Null until it is known. */
    const [status, setStatus] = useState<AgentBridgeStatus | null>(null);
    const [autostart, setAutostart] = useState<AgentAutostart | null>(null);
    const [autostartError, setAutostartError] = useState<string | null>(null);
    const [detectedClients, setDetectedClients] = useState<DetectedAgentClient[]>([]);
    const [isSaving, setIsSaving] = useState(false);
    const [connectingId, setConnectingId] = useState<string | null>(null);
    const [connectNotice, setConnectNotice] = useState<{ ok: boolean; text: string } | null>(null);

    // Finding the programs is only a help, so a failure is not shown.
    const refreshClients = useCallback(
        (): Promise<void> => detectAgentClients().then(setDetectedClients).catch(() => undefined),
        [],
    );

    useEffect(() => {
        if (!available) return undefined;
        let alive = true;
        void getAgentBridgeStatus().then((s) => { if (alive) setStatus(s); });
        void getAgentAutostart().then((a) => { if (alive) setAutostart(a); }).catch(() => undefined);
        void detectAgentClients().then((list) => { if (alive) setDetectedClients(list); }).catch(() => undefined);
        return () => { alive = false; };
    }, [available]);

    const configure = async (change: { enabled?: boolean; scope?: AgentScope; rotate?: boolean }): Promise<void> => {
        setIsSaving(true);
        try {
            const next = await configureAgentBridge(change);
            if (next) setStatus(next);
        } finally {
            setIsSaving(false);
        }
    };

    const saveAutostart = async (enabled: boolean): Promise<void> => {
        setIsSaving(true);
        setAutostartError(null);
        try {
            const next = await setAgentAutostart(enabled);
            if (next) setAutostart(next);
        } catch (e) {
            setAutostartError(messageOf(e));
        } finally {
            setIsSaving(false);
        }
    };

    /** Writes August into the settings of an agent program, and turns the connection on. True when it was written. */
    const connect = async (clientId: string): Promise<boolean> => {
        setConnectingId(clientId);
        setConnectNotice(null);
        try {
            const result = await connectAgentClient(clientId);
            if (!result) {
                setConnectNotice({ ok: false, text: 'One-click connect requires the native desktop build.' });
                return false;
            }
            const next = await getAgentBridgeStatus();
            if (next) setStatus(next);
            await refreshClients();
            setConnectNotice({
                ok: result.ok && result.bridgeListening !== false,
                text: `${result.message}${result.backupPath ? ' (backup saved)' : ''}`,
            });
            return true;
        } catch (e) {
            setConnectNotice({ ok: false, text: messageOf(e) });
            void getAgentBridgeStatus().then((s) => { if (s) setStatus(s); }).catch(() => undefined);
            void refreshClients();
            return false;
        } finally {
            setConnectingId(null);
        }
    };

    return {
        available, status, autostart, autostartError, detectedClients, connectingId, connectNotice,
        busy: isSaving || connectingId !== null,
        configure, saveAutostart, connect,
    };
}
