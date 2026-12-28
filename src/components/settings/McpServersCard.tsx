import React, { useState } from 'react';
import { toneClass } from '../../utils/runStatus';
import McpServerForm from './mcpServers/McpServerForm';
import McpServerRow from './mcpServers/McpServerRow';
import { draftOf, emptyDraft, type ServerDraft } from './mcpServers/serverDraft';
import { PRIMARY, QUIET } from './mcpServers/styles';
import { useMcpServers } from './mcpServers/useMcpServers';

/** The outside MCP servers whose tools August can use. */
export const McpServersCard: React.FC = () => {
    const mcp = useMcpServers();
    const { available, servers, loading, busy, note } = mcp;
    const [draft, setDraft] = useState<ServerDraft | null>(null);

    const edit = (next: ServerDraft): void => {
        setDraft(next);
        mcp.clearNote();
    };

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
                <span className="rounded-control border border-hairline bg-surface-page px-2 py-1 font-figure text-ui-2xs tabular-nums text-zinc-400">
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
                            onClick={() => edit(emptyDraft())}
                        >
                            Add server
                        </button>
                        <button type="button" className={QUIET} disabled={busy || loading} onClick={mcp.refresh}>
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
                        {servers.map(server => (
                            <McpServerRow
                                key={server.id}
                                server={server}
                                status={mcp.statusOf(server.id)}
                                busy={busy}
                                onToggle={() => mcp.toggle(server)}
                                onEdit={() => edit(draftOf(server))}
                                onRemove={() => mcp.remove(server)}
                            />
                        ))}
                    </div>

                    {draft && (
                        <McpServerForm
                            draft={draft}
                            busy={busy}
                            onChange={setDraft}
                            onSave={() => mcp.save(draft, () => setDraft(null))}
                            onCancel={() => setDraft(null)}
                        />
                    )}
                </>
            )}
        </section>
    );
};

export default McpServersCard;
