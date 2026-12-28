import type { FC } from 'react';
import type { McpServerConfig, McpServerStatus } from '../../../utils/mcpClientCore';
import { DONE, toneClass } from '../../../utils/runStatus';
import { QUIET } from './styles';

const statusTone = (status?: McpServerStatus): string => {
    if (!status) return 'bg-zinc-600';
    if (status.status === 'connected') return DONE.dot;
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

interface McpServerRowProps {
    server: McpServerConfig;
    /** Missing when the server is off or has not connected yet. */
    status?: McpServerStatus;
    busy: boolean;
    onToggle: () => void;
    onEdit: () => void;
    onRemove: () => void;
}

const McpServerRow: FC<McpServerRowProps> = ({ server, status, busy, onToggle, onEdit, onRemove }) => (
    <div
        className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5"
        data-testid={`mcp-server-row-${server.id}`}
    >
        <span className={`h-2 w-2 shrink-0 rounded-full ${statusTone(status)}`} aria-hidden="true" />
        <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-ui-sm font-medium text-zinc-200">{server.name}</span>
                <span className="rounded-control border border-hairline bg-surface-page px-1.5 py-0.5 font-figure text-ui-2xs first-letter:uppercase text-zinc-500">
                    {server.transport === 'http' ? 'HTTP' : 'stdio'}
                </span>
                <span className={`rounded-control border border-hairline px-1.5 py-0.5 font-figure text-ui-2xs ${server.allowWrites ? toneClass('negative', 'text') : 'text-zinc-500'}`}>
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
                onClick={onToggle}
            >
                {server.enabled ? 'Disable' : 'Enable'}
            </button>
            <button type="button" className={`${QUIET} min-h-[26px] px-2 py-1`} disabled={busy} onClick={onEdit}>
                Edit
            </button>
            <button
                type="button"
                className={`${QUIET} min-h-[26px] px-2 py-1 ${toneClass('negative', 'text')}`}
                disabled={busy}
                onClick={onRemove}
            >
                Delete
            </button>
        </div>
    </div>
);

export default McpServerRow;
