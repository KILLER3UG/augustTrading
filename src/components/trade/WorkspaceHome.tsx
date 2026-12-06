/**
 * WorkspaceHome — the workspace's fresh-conversation greeting.
 *
 * The workspace LIST moved to the sidebar's conversation column; what remains
 * here is the greeting it actually renders. `WorkspaceGreeting` is mounted by
 * the Chart AI dock (compact) and by the Chat surface (full column).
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

/** The calm empty state: a time-based greeting over a one-line invitation.
 *  `compact` is the Desk layout (the chart is beside it); Chat mode gives it
 *  the full centered column. */
export const WorkspaceGreeting: React.FC<{ compact?: boolean; now?: Date }> = ({ compact = false, now }) => (
    <div
        data-testid="workspace-greeting"
        className={compact
            ? 'flex flex-col items-center gap-1.5 px-2 text-center'
            : 'flex flex-col items-center gap-2 px-4 text-center'}
    >
        <h2 className={`font-medium tracking-[-0.025em] text-zinc-100 ${compact ? 'text-ui-base' : 'text-[26px] leading-tight'}`}>
            {greetingFor(now)}
        </h2>
        <p className={`text-zinc-500 ${compact ? 'max-w-[17rem] text-ui-caption leading-5' : 'max-w-[29rem] text-ui-sm leading-6'}`}>
            {compact
                ? 'It can see this chart, the order book, and your drawings.'
                : 'Ask about a chart, a setup, or your journal.'}
        </p>
    </div>
);
