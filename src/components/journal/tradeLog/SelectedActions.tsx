import React from 'react';
import { LoadingIcon, StarIcon, TrashIcon } from '../../shared/Icons';

interface SelectedActionsProps {
    selectedIds: string[];
    /** The trades that the recent insights already use. */
    currentInsightIds: string[];
    isSummarizing?: boolean;
    onUpdateInsights: () => void;
    isDeleteOpen: boolean;
    onDelete: () => void;
}

/** What can be done with the selected trades: use them for the recent insights, or delete them. */
export const SelectedActions: React.FC<SelectedActionsProps> = ({ selectedIds, currentInsightIds, isSummarizing, onUpdateInsights, isDeleteOpen, onDelete }) => {
    const duplicateCount = selectedIds.filter(id => currentInsightIds.includes(id)).length;
    const newCount = selectedIds.length - duplicateCount;
    return (
        <div className="p-4 border-b border-hairline bg-surface-panel/50 shrink-0 animate-fade-in">
            <div className="flex flex-col gap-2">
                <button
                    onClick={onUpdateInsights}
                    disabled={isSummarizing || newCount === 0}
                    className={`w-full flex items-center justify-center gap-2 font-semibold py-3 px-4 rounded-control transition-colors duration-[150ms] ease-[var(--ease-snappy)] text-ui-sm disabled:opacity-50 disabled:cursor-not-allowed ${duplicateCount > 0 && newCount === 0
                        ? 'bg-zinc-800 border border-zinc-700 text-zinc-500'
                        : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border border-zinc-600'
                        }`}
                >
                    {isSummarizing ? <LoadingIcon className="w-4 h-4" aria-hidden="true" /> : <StarIcon className="w-4 h-4" aria-hidden="true" />}
                    {isSummarizing ? 'Synthesizing...' :
                        duplicateCount > 0
                            ? `Add ${newCount} New (${duplicateCount} Duplicates)`
                            : `Set as Recent Insights (${selectedIds.length})`
                    }
                </button>
                {duplicateCount > 0 && (
                    <div className="text-ui-xs text-center text-zinc-300 first-letter:uppercase font-bold animate-pulse">
                        {duplicateCount === selectedIds.length
                            ? 'All selected trades are already in Recent Insights'
                            : `${duplicateCount} duplicate(s) will be skipped`
                        }
                    </div>
                )}
                <button
                    type="button"
                    data-testid="bulk-delete-open"
                    onClick={onDelete}
                    disabled={isSummarizing}
                    aria-expanded={isDeleteOpen}
                    className="w-full flex items-center justify-center gap-2 border border-hairline bg-zinc-800 hover:bg-zinc-700 text-zinc-100 font-semibold py-3 px-4 rounded-control transition-colors duration-[150ms] ease-[var(--ease-snappy)] first-letter:uppercase text-ui-sm disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
                >
                    <TrashIcon /> Delete Selected ({selectedIds.length})
                </button>
            </div>
        </div>
    );
};
