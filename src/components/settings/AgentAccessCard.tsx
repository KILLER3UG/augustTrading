/**
 * Agent access — the trader's switch for the AGENT BRIDGE
 * (services/infrastructure/agentBridgeCore explains it). An agent on this
 * computer (Claude Code, Codex, Gemini CLI, any MCP client or a script) can use
 * the desk while this is on; what it may do is the scope chosen here, never
 * the agent's. Off by default; desktop only.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
    agentBridgeAvailable, configureAgentBridge, getAgentBridgeStatus, mcpCommand,
    type AgentBridgeStatus,
} from '../../services/infrastructure/agentBridgeService';
import type { AgentScope } from '../../services/infrastructure/agentBridgeCore';
import { ToggleSwitch } from '../shared/ToggleSwitch';

const SCOPES: Array<{ id: AgentScope; label: string; detail: string }> = [
    { id: 'read', label: 'Read only', detail: 'Market reads, analysis, journal and memory reads. Nothing is written, armed or emitted.' },
    { id: 'full', label: 'Full', detail: 'Also signals, memory and skill edits, standing triggers, background tasks, paper orders, trade log edits, and asking August directly.' },
];

const BUTTON = 'min-h-[28px] rounded-control border border-hairline px-3 py-1.5 text-ui-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50';

export const AgentAccessCard: React.FC = () => {
    const available = agentBridgeAvailable();
    const [status, setStatus] = useState<AgentBridgeStatus | null>(null);
    const [busy, setBusy] = useState(false);
    const [copied, setCopied] = useState<string | null>(null);

    useEffect(() => {
        if (!available) return undefined;
        let alive = true;
        void getAgentBridgeStatus().then((s) => { if (alive) setStatus(s); });
        return () => { alive = false; };
    }, [available]);

    const apply = useCallback(async (opts: { enabled?: boolean; scope?: AgentScope; rotate?: boolean }) => {
        setBusy(true);
        try {
            const next = await configureAgentBridge(opts);
            if (next) setStatus(next);
        } finally {
            setBusy(false);
        }
    }, []);

    const copy = useCallback((key: string, text: string) => {
        void navigator.clipboard?.writeText(text).then(() => {
            setCopied(key);
            setTimeout(() => setCopied(c => (c === key ? null : c)), 1500);
        });
    }, []);

    const enabled = status?.enabled ?? false;
    const scope = status?.scope ?? 'read';
    const command = status?.mcpPath ? mcpCommand(status.mcpPath) : null;
    const claudeAdd = command ? `claude mcp add august -- ${command}` : null;
    // LM Studio reads Cursor-style mcp.json: { mcpServers: { name: { command, args } } }.
    const lmStudioJson = status?.mcpPath
        ? JSON.stringify({ mcpServers: { august: { command: 'node', args: [status.mcpPath] } } }, null, 2)
        : null;

    return (
        <section className="rounded-bubble border border-hairline bg-zinc-800/40 p-4" data-testid="agent-access-card" data-settings-row>
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <h3 className="text-ui-dense font-semibold text-zinc-200">Agent access</h3>
                    <p className="mt-1 max-w-prose text-ui-xs leading-4 text-zinc-500">
                        Let an agent on this computer (Claude Code, Codex, Gemini CLI, any MCP client or a
                        script) use the desk with your notebook and live data. It connects over this machine
                        only, with a token. Every change it makes is listed in the activity feed as AGENT.
                        August places no exchange orders, whatever the access.
                    </p>
                </div>
                <ToggleSwitch
                    checked={enabled}
                    onChange={() => { void apply({ enabled: !enabled }); }}
                    label="Agent access"
                    disabled={!available || busy || !status}
                    testId="agent-access-toggle"
                />
            </div>

            {!available ? (
                <p className="mt-2 text-ui-xs leading-4 text-zinc-500" data-testid="agent-access-status" role="status">
                    Agent access needs the desktop app: this build has no local endpoint.
                </p>
            ) : (
                <>
                    <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="What agents may do">
                        {SCOPES.map(s => (
                            <button
                                key={s.id}
                                type="button"
                                aria-pressed={scope === s.id}
                                data-testid={`agent-access-scope-${s.id}`}
                                disabled={busy || !status}
                                onClick={() => { if (scope !== s.id) void apply({ scope: s.id }); }}
                                className={`${BUTTON} ${scope === s.id ? 'bg-zinc-100 text-zinc-950 border-zinc-100' : 'bg-zinc-900 text-zinc-300 hover:border-line hover:bg-zinc-800'}`}
                            >
                                {s.label}
                            </button>
                        ))}
                    </div>
                    <p className="mt-1.5 max-w-prose text-ui-xs leading-4 text-zinc-500">
                        {SCOPES.find(s => s.id === scope)?.detail}
                    </p>

                    <p className="mt-2 text-ui-xs leading-4 text-zinc-400" data-testid="agent-access-status" role="status">
                        {!status
                            ? '…'
                            : status.error
                                ? <span className="text-rose-400">{status.error}</span>
                                : !status.enabled
                                    ? 'Off: no agent can connect.'
                                    : status.listening
                                        ? `On · ${status.scope === 'full' ? 'full' : 'read-only'} access · listening on ${status.url}`
                                        : 'On, but not listening. Switch it off and on again.'}
                    </p>

                    {enabled && claudeAdd && command && (
                        <div className="mt-3 space-y-2" data-testid="agent-access-connect">
                            <p className="text-ui-xs text-zinc-500">Connect Claude Code (run once in a terminal):</p>
                            <div className="flex items-center gap-2">
                                <code className="min-w-0 flex-1 truncate rounded-control border border-hairline bg-zinc-950 px-2 py-1.5 font-mono text-ui-xs text-zinc-300" title={claudeAdd}>
                                    {claudeAdd}
                                </code>
                                <button type="button" className={`${BUTTON} shrink-0 bg-zinc-900 text-zinc-200 hover:border-line hover:bg-zinc-800`} onClick={() => copy('claude', claudeAdd)} data-testid="agent-access-copy-claude">
                                    {copied === 'claude' ? 'Copied' : 'Copy'}
                                </button>
                            </div>
                            <p className="text-ui-xs text-zinc-500">Any other MCP client: a stdio server with this command:</p>
                            <div className="flex items-center gap-2">
                                <code className="min-w-0 flex-1 truncate rounded-control border border-hairline bg-zinc-950 px-2 py-1.5 font-mono text-ui-xs text-zinc-300" title={command}>
                                    {command}
                                </code>
                                <button type="button" className={`${BUTTON} shrink-0 bg-zinc-900 text-zinc-200 hover:border-line hover:bg-zinc-800`} onClick={() => copy('mcp', command)} data-testid="agent-access-copy-mcp">
                                    {copied === 'mcp' ? 'Copied' : 'Copy'}
                                </button>
                            </div>
                            {lmStudioJson && (
                                <>
                                    <p className="text-ui-xs text-zinc-500">LM Studio (Program → Install → Edit mcp.json), so a local model can use the desk:</p>
                                    <div className="flex items-center gap-2">
                                        <code className="min-w-0 flex-1 truncate rounded-control border border-hairline bg-zinc-950 px-2 py-1.5 font-mono text-ui-xs text-zinc-300" title={lmStudioJson}>
                                            {lmStudioJson}
                                        </code>
                                        <button type="button" className={`${BUTTON} shrink-0 bg-zinc-900 text-zinc-200 hover:border-line hover:bg-zinc-800`} onClick={() => copy('lmstudio', lmStudioJson)} data-testid="agent-access-copy-lmstudio">
                                            {copied === 'lmstudio' ? 'Copied' : 'Copy'}
                                        </button>
                                    </div>
                                </>
                            )}
                            <p className="text-ui-xs leading-4 text-zinc-500">
                                From a shell: <code className="font-mono text-zinc-400">node &quot;{status?.cliPath?.replace(/\\/g, '/')}&quot; status</code>.
                                The token lives in {status?.configPath}. The MCP server and CLI read it on every call; a new token stops anything that was given the old one by hand.
                            </p>
                            <button
                                type="button"
                                disabled={busy}
                                onClick={() => { void apply({ rotate: true }); }}
                                className={`${BUTTON} bg-zinc-900 text-zinc-200 hover:border-line hover:bg-zinc-800`}
                                data-testid="agent-access-rotate"
                            >
                                New token
                            </button>
                        </div>
                    )}
                </>
            )}
        </section>
    );
};

export default AgentAccessCard;
