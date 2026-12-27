/**
 * What an empty chat shows: a greeting and three first questions.
 */

import React from 'react';
import { getActiveUsername } from '../../utils/activeUser';

export const greetingFor = (now: Date = new Date(), name = getActiveUsername()): string => {
    const h = now.getHours();
    const part = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
    const who = name && name.trim() ? name.trim().split(/\s+/)[0] : '';
    return who ? `${part}, ${who}` : `${part}.`;
};

const greetingSubtitle = (compact: boolean): string => (compact
    ? 'It can see this chart, the order book, and your drawings.'
    : 'Ask about a coin, a setup, or your journal. Plain English is fine.');

/** In plain words, for someone who does not know the jargon. */
export const WORKSPACE_STARTERS: readonly string[] = [
    'Check BTC for a clean entry',
    'Is ETH safe to enter right now?',
    'Review my recent trades',
];

export const WorkspaceGreeting: React.FC<{ compact?: boolean; now?: Date }> = ({ compact = false, now }) => (
    <div
        data-testid="workspace-greeting"
        className={compact
            ? 'flex flex-col gap-0.5 text-left'
            : 'flex w-full max-w-[740px] flex-col gap-1.5 px-1 text-left'}
    >
        <h2 className={`font-medium tracking-[-0.025em] text-zinc-100 ${compact ? 'text-ui-xl' : 'text-ui-hero'}`}>
            {greetingFor(now)}
        </h2>
        <p className={`text-zinc-500 ${compact ? 'text-ui-sm leading-5' : 'max-w-[29rem] text-ui-sm leading-6'}`}>
            {greetingSubtitle(compact)}
        </p>
    </div>
);

const STARTER_STAGE = ['Scan', 'Plan', 'Review'] as const;

/** The host decides whether a pick is sent or only filled in, because it knows if a model is connected. */
export const WorkspaceStarters: React.FC<{
    onPick: (text: string) => void;
    starters?: readonly string[];
}> = ({ onPick, starters = WORKSPACE_STARTERS }) => (
    <div data-testid="workspace-starters" className="w-full max-w-[740px] divide-y divide-hairline">
        {starters.map((text, i) => (
            <button
                key={text}
                type="button"
                data-testid="workspace-starter"
                onClick={() => onPick(text)}
                className="group flex min-h-11 w-full items-center gap-4 px-1 text-left text-ui-sm text-zinc-300 transition-colors duration-150 hover:text-zinc-100"
            >
                <span className="w-14 shrink-0 text-zinc-600 group-hover:text-zinc-400">{STARTER_STAGE[i]}</span>
                <span className="min-w-0 flex-1 truncate">{text}</span>
            </button>
        ))}
    </div>
);
