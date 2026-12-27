import React, { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { LoggedTrade, Message } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import type { ThreadSelection } from '../../utils/agentThreads';
import type { AgentBot, AgentGroup } from '../../services/agents/agentRoster';
import { useAgentGroups } from '../../hooks/useAgentGroups';
import { useBotMailbox } from '../../hooks/useBotMailbox';
import GroupRoomSurface from './GroupRoomSurface';

interface GroupRoomsInput {
    activeThread: ThreadSelection;
    bots: AgentBot[];
    groups: AgentGroup[];
    messages: Message[];
    messagesRef: { current: Message[] };
    updateMessages: (updater: (prev: Message[]) => Message[]) => void;
    providerConfigs: ProviderConfig[];
    activeUsername: string | null;
    isHybridIntelligenceEnabled: boolean;
    setIsHybridIntelligenceEnabled: Dispatch<SetStateAction<boolean>>;
    loggedTradesRef: { current: LoggedTrade[] };
    setGroupEditTarget: (group: AgentGroup | null) => void;
    setIsNewGroupOpen: (open: boolean) => void;
    deleteGroup: (groupId: string) => void;
}

/**
 * Runs the group chats and the private messages between bots, and draws the group chat for both chat pages. Returns the
 * mailbox, which the caller passes on while drawing.
 */
export function useGroupRooms({
    activeThread, bots, groups, messages, messagesRef, updateMessages, providerConfigs, activeUsername,
    isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled, loggedTradesRef,
    setGroupEditTarget, setIsNewGroupOpen, deleteGroup,
}: GroupRoomsInput) {
    const appendGroupMessage = useCallback((msg: Message) => {
        updateMessages(prev => [...prev, msg]);
    }, [updateMessages]);
    const patchGroupMessage = useCallback((id: string, patch: Partial<Message>) => {
        updateMessages(prev => prev.map(m => (m.id === id ? { ...m, ...patch } : m)));
    }, [updateMessages]);
    const { workingBotId, isRunning: groupRunning, activity, runGroupThread, cancelRun: cancelGroupRun } = useAgentGroups({
        providerConfigs,
        appendMessage: appendGroupMessage,
        patchMessage: patchGroupMessage,
        username: activeUsername,
        // Hybrid Intelligence room toggle: shares the main hybrid
        // switch — the same live-data gate the debate pipeline uses.
        hybridEnabled: isHybridIntelligenceEnabled,
        // Bots learn from what is said here.
        loggedTradesRef,
    });
    const toggleGroupHybrid = useCallback(() => {
        setIsHybridIntelligenceEnabled(v => !v);
    }, [setIsHybridIntelligenceEnabled]);
    const mailbox = useBotMailbox({
        bots,
        providerConfigs,
        username: activeUsername,
        messagesRef,
        appendMessage: appendGroupMessage,
        patchMessage: patchGroupMessage,
        // Same live-data gate the rooms use: with Hybrid Intelligence ON,
        // a bot in its own thread reasons over live prices too.
        hybridEnabled: isHybridIntelligenceEnabled,
        // Bots learn from their closed trades.
        loggedTradesRef,
    });
    const sendGroupThread = useCallback((prompt: string) => {
        if (activeThread.kind !== 'group') return;
        const group = groups.find(g => g.id === activeThread.groupId);
        if (group) void runGroupThread(group, prompt, bots);
    }, [activeThread, groups, bots, runGroupThread]);
    // Answers in the same group to everyone. The members remember what was said.
    const sendGroupReply = useCallback((prompt: string) => {
        if (activeThread.kind !== 'group') return;
        const group = groups.find(g => g.id === activeThread.groupId);
        if (group) void runGroupThread(group, prompt, bots);
    }, [activeThread, groups, bots, runGroupThread]);
    /** One view for both pages. */
    const renderGroupSurface = useCallback((groupId: string): React.ReactNode => {
        const group = groups.find(g => g.id === groupId);
        return (
            <GroupRoomSurface
                group={group}
                bots={bots}
                messages={messages}
                activity={activity}
                workingBotId={workingBotId}
                isRunning={groupRunning}
                onSendThread={sendGroupThread}
                onReplyInThread={sendGroupReply}
                onCancelRun={cancelGroupRun}
                hybridEnabled={isHybridIntelligenceEnabled}
                onToggleHybrid={toggleGroupHybrid}
                onEditGroup={() => {
                    if (!group) return;
                    setGroupEditTarget(group);
                    setIsNewGroupOpen(true);
                }}
                onDeleteGroup={() => { if (group) deleteGroup(group.id); }}
            />
        );
    }, [groups, bots, messages, activity, workingBotId, groupRunning, sendGroupThread,
        sendGroupReply, cancelGroupRun, isHybridIntelligenceEnabled, toggleGroupHybrid,
        setIsNewGroupOpen, deleteGroup, setGroupEditTarget]);

    return { mailbox, renderGroupSurface };
}
