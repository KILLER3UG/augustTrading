/**
 * The switch that lets agents on this computer, such as Claude Code or Codex, use August, and how much they may do. Off
 * by default; only in the desktop app. See services/infrastructure/agentBridgeCore.
 */
import React, { useState } from 'react';
import type { AgentScope } from '../../services/infrastructure/agentBridgeCore';
import type { AgentBridgeStatus } from '../../services/infrastructure/agentBridgeService';
import { TONE } from '../../utils/runStatus';
import { ToggleSwitch } from '../shared/ToggleSwitch';
import ConnectHub from './agentAccess/ConnectHub';
import ManualSetup from './agentAccess/ManualSetup';
import { BUTTON } from './agentAccess/button';
import { useAgentAccess } from './agentAccess/useAgentAccess';
import { agentListeningLabel, type AgentClientId } from './agentClientSetups';

const SCOPES: Array<{ id: AgentScope; label: string; detail: string }> = [
    { id: 'read', label: 'Read only', detail: 'Market reads, analysis, journal and memory reads. Nothing is written, armed or emitted.' },
    { id: 'full', label: 'Full', detail: 'Also signals, memory and skill edits, standing triggers, background tasks, paper orders, trade log edits, August\'s settings, and asking August directly. A limit on real trades changes only when you confirm its card; your keys, order approval and this switch stay yours.' },
];

/** The programs with a page of their own in the manual setup. */
const CLIENTS_WITH_SETUP: readonly string[] = ['claude', 'claude_desktop', 'antigravity', 'codex', 'cursor', 'gemini', 'lmstudio'] satisfies AgentClientId[];

const statusLine = (status: AgentBridgeStatus | null): React.ReactNode => {
    if (!status) return '…';
    if (status.error) return <span className={TONE.negative.text}>{status.error}</span>;
    if (!status.enabled) return 'Off: click Connect on any AI client below to start MCP automatically.';
    if (!status.listening) return 'On, but not listening. Switch it off and on again.';
    const address = agentListeningLabel(status.url ?? null) ?? `Listening · ${status.url}`;
    return `${address} · ${status.scope === 'full' ? 'full' : 'read-only'} access`;
};

export const AgentAccessCard: React.FC = () => {
    const access = useAgentAccess();
    const { available, status, autostart, autostartError, detectedClients, busy } = access;
    const [client, setClient] = useState<AgentClientId>('claude');
    const enabled = status?.enabled ?? false;
    const scope = status?.scope ?? 'read';

    const connect = async (id: string): Promise<void> => {
        if (await access.connect(id) && CLIENTS_WITH_SETUP.includes(id)) setClient(id as AgentClientId);
    };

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
                    onChange={() => { void access.configure({ enabled: !enabled }); }}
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
                                onClick={() => { if (scope !== s.id) void access.configure({ scope: s.id }); }}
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
                                onChange={() => { void access.saveAutostart(!autostart.enabled); }}
                                label="Start at login"
                                disabled={!autostart.supported || busy}
                                testId="agent-autostart-toggle"
                            />
                        </div>
                    )}

                    <p className="mt-2 text-ui-xs leading-4 text-zinc-400" data-testid="agent-access-status" role="status">
                        {statusLine(status)}
                    </p>

                    {detectedClients.length > 0 && (
                        <ConnectHub
                            clients={detectedClients}
                            isOn={enabled}
                            connectingId={access.connectingId}
                            disabled={busy || !status}
                            notice={access.connectNotice}
                            onConnect={id => { void connect(id); }}
                        />
                    )}

                    {status?.enabled && (
                        <ManualSetup
                            status={status}
                            selected={client}
                            busy={busy}
                            onSelect={setClient}
                            onNewToken={() => { void access.configure({ rotate: true }); }}
                        />
                    )}
                </>
            )}
        </section>
    );
};

export default AgentAccessCard;
