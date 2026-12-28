/**
 * The group chat: the members on top, a list of what happened, one thread per question with every bot's answer, and the
 * composer below (@name for one bot, @everyone for all).
 */

import React from 'react';
import type { GroupActivityEntry } from '../../hooks/useAgentGroups';
import { findBotById, groupDisplayName, type AgentBot, type AgentGroup } from '../../services/agents/agentRoster';
import type { Message } from '../../types/message';
import { splitGroupThreads, threadForGroup } from '../../utils/agentThreads';
import { EmptyRoom } from './groupRoom/EmptyRoom';
import { RoomActivity } from './groupRoom/RoomActivity';
import { ROOM_COMPOSER_ID, RoomComposer } from './groupRoom/RoomComposer';
import { RoomHeader } from './groupRoom/RoomHeader';
import { ReplyComposer, RoomThread } from './groupRoom/RoomThread';

export interface GroupChatViewProps {
    group: AgentGroup;
    bots: AgentBot[];
    messages: Message[];
    activity: GroupActivityEntry[];
    workingBotId: string | null;
    isRunning: boolean;
    onSendThread: (prompt: string) => void;
    onEditGroup?: () => void;
    /** Deletes the group. The app asks first. */
    onDeleteGroup?: () => void;
    /** Answers within a thread, to everyone. Members see what was said before in it. Left out, there is no reply button. */
    onReplyInThread?: (prompt: string) => void;
    /** Stops the running round. With it, a Stop button replaces New Thread meanwhile. */
    onCancelRun?: () => void;
    /** On: live market data is loaded once per message and given to every member. */
    hybridEnabled?: boolean;
    onToggleHybrid?: () => void;
}

const GroupChatViewImpl: React.FC<GroupChatViewProps> = ({
    group, bots, messages, activity, workingBotId, isRunning, onSendThread, onEditGroup, onDeleteGroup,
    onReplyInThread, onCancelRun, hybridEnabled = false, onToggleHybrid,
}) => {
    const [input, setInput] = React.useState('');
    const [replyDrafts, setReplyDrafts] = React.useState<Record<string, string>>({});
    const [openReplyId, setOpenReplyId] = React.useState<string | null>(null);

    const members = React.useMemo(
        () => group.memberIds
            .map(id => findBotById(bots, id))
            .filter((b): b is AgentBot => Boolean(b)),
        [group.memberIds, bots],
    );
    const roomMessages = React.useMemo(
        () => threadForGroup(messages, members.map(m => ({ providerId: m.providerId, modelId: m.modelId })), group.id)
            .filter(m => !m.hidden),
        [messages, members, group.id],
    );
    const threads = React.useMemo(() => splitGroupThreads(roomMessages), [roomMessages]);
    const workingBot = members.find(m => m.id === workingBotId);

    // Stay at the newest message while the answers come in.
    const scrollRef = React.useRef<HTMLDivElement | null>(null);
    React.useEffect(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [threads.length, workingBotId, roomMessages.length]);

    const send = (): void => {
        const text = input.trim();
        if (!text || isRunning) return;
        setInput('');
        onSendThread(text);
    };

    const setDraft = (promptId: string, draft: string): void =>
        setReplyDrafts(drafts => ({ ...drafts, [promptId]: draft }));

    const sendReply = (promptId: string): void => {
        const text = (replyDrafts[promptId] ?? '').trim();
        if (!text || isRunning || !onReplyInThread) return;
        onReplyInThread(text);
        setDraft(promptId, '');
        setOpenReplyId(null);
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col bg-surface-page" data-testid="group-chat-view">
            <RoomHeader
                group={group}
                bots={bots}
                members={members}
                hybridEnabled={hybridEnabled}
                onToggleHybrid={onToggleHybrid}
                onEditGroup={onEditGroup}
                onDeleteGroup={onDeleteGroup}
            />
            <RoomActivity activity={activity} members={members} workingBot={workingBot} isRunning={isRunning} />

            <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
                {threads.length === 0 ? (
                    <EmptyRoom
                        members={members}
                        onPickStarter={text => {
                            setInput(text);
                            document.getElementById(ROOM_COMPOSER_ID)?.focus();
                        }}
                    />
                ) : (
                    <div className="space-y-8">
                        {threads.map((thread, i) => {
                            const promptId = thread.prompt.id;
                            return (
                                <RoomThread
                                    key={promptId}
                                    thread={thread}
                                    members={members}
                                    isRunning={isRunning && i === threads.length - 1}
                                    workingBot={workingBot}
                                    onCancelRun={onCancelRun}
                                    onToggleReply={onReplyInThread
                                        && (() => setOpenReplyId(id => (id === promptId ? null : promptId)))}
                                    replyComposer={onReplyInThread && openReplyId === promptId && (
                                        <ReplyComposer
                                            promptId={promptId}
                                            draft={replyDrafts[promptId] ?? ''}
                                            onChange={draft => setDraft(promptId, draft)}
                                            onSend={() => sendReply(promptId)}
                                            isRunning={isRunning}
                                        />
                                    )}
                                />
                            );
                        })}
                    </div>
                )}
            </div>

            <RoomComposer
                roomName={groupDisplayName(group, bots)}
                input={input}
                onChange={setInput}
                onSend={send}
                isRunning={isRunning}
                onCancelRun={onCancelRun}
            />
        </div>
    );
};

// The app draws anew with every price; this only when its own props change.
export const GroupChatView = React.memo(GroupChatViewImpl);

export default GroupChatView;
