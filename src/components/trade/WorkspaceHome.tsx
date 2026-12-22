/**
 * WorkspaceHome — the workspace's fresh-conversation welcome.
 *
 * The workspace LIST moved to the sidebar's conversation column; what remains
 * here is the welcome it actually renders. `WorkspaceGreeting` is mounted by
 * the Chart AI dock (compact) and by the Chat surface (full, centered column),
 * and `WorkspaceStarters` puts three plain-English first questions under it so
 * a beginner never faces an empty box with nothing to type.
 */

import React from 'react';
import { getActiveUsername } from '../../utils/activeUser';

/** The greeting line for the fresh-conversation empty state (owner ruling:
 *  "Good afternoon, Sheesh" + centered composer in Chat mode). The name is
 *  the signed-in profile — the greeting addresses the trader, not a hardcoded
 *  handle. */
export const greetingFor = (now: Date = new Date(), name = getActiveUsername()): string => {
    const h = now.getHours();
    const part = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
    const who = name && name.trim() ? name.trim().split(/\s+/)[0] : '';
    return who ? `${part}, ${who}` : `${part}.`;
};

/** The one-line invitation under the greeting, per layout. */
const greetingSubtitle = (compact: boolean): string => (compact
    ? 'It can see this chart, the order book, and your drawings.'
    : 'Ask about a coin, a setup, or your journal. Plain English is fine.');

/** The three starter questions a fresh chat offers. Plain English on purpose:
 *  each one is a complete question the desk can answer with its own tools,
 *  and none assumes the trader already knows the jargon. */
export const WORKSPACE_STARTERS: readonly string[] = [
    'Check BTC for a clean entry',
    'Is ETH safe to enter right now?',
    'Review my recent trades',
];

/** The calm empty state: a time-based greeting over a one-line invitation.
 *  `compact` is the Desk layout (the chart is beside it); Chat mode gives it
 *  the full centered column and the display step of the type ramp. */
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

/** Where each starter sits in the desk's loop, in the order a session runs. */
const STARTER_STAGE = ['Scan', 'Plan', 'Review'] as const;

/** The starters under the composer: one row per stage of the loop, so a first
 *  look at August shows what it is for. `onPick` decides whether a pick sends
 *  at once or drops into the composer (the host knows whether a provider is
 *  ready); the rows themselves never send. */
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
