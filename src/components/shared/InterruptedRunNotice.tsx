import React from 'react';
import { Info, Pencil, RotateCcw } from './Icons';

import { TONE } from '../../utils/runStatus';
/** The card "Run stopped" with its buttons, for all chats. Shown only when there is at least one button. */
export const InterruptedRunNotice: React.FC<{
    onEditPrompt?: () => void;
    onTryAgain?: () => void;
    /** Why it stopped, when it failed and wasn't stopped by hand. */
    cause?: string;
}> = ({ onEditPrompt, onTryAgain, cause }) => {
    if (!onEditPrompt && !onTryAgain) return null;
    return (
        <div
            data-testid="interrupted-run-notice"
            className="mt-2 rounded-control border border-hairline bg-white/[0.02] px-3 py-2"
        >
            <div className="flex flex-wrap items-center gap-2">
                <Info className="h-3.5 w-3.5 shrink-0 text-zinc-500" aria-hidden="true" />
                <span className="text-ui-xs text-zinc-400">Run stopped</span>
                <div className="ml-auto flex items-center gap-1.5">
                    {onEditPrompt && (
                        <button type="button"
                            onClick={onEditPrompt}
                            className="flex items-center hit-target gap-1 rounded-control border border-hairline bg-white/[0.04] px-2 py-1 text-ui-xs text-zinc-300 transition-colors hover:bg-white/[0.08] focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500">
                            <Pencil className="h-3 w-3" aria-hidden="true" />
                            <span>Edit prompt</span>
                        </button>
                    )}
                    {onTryAgain && (
                        <button type="button"
                            onClick={onTryAgain}
                            className="flex items-center hit-target gap-1 rounded-control border border-hairline bg-white/[0.08] px-2 py-1 text-ui-xs font-medium text-zinc-100 transition-colors hover:bg-white/[0.12] focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500">
                            <RotateCcw className="h-3 w-3" aria-hidden="true" />
                            <span>Try again</span>
                        </button>
                    )}
                </div>
            </div>
            {cause && (
                <p className={`mt-1.5 pl-5 text-ui-dense leading-relaxed ${TONE.negative.mutedText}`} data-testid="interrupted-run-cause">
                    {cause}
                </p>
            )}
        </div>
    );
};
