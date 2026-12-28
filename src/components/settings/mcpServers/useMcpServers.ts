import { useCallback, useEffect, useState } from 'react';
import {
    getMcpStatus,
    isMcpAvailable,
    listMcpServers,
    refreshMcpServers,
    saveMcpServers,
} from '../../../services/infrastructure/mcpClientService';
import type { McpServerConfig, McpServerStatus } from '../../../utils/mcpClientCore';
import { configOf, type ServerDraft } from './serverDraft';

const load = async (): Promise<[McpServerConfig[], McpServerStatus[]]> => {
    await refreshMcpServers();
    return Promise.all([listMcpServers(), getMcpStatus()]);
};

/** The saved MCP servers with their connection. The desktop app runs them; this only edits the list. */
export function useMcpServers() {
    const available = isMcpAvailable();
    const [servers, setServers] = useState<McpServerConfig[]>([]);
    const [statuses, setStatuses] = useState<McpServerStatus[]>([]);
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState(false);
    /** Why the last action failed. */
    const [note, setNote] = useState('');

    const show = ([list, connections]: [McpServerConfig[], McpServerStatus[]]): void => {
        setServers(list);
        setStatuses(connections);
    };

    const refresh = useCallback(async (): Promise<void> => {
        if (!available) return;
        setLoading(true);
        setNote('');
        try {
            show(await load());
        } catch {
            setNote('The MCP servers could not be listed.');
        } finally {
            setLoading(false);
        }
    }, [available]);

    useEffect(() => {
        let alive = true;
        if (!available) return;
        void (async () => {
            setLoading(true);
            try {
                const loaded = await load();
                if (alive) show(loaded);
            } finally {
                if (alive) setLoading(false);
            }
        })();
        return () => { alive = false; };
    }, [available]);

    /** Save a new list. `onSaved` runs before the list is read again. */
    const saveList = async (next: McpServerConfig[], failed: string, onSaved?: () => void): Promise<void> => {
        setBusy(true);
        try {
            const saved = await saveMcpServers(next);
            if (!saved.ok) {
                setNote(saved.error || failed);
                return;
            }
            onSaved?.();
            await refresh();
        } finally {
            setBusy(false);
        }
    };

    const save = async (draft: ServerDraft, onSaved: () => void): Promise<void> => {
        const existing = draft.id ? servers.find(s => s.id === draft.id) : undefined;
        const checked = configOf(draft, existing);
        if (!checked.ok) {
            setNote(checked.error);
            return;
        }
        const next = existing
            ? servers.map(s => (s.id === existing.id ? checked.config : s))
            : [...servers, checked.config];
        await saveList(next, 'The server could not be saved.', onSaved);
    };

    const remove = (server: McpServerConfig): Promise<void> =>
        saveList(servers.filter(s => s.id !== server.id), 'The server could not be removed.');

    const toggle = (server: McpServerConfig): Promise<void> => saveList(
        servers.map(s => (s.id === server.id ? { ...s, enabled: !s.enabled } : s)),
        'The server could not be updated.',
    );

    return {
        available, servers, loading, busy, note,
        clearNote: () => setNote(''),
        statusOf: (id: string) => statuses.find(s => s.id === id),
        refresh, save, remove, toggle,
    };
}
