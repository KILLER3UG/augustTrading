import React, { useCallback, useState } from 'react';
import type { AgentBridgeStatus } from '../../../services/infrastructure/agentBridgeService';
import { rovingKeyDown } from '../../shared/rovingKeys';
import { agentClientSetups, type AgentClientId } from '../agentClientSetups';
import { BUTTON } from './button';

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

interface ManualSetupProps {
    status: AgentBridgeStatus;
    selected: AgentClientId;
    busy: boolean;
    onSelect: (client: AgentClientId) => void;
    onNewToken: () => void;
}

/** What to copy into each agent program to connect it by hand. */
const ManualSetup: React.FC<ManualSetupProps> = ({ status, selected, busy, onSelect, onNewToken }) => {
    const [copied, setCopied] = useState<string | null>(null);
    const setups = agentClientSetups({ mcpPath: status.mcpPath ?? null, cliPath: status.cliPath ?? null });
    const active = setups.find(c => c.id === selected) ?? setups[0];

    const copy = useCallback((key: string, text: string) => {
        void navigator.clipboard?.writeText(text).then(() => {
            setCopied(key);
            setTimeout(() => setCopied(c => (c === key ? null : c)), 1500);
        });
    }, []);

    // There is nothing to show until August knows where its own program is.
    if (!active) return null;
    return (
        <div className="mt-3 space-y-2" data-testid="agent-access-connect">
            <div className="flex flex-wrap gap-1" role="tablist" onKeyDown={rovingKeyDown({ role: 'tab', activate: true })} aria-label="Connect a client">
                {setups.map(c => (
                    <button
                        key={c.id}
                        type="button"
                        role="tab"
                        aria-selected={active.id === c.id} tabIndex={active.id === c.id ? 0 : -1}
                        data-testid={`agent-access-client-${c.id}`}
                        onClick={() => onSelect(c.id)}
                        className={`inline-flex h-6 min-w-6 items-center rounded-badge px-2 text-ui-xs transition-colors ${active.id === c.id ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200'}`}
                    >
                        {c.label}
                    </button>
                ))}
            </div>
            <div role="tabpanel" className="space-y-2" data-testid={`agent-access-panel-${active.id}`}>
                {active.rows.map(row => (
                    <React.Fragment key={row.key}>
                        <p className="text-ui-xs text-zinc-500">{row.hint}</p>
                        <CopyRow value={row.value} copyKey={row.key} testId={`agent-access-copy-${row.key}`} copied={copied} onCopy={copy} />
                    </React.Fragment>
                ))}
            </div>
            <p className="text-ui-xs leading-4 text-zinc-500">
                The token lives in {status.configPath}. The MCP server and CLI read it on every call; a new token stops anything that was given the old one by hand.
            </p>
            <button
                type="button"
                disabled={busy}
                onClick={onNewToken}
                className={`${BUTTON} bg-surface-panel text-zinc-200 hover:border-line hover:bg-zinc-800`}
                data-testid="agent-access-rotate"
            >
                New token
            </button>
        </div>
    );
};

export default ManualSetup;
