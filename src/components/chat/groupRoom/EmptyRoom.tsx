import React from 'react';
import type { AgentBot } from '../../../services/agents/agentRoster';
import * as chatStore from '../../../services/trade/chatStore';
import { formatModelDisplayName } from '../../../utils/providerUtils';
import { baseOf } from '../../../utils/symbol';
import { BotAvatar } from '../BotAvatar';
import { faceForName } from '../BotFace';

/** The bot's own colour, or one worked out from its name, so that it never changes. */
const tintForBot = (bot: AgentBot): string =>
    (bot.avatar.kind === 'face' ? bot.avatar.spec : faceForName(bot.name)).hue;

interface EmptyRoomProps {
    members: AgentBot[];
    /** Fills the composer. Nothing is sent. */
    onPickStarter: (text: string) => void;
}

/** A room without threads: its members and some first questions. */
export const EmptyRoom: React.FC<EmptyRoomProps> = ({ members, onPickStarter }) => {
    const coin = baseOf(chatStore.getActiveSession()?.symbol || '') || 'BTC';
    const starters = ['Introduce yourselves', `Check the current ${coin} setup`, 'What is the biggest risk right now?'];
    return (
        <div className="flex h-full flex-col items-center justify-center px-6 py-10">
            <p className="mb-3 text-ui-xs font-bold first-letter:uppercase text-zinc-600">
                {members.length} bots · every member answers in turn
            </p>
            <h1 className="mb-2 text-center font-serif text-ui-display tracking-tight text-zinc-100 sm:text-ui-hero">
                Start a new thread
            </h1>
            <p className="mb-8 max-w-md text-center text-ui-sm leading-relaxed text-zinc-500">
                One prompt opens the floor. @name to direct one member, @everyone for all.
            </p>
            <div className="mb-8 flex max-w-xl flex-wrap justify-center gap-2" data-testid="group-members-strip">
                {members.map(m => (
                    <div
                        key={m.id}
                        className="member-tint flex min-w-0 items-center gap-2.5 rounded-control border border-hairline py-2 pl-2 pr-3"
                        style={{ '--member-tint': tintForBot(m) } as React.CSSProperties}
                    >
                        <BotAvatar bot={m} size={28} />
                        <span className="min-w-0">
                            <span className="block truncate text-ui-sm font-semibold text-zinc-200" title={m.name}>{m.name}</span>
                            <span className="block truncate text-ui-xs text-zinc-500" title={m.title || formatModelDisplayName(m.modelId)}>
                                {m.title || formatModelDisplayName(m.modelId)}
                            </span>
                        </span>
                    </div>
                ))}
            </div>
            <div className="flex flex-wrap justify-center gap-2">
                {starters.map(starter => (
                    <button
                        key={starter}
                        type="button"
                        data-testid={`group-starter-${starter.slice(0, 8)}`}
                        onClick={() => onPickStarter(starter)}
                        className="rounded-full border border-hairline bg-surface-panel px-3 py-1.5 text-ui-dense text-zinc-400 transition-colors hover:border-zinc-600 hover:text-zinc-100"
                    >
                        {starter}
                    </button>
                ))}
            </div>
        </div>
    );
};
