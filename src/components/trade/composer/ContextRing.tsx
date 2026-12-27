import React from 'react';
import type { ContextRingUsage } from '../../../utils/uiFormatting';

/** How much of the model's context window the chat fills. */
export const ContextRing: React.FC<{ usage: ContextRingUsage; onOpen: () => void }> = ({ usage, onOpen }) => (
    <button
        type="button"
        onClick={onOpen}
        data-testid="composer-context-ring"
        title={usage.tooltip}
        aria-label={usage.tooltip}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-zinc-800"
    >
        <svg className="h-[14px] w-[14px] -rotate-90" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.75" className="text-zinc-700" />
            <circle
                cx="8"
                cy="8"
                r="6"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeDasharray={usage.circumference}
                strokeDashoffset={usage.dashOffset}
                className={usage.pctUsed >= 85 ? 'text-zinc-100' : 'text-zinc-400'}
            />
        </svg>
    </button>
);
