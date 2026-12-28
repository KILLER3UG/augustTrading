import React from 'react';
import { X } from '../../shared/Icons';
import type { BulkDelete } from './useBulkDelete';

/** The two steps before a deletion: the trades and a reason, then the last press. */
export const BulkDeleteCard: React.FC<{ count: number; bulk: BulkDelete }> = ({ count, bulk }) => {
    const { selectedTrades } = bulk;
    return (
        <div data-testid="bulk-delete-gate-card" className="p-4 border-b border-hairline bg-surface-panel shrink-0 animate-fade-in">
            <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                    <h3 className="text-ui-sm font-semibold text-zinc-300">Bulk void — review before deleting</h3>
                    <p className="mt-1 text-ui-dense text-zinc-500">
                        {count} selected trade(s) will be removed from the journal. A 60-second undo window opens after confirmation.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={bulk.close}
                    aria-label="Close bulk void gate"
                    className="shrink-0 p-1 text-zinc-500 hover:text-zinc-200 rounded-control hover:bg-zinc-800 transition-colors"
                >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
            </div>
            <ul className="mt-2 space-y-0.5 max-h-24 overflow-y-auto custom-scrollbar">
                {selectedTrades.slice(0, 8).map(t => (
                    <li key={t.id} className="text-ui-xs text-zinc-400 tabular-nums">
                        <span className="text-zinc-200">{t.analysis?.coinName || t.id}</span>
                        {' · '}{t.analysis?.direction || 'Neutral'}
                        {' · '}{t.outcome}
                    </li>
                ))}
                {selectedTrades.length > 8 && (
                    <li className="text-ui-2xs text-zinc-600">+ {selectedTrades.length - 8} more…</li>
                )}
            </ul>
            <input
                type="text"
                data-testid="bulk-delete-reason"
                value={bulk.reason}
                onChange={e => bulk.setReason(e.target.value)}
                placeholder="Reason for bulk void (recorded in audit trail)"
                aria-label="Reason for bulk void"
                className="mt-3 w-full rounded-control border border-hairline bg-surface-page px-3 py-2 text-ui-sm text-zinc-100 placeholder:text-zinc-600 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
            />
            <div className="mt-3 flex items-center gap-2 flex-wrap">
                {!bulk.isArmed ? (
                    <button
                        type="button"
                        data-testid="bulk-delete-arm"
                        onClick={() => bulk.arm()}
                        className="rounded-control border border-hairline bg-zinc-800 px-3 py-1.5 text-ui-dense font-medium text-zinc-100 transition-colors hover:bg-zinc-700 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                    >
                        Arm bulk delete
                    </button>
                ) : (
                    <>
                        <button
                            type="button"
                            data-testid="bulk-delete-confirm"
                            onClick={bulk.confirmDelete}
                            className="rounded-control border border-hairline bg-zinc-800 px-3 py-1.5 text-ui-dense font-medium text-zinc-100 transition-colors hover:bg-zinc-700 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                        >
                            Confirm delete ({count})
                        </button>
                        <button
                            type="button"
                            data-testid="bulk-delete-cancel"
                            onClick={bulk.close}
                            className="rounded-control border border-hairline px-3 py-1.5 text-ui-dense font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                        >
                            Cancel
                        </button>
                    </>
                )}
                <button
                    type="button"
                    data-testid="bulk-delete-ask-desk"
                    onClick={bulk.askDeskInstead}
                    className="rounded-control border border-hairline px-3 py-1.5 text-ui-dense font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                >
                    Void in chat
                </button>
            </div>
        </div>
    );
};
