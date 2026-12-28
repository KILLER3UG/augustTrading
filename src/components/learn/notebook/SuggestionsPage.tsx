import React from 'react';
import type { MemoryFile } from '../../../types';
import { ChevronLeftIcon, Loader2 } from '../../shared/Icons';
import MarkdownContent from '../../shared/MarkdownContent';

interface SuggestionsPageProps {
    suggestionsFile: MemoryFile | null;
    isReviewing: boolean;
    onReview: () => Promise<void>;
    onBack: () => void;
}

/** What the memory model suggests after reading the notebook. Only for the trader: it is not part of any prompt. */
export const SuggestionsPage: React.FC<SuggestionsPageProps> = ({ suggestionsFile, isReviewing, onReview, onBack }) => (
    <div className="flex-1 min-h-0 flex flex-col">
        <button
            type="button"
            onClick={onBack}
            aria-label="Back to the notebook"
            className="flex items-center gap-1.5 text-ui-base text-zinc-400 hover:text-zinc-100 transition-colors mb-6 self-start"
        >
            <ChevronLeftIcon className="w-4 h-4" aria-hidden="true" /> Notebook
        </button>
        <div className="flex items-start justify-between gap-3 mb-2">
            <h4 className="text-ui-xl font-semibold text-zinc-100 tracking-tight">Suggestions</h4>
            <button
                type="button"
                onClick={() => { void onReview(); }}
                disabled={isReviewing}
                className="px-3 py-1.5 rounded-control text-ui-dense bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-100 transition-colors"
            >
                {isReviewing ? 'Reviewing…' : 'Review now'}
            </button>
        </div>
        <p className="text-ui-base text-zinc-500 mb-8">
            Memory model review of your notebook. Not injected into analyses.
        </p>
        <div className="flex-1 min-h-[320px] rounded-bubble border border-hairline bg-surface-panel overflow-hidden flex flex-col">
            {isReviewing ? (
                <div className="flex-1 flex items-center justify-center gap-2 text-ui-base text-zinc-500">
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Reviewing notebook…
                </div>
            ) : suggestionsFile?.content.trim() ? (
                <div className="flex-1 overflow-y-auto custom-scrollbar px-8 py-8 lg:px-10 lg:py-10">
                    <MarkdownContent content={suggestionsFile.content} className="text-ui-lede leading-8" />
                </div>
            ) : (
                <p className="text-ui-base text-zinc-500 text-center py-16 px-8">
                    No suggestions yet. After notebook files change, the Memory model reviews them here. You can also tap Review now.
                </p>
            )}
        </div>
    </div>
);
