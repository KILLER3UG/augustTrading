import React from 'react';
import { groupDisplayName, type AgentBot, type AgentGroup } from '../../../services/agents/agentRoster';
import { TONE } from '../../../utils/runStatus';
import { Activity as ActivityIcon, Settings, Trash2 } from '../../shared/Icons';
import { BotAvatar } from '../BotAvatar';

interface RoomHeaderProps {
    group: AgentGroup;
    bots: AgentBot[];
    members: AgentBot[];
    hybridEnabled: boolean;
    onToggleHybrid?: () => void;
    onEditGroup?: () => void;
    onDeleteGroup?: () => void;
}

/** The first two faces, the group's name, the switch for live market data, and the group's actions. */
export const RoomHeader: React.FC<RoomHeaderProps> = ({
    group, bots, members, hybridEnabled, onToggleHybrid, onEditGroup, onDeleteGroup,
}) => {
    const name = groupDisplayName(group, bots);
    return (
        <div className="flex items-center gap-3 border-b border-hairline bg-surface-page px-4 py-2.5">
            <span className="relative flex shrink-0">
                {members.slice(0, 2).map((m, i) => (
                    <span key={m.id} className={i === 0 ? 'z-10' : '-ml-2.5'}>
                        <BotAvatar bot={m} size={32} />
                    </span>
                ))}
            </span>
            <div className="min-w-0 flex-1">
                <p className="truncate text-ui-lede font-semibold text-zinc-100" title={name}>
                    {name}
                </p>
            </div>
            {onToggleHybrid && (
                <button
                    type="button"
                    role="switch"
                    aria-checked={hybridEnabled}
                    onClick={onToggleHybrid}
                    data-testid="group-hybrid-toggle"
                    title={hybridEnabled
                        ? 'Hybrid Intelligence is ON — live market data is injected into every member'
                        : 'Hybrid Intelligence is OFF — members answer from their own knowledge'}
                    className={`flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-ui-xs font-bold first-letter:uppercase transition-colors ${
                        hybridEnabled
                            ? 'border-zinc-400/60 bg-zinc-800 text-zinc-100'
                            : 'border-hairline text-zinc-500 hover:text-zinc-300'
                    }`}
                >
                    <ActivityIcon className="h-3 w-3" aria-hidden="true" />
                    Hybrid
                    <span className={`inline-block h-1.5 w-1.5 rounded-full ${hybridEnabled ? 'bg-zinc-200' : 'bg-zinc-600'}`} />
                </button>
            )}
            <span className="shrink-0 text-ui-dense text-zinc-500">{members.length} bots</span>
            {onEditGroup && (
                <button
                    type="button"
                    onClick={onEditGroup}
                    aria-label="Group settings"
                    data-testid="group-edit"
                    className="shrink-0 rounded-control p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                >
                    <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
            )}
            {onDeleteGroup && (
                <button
                    type="button"
                    onClick={onDeleteGroup}
                    aria-label="Delete group"
                    data-testid="group-delete"
                    className={`shrink-0 rounded-control p-1.5 text-zinc-500 hover:bg-zinc-800 ${TONE.negative.hoverSoftText}`}
                >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
            )}
        </div>
    );
};
