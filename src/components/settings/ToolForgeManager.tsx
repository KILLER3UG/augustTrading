/**
 * The tools that models proposed with `forge_tool`. None can use the network until the trader approves it. Shows how
 * often each was used and worked.
 */

import React from 'react';
import { Check, Trash2, Ban } from '../shared/Icons';
import { ForgedTool, loadForgedTools, approveForgedTool, retireForgedTool, deleteForgedTool, forgedToolStats, FORGED_PROPOSAL_EVENT } from '../../services/tools/toolForge';
import { toneClass, TONE } from '../../utils/runStatus';

const StatusBadge: React.FC<{ tool: ForgedTool }> = ({ tool }) => {
    const map: Record<ForgedTool['status'], string> = {
        candidate: 'bg-zinc-800 text-zinc-300',
        confirmed: 'bg-zinc-700 text-zinc-100',
        retired: 'bg-surface-panel text-zinc-600 line-through',
    };
    return (
        <span className={`rounded-control px-1.5 py-0.5 text-ui-xs font-bold first-letter:uppercase ${map[tool.status]}`}>
            {tool.status}
        </span>
    );
};

/** Are the lists the same? loadForgedTools returns a new list each time, so compare id, state and use. */
const sameTools = (a: ForgedTool[], b: ForgedTool[]): boolean =>
    a.length === b.length
    && a.every((t, i) => t === b[i]
        || (t.id === b[i].id && t.status === b[i].status && t.uses === b[i].uses && t.updatedAt === b[i].updatedAt));

export const ToolForgeManager: React.FC = () => {
    const [tools, setTools] = React.useState<ForgedTool[]>([]);
    const [saveError, setSaveError] = React.useState<string | null>(null);

    React.useEffect(() => {
        // Reads again only when something changed.
        const sync = (): void => {
            const next = loadForgedTools();
            setTools(prev => (sameTools(prev, next) ? prev : next));
        };
        sync();
        window.addEventListener(FORGED_PROPOSAL_EVENT, sync);
        return () => window.removeEventListener(FORGED_PROPOSAL_EVENT, sync);
    }, []);

    /** If storing failed, the list must not show the change. */
    const act = (fn: () => unknown): void => {
        let result: unknown;
        try {
            result = fn();
        } catch (e) {
            setSaveError(e instanceof Error ? e.message : 'That change could not be saved.');
            return;
        }
        setSaveError(result === undefined || result === false
            ? 'That change could not be saved — storage is full or unavailable, so nothing was changed.'
            : null);
        const next = loadForgedTools();
        setTools(prev => (sameTools(prev, next) ? prev : next));
    };

    return (
        <div className="space-y-2">
            <p className="text-ui-dense leading-snug text-zinc-500">
                Tools proposed by the models during a tool turn (via <code className="text-zinc-400">forge_tool</code>).
                A candidate is an inert HTTP recipe — it cannot run until you approve it.
            </p>
            {saveError && (
                <p role="alert" data-testid="forge-save-error"
                    className={`rounded-control border ${TONE.negative.softBorder} ${TONE.negative.faintSurface} px-3 py-2 text-ui-dense leading-snug ${toneClass('negative', 'softText')}`}>
                    {saveError}
                </p>
            )}
            {tools.length === 0 && (
                <p className="rounded-control border border-hairline bg-surface-panel/50 px-3 py-4 text-center text-ui-sm text-zinc-600">
                    No forged tools yet. Models propose one by calling <code className="text-zinc-400">forge_tool</code> when the desk lacks a lookup they need.
                </p>
            )}
            {tools.map(tool => {
                const stats = forgedToolStats(tool.id);
                return (
                    <div
                        key={tool.id}
                        className="rounded-control border border-hairline bg-surface-panel/40 p-3"
                        data-testid={`forged-tool-${tool.id}`}
                    >
                        <div className="flex items-center gap-2">
                            <code className="text-ui-sm font-semibold text-zinc-200">{tool.id}</code>
                            <StatusBadge tool={tool} />
                            {tool.status === 'confirmed' && (
                                <span className="ml-auto shrink-0 text-ui-xs text-zinc-500">
                                    {stats.uses} calls · {Math.round(stats.successRate * 100)}% ok
                                </span>
                            )}
                        </div>
                        <p className="mt-1 text-ui-dense leading-snug text-zinc-400">{tool.proposal.description}</p>
                        <p className="mt-1 truncate text-ui-xs text-zinc-600" title={`${tool.proposal.method ?? 'GET'} ${tool.proposal.urlTemplate}${tool.proposal.extractPath ? ` → ${tool.proposal.extractPath}` : ''}`}>
                            {tool.proposal.method ?? 'GET'} {tool.proposal.urlTemplate}
                            {tool.proposal.extractPath ? ` → ${tool.proposal.extractPath}` : ''}
                        </p>
                        <div className="mt-2 flex items-center gap-2">
                            {tool.status === 'candidate' && (
                                <button
                                    type="button"
                                    onClick={() => act(() => approveForgedTool(tool.id))}
                                    data-testid={`approve-forged-${tool.id}`}
                                    className="flex items-center gap-1 rounded-control border border-hairline px-2 py-1 text-ui-dense font-semibold text-zinc-200 hover:bg-zinc-800"
                                >
                                    <Check className="h-3 w-3" aria-hidden="true" /> Approve network access
                                </button>
                            )}
                            {tool.status === 'confirmed' && (
                                <button
                                    type="button"
                                    onClick={() => act(() => retireForgedTool(tool.id))}
                                    className="flex items-center gap-1 rounded-control px-2 py-1 text-ui-dense text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                                >
                                    <Ban className="h-3 w-3" aria-hidden="true" /> Retire
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => act(() => deleteForgedTool(tool.id))}
                                aria-label={`Delete ${tool.id}`}
                                className={`ml-auto rounded-control p-1 text-zinc-600 hover:bg-zinc-800 ${TONE.negative.hoverSoftText}`}
                            >
                                <Trash2 className="h-3 w-3" aria-hidden="true" />
                            </button>
                        </div>
                    </div>
                );
            })}
        </div>
    );
};

export default ToolForgeManager;
