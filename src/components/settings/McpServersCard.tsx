/**
 * McpServersCard — outbound MCP servers in Settings → Analysis, beside the
 * Desk Tools section. The sockets/processes live in Electron main; this card
 * only edits the saved configs and renders public status.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
    isMcpAvailable,
    listMcpServers,
    refreshMcpServers,
    saveMcpServers,
    getMcpStatus,
} from '../../services/infrastructure/mcpClientService';
import {
    mcpServerSlug,
    validateMcpServerConfig,
    type McpServerConfig,
    type McpServerStatus,
    type McpTransport,
} from '../../utils/mcpClientCore';
import { toneClass } from '../../utils/runStatus';

const BUTTON = 'min-h-[28px] rounded-control border border-hairline px-3 py-1.5 text-ui-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const QUIET = `${BUTTON} bg-surface-panel text-zinc-200 hover:border-line hover:bg-zinc-800`;
const PRIMARY = `${BUTTON} border-zinc-100 bg-zinc-100 text-zinc-950 hover:bg-white`;
const FIELD = 'w-full rounded-control border border-hairline bg-surface-page px-2.5 py-1.5 text-ui-xs text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-400';

interface Draft {
    id?: string;
    name: string;
    transport: McpTransport;
    command: string;
    args: string;
    env: string;
    url: string;
    token: string;
    allowWrites: boolean;
    enabled: boolean;
}

const emptyDraft = (): Draft => ({
    name: '',
    transport: 'stdio',
    command: '',
    args: '',
    env: '',
    url: '',
    token: '',
    allowWrites: false,
    enabled: true,
});

const parsePairs = (text: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        const at = line.indexOf('=');
        if (at <= 0) continue;
        const key = line.slice(0, at).trim();
        const value = line.slice(at + 1).trim();
        if (key && value) out[key] = value;
    }
    return out;
};

const statusTone = (status?: McpServerStatus): string => {
    if (!status) return 'bg-zinc-600';
    if (status.status === 'connected') return toneClass('positive', 'dot');
    if (status.status === 'error') return toneClass('negative', 'dot');
    if (status.status === 'connecting') return 'bg-zinc-400';
    return 'bg-zinc-600';
};

const statusWord = (status?: McpServerStatus): string => {
    if (!status) return 'not connected';
    if (status.status === 'connected') return `${status.toolCount} tool${status.toolCount === 1 ? '' : 's'}`;
    if (status.status === 'error') return 'error';
    if (status.status === 'connecting') return 'connecting';
    return 'offline';
};

export const McpServersCard: React.FC = () => {
    const available = isMcpAvailable();
    const [servers, setServers] = useState<McpServerConfig[]>([]);
    const [statuses, setStatuses] = useState<McpServerStatus[]>([]);
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState('');
    const [draft, setDraft] = useState<Draft | null>(null);

    const statusById = useMemo(() => new Map(statuses.map(s => [s.id, s])), [statuses]);

    const refresh = useCallback(async () => {
        if (!available) return;
        setLoading(true);
        setNote('');
        try {
            await refreshMcpServers();
            const [list, nextStatuses] = await Promise.all([listMcpServers(), getMcpStatus()]);
            setServers(list);
            setStatuses(nextStatuses);
        } catch {
            setNote('The MCP servers could not be listed.');
        } finally {
            setLoading(false);
        }
    }, [available]);

    useEffect(() => {
        let alive = true;
        if (!available) return () => { alive = false; };
        void (async () => {
            setLoading(true);
            try {
                await refreshMcpServers();
                const [list, nextStatuses] = await Promise.all([listMcpServers(), getMcpStatus()]);
                if (alive) { setServers(list); setStatuses(nextStatuses); }
            } finally {
                if (alive) setLoading(false);
            }
        })();
        return () => { alive = false; };
    }, [available]);

    const openEdit = (server: McpServerConfig) => {
        setDraft({
            id: server.id,
            name: server.name,
            transport: server.transport,
            command: server.command ?? '',
            args: (server.args ?? []).join(' '),
            env: '',
            url: server.url ?? '',
            token: '',
            allowWrites: server.allowWrites,
            enabled: server.enabled,
        });
        setNote('');
    };

    const save = useCallback(async () => {
        if (!draft) return;
        const existing = draft.id ? servers.find(s => s.id === draft.id) : undefined;
        const id = draft.id || `mcp-${mcpServerSlug(draft.name)}-${Date.now().toString(36).slice(-4)}`;
        const env = draft.env.trim() ? parsePairs(draft.env) : existing?.env;
        const token = draft.token.trim();
        const headers = token
            ? { ...(existing?.headers ?? {}), Authorization: `Bearer ${token}` }
            : existing?.headers;
        const checked = validateMcpServerConfig({
            id,
            name: draft.name,
            transport: draft.transport,
            ...(draft.transport === 'stdio' ? {
                command: draft.command,
                args: draft.args.split(/\s+/).filter(Boolean),
                env,
            } : {
                url: draft.url,
                headers,
            }),
            allowWrites: draft.allowWrites,
            enabled: draft.enabled,
        });
        if (!checked.ok) {
            setNote(checked.error);
            return;
        }
        setBusy(true);
        try {
            const next = existing
                ? servers.map(s => (s.id === existing.id ? checked.config : s))
                : [...servers, checked.config];
            const saved = await saveMcpServers(next);
            if (!saved.ok) {
                setNote(saved.error || 'The server could not be saved.');
                return;
            }
            setDraft(null);
            await refresh();
        } finally {
            setBusy(false);
        }
    }, [draft, servers, refresh]);

    const remove = useCallback(async (server: McpServerConfig) => {
        setBusy(true);
        try {
            const saved = await saveMcpServers(servers.filter(s => s.id !== server.id));
            if (!saved.ok) setNote(saved.error || 'The server could not be removed.');
            else await refresh();
        } finally {
            setBusy(false);
        }
    }, [servers, refresh]);

    const toggle = useCallback(async (server: McpServerConfig) => {
        setBusy(true);
        try {
            const saved = await saveMcpServers(servers.map(s => (
                s.id === server.id ? { ...s, enabled: !s.enabled } : s
            )));
            if (!saved.ok) setNote(saved.error || 'The server could not be updated.');
            else await refresh();
        } finally {
            setBusy(false);
        }
    }, [servers, refresh]);

    return (
        <section
            className="rounded-lg border border-hairline bg-surface-panel/50 p-4"
            data-testid="mcp-servers-card"
            data-settings-row
        >
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <h3 className="text-ui-dense font-semibold text-zinc-200">MCP servers</h3>
                    <p className="mt-1 max-w-prose text-ui-xs leading-4 text-zinc-500">
                        Outbound tools from external MCP servers. They are loaded only through
                        <span className="font-mono"> load_tools</span>, never on Turn 1, and their output is fenced as untrusted data.
                    </p>
                </div>
                <span className="rounded-control border border-hairline bg-surface-page px-2 py-1 font-mono text-ui-2xs tabular-nums text-zinc-400">
                    {servers.length} server{servers.length === 1 ? '' : 's'}
                </span>
            </div>

            {!available ? (
                <p className="mt-3 text-ui-xs leading-4 text-zinc-500" role="status" data-testid="mcp-desktop-only">
                    External MCP servers require the August Desktop app.
                </p>
            ) : (
                <>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            className={PRIMARY}
                            data-testid="mcp-add-server"
                            disabled={busy}
                            onClick={() => { setDraft(emptyDraft()); setNote(''); }}
                        >
                            Add server
                        </button>
                        <button type="button" className={QUIET} disabled={busy || loading} onClick={() => { void refresh(); }}>
                            {loading ? 'Refreshing…' : 'Reconnect / refresh'}
                        </button>
                    </div>

                    {note && <p className={`mt-2 text-ui-xs leading-4 ${toneClass('negative', 'text')}`} role="status">{note}</p>}

                    <div className="mt-3 divide-y divide-hairline rounded-control border border-hairline">
                        {servers.length === 0 && (
                            <p className="px-3 py-3 text-ui-xs text-zinc-500">
                                No servers configured. Add a local stdio command or an HTTP <span className="font-mono">/mcp</span> URL.
                            </p>
                        )}
                        {servers.map(server => {
                            const status = statusById.get(server.id);
                            return (
                                <div
                                    key={server.id}
                                    className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5"
                                    data-testid={`mcp-server-row-${server.id}`}
                                >
                                    <span className={`h-2 w-2 shrink-0 rounded-full ${statusTone(status)}`} aria-hidden="true" />
                                    <div className="min-w-0 flex-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="truncate text-ui-sm font-medium text-zinc-200">{server.name}</span>
                                            <span className="rounded-control border border-hairline bg-surface-page px-1.5 py-0.5 font-mono text-ui-2xs uppercase tracking-wider text-zinc-500">
                                                {server.transport === 'http' ? 'HTTP' : 'stdio'}
                                            </span>
                                            <span className={`rounded-control border border-hairline px-1.5 py-0.5 font-mono text-ui-2xs ${server.allowWrites ? toneClass('negative', 'text') : 'text-zinc-500'}`}>
                                                {server.allowWrites ? 'Writes allowed' : 'Read-only'}
                                            </span>
                                        </div>
                                        <p className="mt-0.5 truncate font-mono text-ui-2xs text-zinc-600">
                                            {statusWord(status)} · {server.transport === 'http' ? server.url : server.command}
                                        </p>
                                    </div>
                                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                                        <button
                                            type="button"
                                            className={`${QUIET} min-h-[26px] px-2 py-1`}
                                            disabled={busy}
                                            aria-pressed={server.enabled}
                                            onClick={() => { void toggle(server); }}
                                        >
                                            {server.enabled ? 'Disable' : 'Enable'}
                                        </button>
                                        <button type="button" className={`${QUIET} min-h-[26px] px-2 py-1`} disabled={busy} onClick={() => openEdit(server)}>
                                            Edit
                                        </button>
                                        <button
                                            type="button"
                                            className={`${QUIET} min-h-[26px] px-2 py-1 ${toneClass('negative', 'text')}`}
                                            disabled={busy}
                                            onClick={() => { void remove(server); }}
                                        >
                                            Delete
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    {draft && (
                        <div className="mt-3 rounded-control border border-hairline bg-surface-page/60 p-3" data-testid="mcp-server-form">
                            <div className="grid gap-2 sm:grid-cols-2">
                                <label className="text-ui-2xs uppercase tracking-wider text-zinc-500">
                                    Name
                                    <input
                                        className={`${FIELD} mt-1`}
                                        value={draft.name}
                                        onChange={e => setDraft({ ...draft, name: e.target.value })}
                                        placeholder="Local files"
                                    />
                                </label>
                                <label className="text-ui-2xs uppercase tracking-wider text-zinc-500">
                                    Transport
                                    <select
                                        className={`${FIELD} mt-1`}
                                        value={draft.transport}
                                        onChange={e => setDraft({ ...draft, transport: e.target.value as McpTransport })}
                                    >
                                        <option value="stdio">stdio</option>
                                        <option value="http">HTTP /mcp</option>
                                    </select>
                                </label>
                            </div>

                            {draft.transport === 'stdio' ? (
                                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                                    <label className="text-ui-2xs uppercase tracking-wider text-zinc-500">
                                        Command
                                        <input
                                            className={`${FIELD} mt-1`}
                                            value={draft.command}
                                            onChange={e => setDraft({ ...draft, command: e.target.value })}
                                            placeholder="node"
                                        />
                                    </label>
                                    <label className="text-ui-2xs uppercase tracking-wider text-zinc-500">
                                        Arguments
                                        <input
                                            className={`${FIELD} mt-1`}
                                            value={draft.args}
                                            onChange={e => setDraft({ ...draft, args: e.target.value })}
                                            placeholder="/path/to/server.js"
                                        />
                                    </label>
                                </div>
                            ) : (
                                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                                    <label className="text-ui-2xs uppercase tracking-wider text-zinc-500">
                                        URL
                                        <input
                                            className={`${FIELD} mt-1`}
                                            value={draft.url}
                                            onChange={e => setDraft({ ...draft, url: e.target.value })}
                                            placeholder="https://host/mcp"
                                        />
                                    </label>
                                    <label className="text-ui-2xs uppercase tracking-wider text-zinc-500">
                                        Bearer token
                                        <input
                                            className={`${FIELD} mt-1`}
                                            type="password"
                                            value={draft.token}
                                            onChange={e => setDraft({ ...draft, token: e.target.value })}
                                            placeholder="leave blank to keep"
                                        />
                                    </label>
                                </div>
                            )}

                            {draft.transport === 'stdio' && (
                                <label className="mt-2 block text-ui-2xs uppercase tracking-wider text-zinc-500">
                                    Env (KEY=value per line, stdio)
                                    <textarea
                                        className={`${FIELD} mt-1 min-h-[48px] font-mono`}
                                        value={draft.env}
                                        onChange={e => setDraft({ ...draft, env: e.target.value })}
                                        placeholder={draft.id ? 'API_KEY=… (leave blank to keep)' : 'API_KEY=…'}
                                    />
                                </label>
                            )}

                            <label className="mt-2 flex min-h-[28px] items-center gap-2 text-ui-xs text-zinc-300">
                                <input
                                    type="checkbox"
                                    checked={draft.allowWrites}
                                    onChange={e => setDraft({ ...draft, allowWrites: e.target.checked })}
                                />
                                Allow write operations (blocked in Plan Mode)
                            </label>

                            <div className="mt-3 flex flex-wrap items-center gap-2">
                                <button type="button" className={PRIMARY} disabled={busy} onClick={() => { void save(); }}>
                                    {draft.id ? 'Save changes' : 'Add server'}
                                </button>
                                <button type="button" className={QUIET} disabled={busy} onClick={() => setDraft(null)}>
                                    Cancel
                                </button>
                                <span className="text-ui-2xs text-zinc-600">Secrets are encrypted at rest; backups redact them.</span>
                            </div>
                        </div>
                    )}
                </>
            )}
        </section>
    );
};

export default McpServersCard;
