import React from 'react';
import type { AgentBot } from '../../../services/agents/agentRoster';
import type { Message } from '../../../types/message';
import type { GroupThread } from '../../../utils/agentThreads';
import MarkdownContent from '../../shared/MarkdownContent';
import { Check, Copy, Square } from '../../shared/Icons';
import { BotAvatar } from '../BotAvatar';
import { relTime } from './relTime';

const COPIED_MS = 1600;

interface RoomThreadProps {
    thread: GroupThread;
    members: AgentBot[];
    /** Whether the bots are answering in this thread. */
    isRunning: boolean;
    workingBot: AgentBot | undefined;
    onCancelRun?: () => void;
    /** Opens or closes the reply field. Left out, there is no reply button. */
    onToggleReply?: () => void;
    replyComposer: React.ReactNode;
}

/** One message of the trader with every member's answer. */
export const RoomThread: React.FC<RoomThreadProps> = ({
    thread, members, isRunning, workingBot, onCancelRun, onToggleReply, replyComposer,
}) => (
    <div className="space-y-3">
        {/* The trader's message */}
        <div className="relative rounded-bubble border border-hairline bg-surface-panel/60 px-4 py-3">
            <p className="mb-1 text-ui-sm">
                <span className="font-bold text-zinc-100">You</span>
                <span className="ml-2 text-zinc-500">{relTime(thread.prompt.createdAt)}</span>
            </p>
            <div className="text-ui-caption text-zinc-100 whitespace-pre-wrap break-words">{thread.prompt.text}</div>
            {onToggleReply && (
                <button
                    type="button"
                    onClick={onToggleReply}
                    data-testid={`reply-link-${thread.prompt.id}`}
                    className="mt-1.5 block text-ui-dense text-zinc-500 transition-colors hover:text-zinc-200"
                >
                    Reply in thread
                </button>
            )}
        </div>
        {/* The answers */}
        {thread.replies.map(reply => {
            const bot = members.find(m => reply.modelsUsed?.[m.providerId] === m.modelId);
            return bot ? <BotReply key={reply.id} bot={bot} reply={reply} /> : null;
        })}
        {isRunning && (
            <div className="flex items-center gap-3">
                {workingBot && (
                    <p className="pl-1 text-ui-sm text-zinc-500" data-testid="group-thinking" role="status">
                        {workingBot.name} is thinking…
                    </p>
                )}
                {onCancelRun && (
                    <button
                        type="button"
                        onClick={onCancelRun}
                        data-testid="group-cancel"
                        className="flex items-center gap-1.5 rounded-control border border-hairline px-2.5 py-1 text-ui-dense font-semibold text-zinc-400 transition-colors hover:border-zinc-500 hover:text-zinc-100"
                    >
                        <Square className="h-3 w-3" aria-hidden="true" />
                        Stop
                    </button>
                )}
            </div>
        )}
        {replyComposer}
    </div>
);

const BotReply: React.FC<{ bot: AgentBot; reply: Message }> = ({ bot, reply }) => {
    const [copied, setCopied] = React.useState(false);
    const copy = async (): Promise<void> => {
        try {
            await navigator.clipboard.writeText(reply.text);
            setCopied(true);
            window.setTimeout(() => setCopied(false), COPIED_MS);
        } catch { /* Without a clipboard nothing happens. */ }
    };
    return (
        <div className="group relative flex items-start gap-2.5">
            <BotAvatar bot={bot} size={28} working={reply.isStreaming} />
            <div className="min-w-0 flex-1">
                <p className="text-ui-sm font-semibold text-zinc-300">
                    {bot.name}
                    <span className="ml-2 font-normal text-zinc-600">{relTime(reply.createdAt)}</span>
                </p>
                <MarkdownContent
                    content={reply.text}
                    className="text-ui-caption leading-relaxed text-zinc-200 [&_strong]:text-zinc-50"
                />
                {reply.isStreaming && <span className="ml-1 animate-pulse text-zinc-500">▍</span>}
            </div>
            {!reply.isStreaming && reply.text && (
                <button
                    type="button"
                    onClick={() => void copy()}
                    aria-label={`Copy ${bot.name}'s reply`}
                    data-testid={`group-copy-${reply.id}`}
                    className="absolute right-0 top-0 rounded-control p-1 text-zinc-600 opacity-0 transition-opacity hover:bg-zinc-800 hover:text-zinc-300 focus:opacity-100 group-hover:opacity-100"
                >
                    {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                </button>
            )}
        </div>
    );
};

interface ReplyComposerProps {
    promptId: string;
    draft: string;
    onChange: (draft: string) => void;
    onSend: () => void;
    isRunning: boolean;
}

/** The field for an answer within a thread. It goes to everyone. */
export const ReplyComposer: React.FC<ReplyComposerProps> = ({ promptId, draft, onChange, onSend, isRunning }) => (
    <div className="flex items-center gap-2 rounded-bubble border border-hairline bg-surface-panel px-3 py-2" data-testid={`reply-composer-${promptId}`}>
        <input
            type="text"
            value={draft}
            onChange={e => onChange(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSend(); } }}
            placeholder="Reply in thread… (@name to direct)"
            aria-label="Reply in thread"
            className="min-w-0 flex-1 bg-transparent text-ui-caption text-zinc-100 placeholder-zinc-600 outline-none"
        />
        <button
            type="button"
            onClick={onSend}
            disabled={!draft.trim() || isRunning}
            data-testid={`reply-send-${promptId}`}
            className="shrink-0 rounded-control bg-zinc-200 px-3 py-1.5 text-ui-sm font-bold text-zinc-900 hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
        >
            Reply
        </button>
    </div>
);
