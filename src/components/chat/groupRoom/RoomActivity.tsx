import React from 'react';
import type { GroupActivityEntry } from '../../../hooks/useAgentGroups';
import type { AgentBot } from '../../../services/agents/agentRoster';
import { DONE } from '../../../utils/runStatus';
import { Check, ChevronDown, Loader2, MessageSquare, Minus } from '../../shared/Icons';
import { BotAvatar } from '../BotAvatar';
import { relTime } from './relTime';

const ICON: Record<GroupActivityEntry['kind'], React.ReactNode> = {
    sent: <MessageSquare className="h-3 w-3" aria-hidden="true" />,
    working: <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />,
    replied: <Check className={`h-3 w-3 ${DONE.text}`} aria-hidden="true" />,
    passed: <Minus className="h-3 w-3 text-zinc-500" aria-hidden="true" />,
};

const ICON_TONE: Record<GroupActivityEntry['kind'], string> = {
    sent: 'text-zinc-400',
    working: 'text-zinc-400',
    replied: DONE.text,
    passed: 'text-zinc-500',
};

const describe = (entry: GroupActivityEntry): string => {
    switch (entry.kind) {
        case 'sent': return 'You sent a message';
        case 'working': return `${entry.botName} is working…`;
        case 'replied': return `${entry.botName} replied`;
        case 'passed': return `${entry.botName} passed${entry.detail ? ` (${entry.detail})` : ''}`;
    }
};

interface RoomActivityProps {
    activity: GroupActivityEntry[];
    members: AgentBot[];
    workingBot: AgentBot | undefined;
    isRunning: boolean;
}

/** What happened in the room, newest first. Hidden while nothing has. */
export const RoomActivity: React.FC<RoomActivityProps> = ({ activity, members, workingBot, isRunning }) => {
    const [open, setOpen] = React.useState(true);
    if (activity.length === 0 && !isRunning) return null;

    const memberByName = (name: string | undefined): AgentBot | undefined =>
        name ? members.find(m => m.name.toLowerCase() === name.toLowerCase()) : undefined;
    return (
        <div className="border-b border-hairline px-4 py-1.5" data-testid="group-activity">
            <button
                type="button"
                onClick={() => setOpen(v => !v)}
                aria-expanded={open}
                className="flex w-full items-center gap-2 py-1 text-left"
            >
                <ChevronDown className={`h-3 w-3 text-zinc-500 transition-transform ${open ? '' : '-rotate-90'}`} />
                <span className="text-ui-dense font-semibold text-zinc-400">Activity</span>
                {isRunning && workingBot && (
                    <span className="text-ui-dense text-zinc-500">
                        {workingBot.name} is working…
                    </span>
                )}
            </button>
            {open && (
                <ul className="max-h-32 space-y-0.5 overflow-y-auto pb-1">
                    {activity.length === 0 ? (
                        <li className="py-1 text-ui-dense text-zinc-600">
                            Quiet room — send the first prompt below.
                        </li>
                    ) : (
                        [...activity].reverse().map(entry => {
                            const bot = memberByName(entry.botName);
                            return (
                                <li key={entry.id} className="flex items-center gap-2 py-0.5 text-ui-dense">
                                    <span className={`w-3 shrink-0 text-center ${ICON_TONE[entry.kind]}`}>
                                        {ICON[entry.kind]}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate text-zinc-400" title={describe(entry)}>
                                        {describe(entry)}
                                        {bot && (
                                            <span className="ml-1.5 inline-block align-middle">
                                                <BotAvatar bot={bot} size={14} />
                                            </span>
                                        )}
                                    </span>
                                    <span className="shrink-0 text-zinc-600">{relTime(entry.at)}</span>
                                </li>
                            );
                        })
                    )}
                </ul>
            )}
        </div>
    );
};
