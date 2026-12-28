import type { FC } from 'react';
import type { DetectedAgentClient } from '../../../services/infrastructure/agentBridgeService';
import { DONE, TONE } from '../../../utils/runStatus';
import { BUTTON } from './button';

interface ConnectHubProps {
    clients: DetectedAgentClient[];
    /** Whether agent access is on. Connecting turns it on. */
    isOn: boolean;
    connectingId: string | null;
    disabled: boolean;
    notice: { ok: boolean; text: string } | null;
    onConnect: (clientId: string) => void;
}

/** The agent programs found on this computer, each with a button that connects it. */
const ConnectHub: FC<ConnectHubProps> = ({ clients, isOn, connectingId, disabled, notice, onConnect }) => (
    <div className="mt-3 space-y-2 rounded-control border border-hairline bg-surface-page/70 p-2.5" data-testid="agent-mcp-hub">
        <div className="flex items-center justify-between gap-2">
            <span className="text-ui-xs font-semibold text-zinc-200">One-click MCP connect</span>
            <span className="text-ui-2xs text-zinc-500">Starts bridge &amp; merges safely with .bak backup</span>
        </div>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {clients.map(client => (
                <div
                    key={client.id}
                    data-testid={`agent-hub-client-${client.id}`}
                    className="flex items-center justify-between gap-2 rounded-control border border-hairline bg-surface-panel/60 px-2.5 py-1.5"
                >
                    <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                            <span className="truncate text-ui-xs font-medium text-zinc-200">{client.label}</span>
                            {client.connected ? (
                                <span className={`rounded-badge px-1.5 py-0.5 text-ui-2xs font-medium ${DONE.surface} ${DONE.softText}`}>
                                    Connected
                                </span>
                            ) : client.installed ? (
                                <span className="rounded-badge bg-zinc-800 px-1.5 py-0.5 text-ui-2xs text-zinc-300">
                                    Detected
                                </span>
                            ) : null}
                        </div>
                    </div>
                    <button
                        type="button"
                        disabled={disabled}
                        onClick={() => onConnect(client.id)}
                        data-testid={`agent-hub-connect-${client.id}`}
                        className={`${BUTTON} shrink-0 ${client.connected ? 'bg-surface-panel text-zinc-300 hover:bg-zinc-800' : 'border-zinc-100 bg-zinc-100 text-zinc-950 hover:bg-white'}`}
                    >
                        {connectingId === client.id ? 'Connecting…' : `${isOn ? '' : 'Start & '}${client.connected ? 'Reconnect' : 'Connect'}`}
                    </button>
                </div>
            ))}
        </div>
        {notice && (
            <p
                role="status"
                data-testid="agent-hub-notice"
                className={`text-ui-xs leading-4 ${notice.ok ? DONE.softText : TONE.negative.text}`}
            >
                {notice.text}
            </p>
        )}
    </div>
);

export default ConnectHub;
