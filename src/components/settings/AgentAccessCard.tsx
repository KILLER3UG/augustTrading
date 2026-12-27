/**
 * Agent access — the trader's switch for the AGENT BRIDGE
 * (services/infrastructure/agentBridgeCore explains it). An agent on this
 * computer (Claude Code, Codex, Gemini CLI, any MCP client or a script) can use
 * the desk while this is on; what it may do is the scope chosen here, never
 * the agent's. Off by default; desktop only.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
    agentBridgeAvailable, configureAgentBridge, connectAgentClient, detectAgentClients,
    getAgentAutostart, getAgentBridgeStatus, setAgentAutostart,
    type AgentAutostart, type AgentBridgeStatus, type DetectedAgentClient,
} from '../../services/infrastructure/agentBridgeService';
import { agentClientSetups, agentListeningLabel, type AgentClientId } from './agentClientSetups';
import type { AgentScope } from '../../services/infrastructure/agentBridgeCore';
import { DONE, TONE } from '../../utils/runStatus';
import { ToggleSwitch } from '../shared/ToggleSwitch';

import { rovingKeyDown } from '../shared/rovingKeys';
const SCOPES: Array<{ id: AgentScope; label: string; detail: string }> = [
    { id: 'read', label: 'Read only', detail: 'Market reads, analysis, journal and memory reads. Nothing is written, armed or emitted.' },
    { id: 'full', label: 'Full', detail: 'Also signals, memory and skill edits, standing triggers, background tasks, paper orders, trade log edits, August\'s settings, and asking August directly. A limit on real trades changes only when you confirm its card; your keys, order approval and this switch stay yours.' },
];

const BUTTON = 'inline-flex h-7 min-w-6 items-center rounded-control border border-hairline px-3 py-1.5 text-ui-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-50';

interface CopyRowProps {
    value: string;
    copyKey: string;
    testId: string;
    copied: string | null;
    onCopy: (key: string, text: string) => void;
}

const CopyRow: React.FC<CopyRowProps> = ({ value, copyKey, testId, copied, onCopy }) => (
    <div className="flex items-start gap-2">
        <code className="min-w-0 flex-1 whitespace-pre-wrap break-all rounded-control border border-hairline bg-surface-page px-2 py-1.5 font-mono text-ui-xs text-zinc-300" title={value}>
            {value}
        </code>
        <button type="button" className={`${BUTTON} shrink-0 bg-surface-panel text-zinc-200 hover:border-line hover:bg-zinc-800`} onClick={() => onCopy(copyKey, value)} data-testid={testId}>
            {copied === copyKey ? 'Copied' : 'Copy'}
        </button>
    </div>
);

export const AgentAccessCard: React.FC = () => {
    const available = agentBridgeAvailable();
    const [status, setStatus] = useState<AgentBridgeStatus | null>(null);
    const [busy, setBusy] = useState(false);
    const [copied, setCopied] = useState<string | null>(null);
    const [client, setClient] = useState<AgentClientId>('claude');
    const [autostart, setAutostart] = useState<AgentAutostart | null>(null);
    const [autostartError, setAutostartError] = useState<string | null>(null);
    const [detectedClients, setDetectedClients] = useState<DetectedAgentClient[]>([]);
    const [connectingId, setConnectingId] = useState<string | null>(null);
    const [connectNotice, setConnectNotice] = useState<{ ok: boolean; text: string } | null>(null);

    const refreshClients = useCallback(async () => {
        try {
            const list = await detectAgentClients();
            setDetectedClients(list);
        } catch { /* detection is best-effort on non-Tauri builds */ }
    }, []);

    useEffect(() => {
        if (!available) return undefined;
        let alive = true;
        void getAgentBridgeStatus().then((s) => { if (alive) setStatus(s); });
        void getAgentAutostart().then((a) => { if (alive) setAutostart(a); }).catch(() => undefined);
        void detectAgentClients().then((list) => { if (alive) setDetectedClients(list); }).catch(() => undefined);
        return () => { alive = false; };
    }, [available]);

    const handleOneClickConnect = useCallback(async (clientId: string) => {
        setConnectingId(clientId);
        setConnectNotice(null);
        try {
            const res = await connectAgentClient(clientId);
            if (!res) {
                setConnectNotice({ ok: false, text: 'One-click connect requires the native desktop build.' });
                return;
            }
            const nextStatus = await getAgentBridgeStatus();
            if (nextStatus) setStatus(nextStatus);
            await refreshClients();
            const bakNote = res.backupPath ? ` (backup saved)` : '';
            const listeningOk = res.bridgeListening !== false;
            setConnectNotice({ ok: res.ok && listeningOk, text: `${res.message}${bakNote}` });
            if (clientId in { claude: 1, claude_desktop: 1, antigravity: 1, codex: 1, cursor: 1, gemini: 1, lmstudio: 1 }) {
                setClient(clientId as AgentClientId);
            }
        } catch (e) {
            setConnectNotice({ ok: false, text: e instanceof Error ? e.message : String(e) });
            void getAgentBridgeStatus().then((s) => { if (s) setStatus(s); }).catch(() => undefined);
            void refreshClients();
        } finally {
            setConnectingId(null);
        }
    }, [refreshClients]);

    const toggleAutostart = useCallback(async (next: boolean) => {
        setBusy(true);
        setAutostartError(null);
        try {
            const a = await setAgentAutostart(next);
            if (a) setAutostart(a);
        } catch (e) {
            setAutostartError(e instanceof Error ? e.message : String(e));
        } finally {
            setBusy(false);
        }
    }, []);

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
    const setups = agentClientSetups({ mcpPath: status?.mcpPath ?? null, cliPath: status?.cliPath ?? null });
    const activeSetup = setups.find(c => c.id === client) ?? setups[0];
    const listening = agentListeningLabel(status?.url ?? null);

    return (
        <section className="rounded-lg border border-hairline bg-surface-panel/50 p-4" data-testid="agent-access-card" data-settings-row>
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
                    disabled={!available || busy || connectingId !== null || !status}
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
                                disabled={busy || connectingId !== null || !status}
                                onClick={() => { if (scope !== s.id) void apply({ scope: s.id }); }}
                                className={`${BUTTON} ${scope === s.id ? 'bg-zinc-100 text-zinc-950 border-zinc-100' : 'bg-surface-panel text-zinc-300 hover:border-line hover:bg-zinc-800'}`}
                            >
                                {s.label}
                            </button>
                        ))}
                    </div>
                    <p className="mt-1.5 max-w-prose text-ui-xs leading-4 text-zinc-500">
                        {SCOPES.find(s => s.id === scope)?.detail}
                    </p>

                    {autostart && (
                        <div className="mt-3 flex items-start justify-between gap-3" data-testid="agent-autostart-row">
                            <div className="min-w-0">
                                <p className="text-ui-xs font-semibold text-zinc-300">Start at login</p>
                                <p className="mt-0.5 max-w-prose text-ui-xs leading-4 text-zinc-500" role="status" data-testid="agent-autostart-status">
                                    {autostartError
                                        ?? (autostart.supported
                                            ? 'August starts hidden in the tray when you sign in to Windows, so agents keep the desk after a restart.'
                                            : 'Available in the installed app: a dev build never registers itself to start at login.')}
                                </p>
                            </div>
                            <ToggleSwitch
                                checked={autostart.enabled}
                                onChange={() => { void toggleAutostart(!autostart.enabled); }}
                                label="Start at login"
                                disabled={!autostart.supported || busy || connectingId !== null}
                                testId="agent-autostart-toggle"
                            />
                        </div>
                    )}

                    <p className="mt-2 text-ui-xs leading-4 text-zinc-400" data-testid="agent-access-status" role="status">
                        {!status
                            ? '…'
                            : status.error
                                ? <span className={TONE.negative.text}>{status.error}</span>
                                : !status.enabled
                                    ? 'Off: click Connect on any AI client below to start MCP automatically.'
                                    : status.listening
                                        ? `${listening ?? `Listening · ${status.url}`} · ${status.scope === 'full' ? 'full' : 'read-only'} access`
                                        : 'On, but not listening. Switch it off and on again.'}
                    </p>

                    {detectedClients.length > 0 && (
                        <div className="mt-3 space-y-2 rounded-control border border-hairline bg-surface-page/70 p-2.5" data-testid="agent-mcp-hub">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-ui-xs font-semibold text-zinc-200">One-click MCP connect</span>
                                <span className="text-ui-2xs text-zinc-500">Starts bridge &amp; merges safely with .bak backup</span>
                            </div>
                            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                                {detectedClients.map(dc => {
                                    const isConnecting = connectingId === dc.id;
                                    return (
                                        <div
                                            key={dc.id}
                                            data-testid={`agent-hub-client-${dc.id}`}
                                            className="flex items-center justify-between gap-2 rounded-control border border-hairline bg-surface-panel/60 px-2.5 py-1.5"
                                        >
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5">
                                                    <span className="truncate text-ui-xs font-medium text-zinc-200">{dc.label}</span>
                                                    {dc.connected ? (
                                                        <span className={`rounded-badge px-1.5 py-0.5 text-ui-2xs font-medium ${DONE.surface} ${DONE.softText}`}>
                                                            Connected
                                                        </span>
                                                    ) : dc.installed ? (
                                                        <span className="rounded-badge bg-zinc-800 px-1.5 py-0.5 text-ui-2xs text-zinc-300">
                                                            Detected
                                                        </span>
                                                    ) : null}
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                disabled={busy || connectingId !== null || !status}
                                                onClick={() => { void handleOneClickConnect(dc.id); }}
                                                data-testid={`agent-hub-connect-${dc.id}`}
                                                className={`${BUTTON} shrink-0 ${dc.connected ? 'bg-surface-panel text-zinc-300 hover:bg-zinc-800' : 'border-zinc-100 bg-zinc-100 text-zinc-950 hover:bg-white'}`}
                                            >
                                                {isConnecting ? 'Connecting…' : dc.connected ? (enabled ? 'Reconnect' : 'Start & Reconnect') : enabled ? 'Connect' : 'Start & Connect'}
                                            </button>
                                        </div>
                                    );
                                })}
                            </div>
                            {connectNotice && (
                                <p
                                    role="status"
                                    data-testid="agent-hub-notice"
                                    className={`text-ui-xs leading-4 ${connectNotice.ok ? DONE.softText : TONE.negative.text}`}
                                >
                                    {connectNotice.text}
                                </p>
                            )}
                        </div>
                    )}

                    {enabled && activeSetup && (
                        <div className="mt-3 space-y-2" data-testid="agent-access-connect">
                            <div className="flex flex-wrap gap-1" role="tablist" onKeyDown={rovingKeyDown({ role: 'tab', activate: true })} aria-label="Connect a client">
                                {setups.map(c => (
                                    <button
                                        key={c.id}
                                        type="button"
                                        role="tab"
                                        aria-selected={activeSetup.id === c.id} tabIndex={(activeSetup.id === c.id) ? 0 : -1}
                                        data-testid={`agent-access-client-${c.id}`}
                                        onClick={() => setClient(c.id)}
                                        className={`inline-flex h-6 min-w-6 items-center rounded-badge px-2 text-ui-xs transition-colors ${activeSetup.id === c.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'}`}
                                    >
                                        {c.label}
                                    </button>
                                ))}
                            </div>
                            <div role="tabpanel" className="space-y-2" data-testid={`agent-access-panel-${activeSetup.id}`}>
                                {activeSetup.rows.map(row => (
                                    <React.Fragment key={row.key}>
                                        <p className="text-ui-xs text-zinc-500">{row.hint}</p>
                                        <CopyRow value={row.value} copyKey={row.key} testId={`agent-access-copy-${row.key}`} copied={copied} onCopy={copy} />
                                    </React.Fragment>
                                ))}
                            </div>
                            <p className="text-ui-xs leading-4 text-zinc-500">
                                The token lives in {status?.configPath}. The MCP server and CLI read it on every call; a new token stops anything that was given the old one by hand.
                            </p>
                            <button
                                type="button"
                                disabled={busy || connectingId !== null}
                                onClick={() => { void apply({ rotate: true }); }}
                                className={`${BUTTON} bg-surface-panel text-zinc-200 hover:border-line hover:bg-zinc-800`}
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
