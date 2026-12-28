import React from 'react';
import { X } from '../../shared/Icons';
import type { BulkDelete } from './useBulkDelete';

/** Above the list, so that they are always visible: the undo button while it works, and why an undo was not possible. */
export const UndoBanners: React.FC<{ bulk: BulkDelete }> = ({ bulk }) => {
    const { undoBuffer, secondsLeft, undoNote, undo, dismissUndoNote } = bulk;
    return (
        <>
            {undoBuffer && (
                <div data-testid="bulk-delete-undo-banner" className="mx-8 mb-3 shrink-0 rounded-control border border-hairline bg-zinc-800 px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap">
                    <div className="min-w-0">
                        <p className="text-ui-sm text-zinc-100 font-medium">
                            Deleted {undoBuffer.rows.length} trade(s) · Undo available for {secondsLeft}s
                        </p>
                        {undoBuffer.reason && (
                            <p className="mt-0.5 text-ui-2xs text-zinc-500 truncate" title={undoBuffer.reason}>
                                Reason: {undoBuffer.reason}
                            </p>
                        )}
                    </div>
                    <button
                        type="button"
                        data-testid="bulk-delete-undo-btn"
                        onClick={undo}
                        className="rounded-control border border-hairline bg-surface-panel px-3 py-1.5 text-ui-dense font-medium text-zinc-100 transition-colors hover:bg-zinc-700 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                    >
                        Undo ({secondsLeft}s)
                    </button>
                </div>
            )}
            {undoNote && (
                <div data-testid="bulk-delete-undo-note" className="mx-8 mb-3 shrink-0 rounded-control border border-hairline bg-surface-panel px-4 py-2.5 flex items-start justify-between gap-3">
                    <p className="text-ui-dense text-zinc-400">{undoNote}</p>
                    <button
                        type="button"
                        onClick={dismissUndoNote}
                        aria-label="Dismiss restore note"
                        className="shrink-0 p-0.5 text-zinc-500 hover:text-zinc-200 rounded-control hover:bg-zinc-800 transition-colors"
                    >
                        <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                </div>
            )}
        </>
    );
};
