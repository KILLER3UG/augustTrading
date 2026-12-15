import React, { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { LoggedTrade, Message } from '../../types';
import type { ProviderConfig } from '../../types/provider';
import type { ThreadSelection } from '../../utils/agentThreads';
import type { AgentBot, AgentGroup } from '../../services/agents/agentRoster';
import { useAgentGroups } from '../../hooks/useAgentGroups';
import { useBotMailbox } from '../../hooks/useBotMailbox';
import GroupRoomSurface from './GroupRoomSurface';

export interface GroupRoomsInput {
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
 * ─── Groups ARE the debate room ─────────────────
 * The room runner (one prompt fans out to the members serially), the 1:1
 * bot mailbox (per-target serial queues; a reply's [[dm:@…]] markers deliver
 * the next hop or wake the sender), and the room view both chat homes render
 * from the SAME runners. Returns the mailbox so the caller can write it into
 * the pipeline bridge's ref during render. Lifted out of `App` (O-105).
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
        // WS-3: room turns teach their speakers too — same write-back the
        // 1:1 mailbox gets (lesson → memory.md, closed trades → evidence).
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
        // WS-3: bot turns fold closed bot-authored trades back into the
        // shared learning loop (skills + evidence), same as chart AI closes.
        loggedTradesRef,
    });
    const sendGroupThread = useCallback((prompt: string) => {
        if (activeThread.kind !== 'group') return;
        const group = groups.find(g => g.id === activeThread.groupId);
        if (group) void runGroupThread(group, prompt, bots);
    }, [activeThread, groups, bots, runGroupThread]);
    // Reply in thread: a direct @everyone round into the SAME room —
    // members' incremental context (lastSeenIndex) already carries the
    // prior thread, so the round continues it in place. Same shape as a
    // new-thread send; GroupChatView gates the affordance on this prop.
    const sendGroupReply = useCallback((prompt: string) => {
        if (activeThread.kind !== 'group') return;
        const group = groups.find(g => g.id === activeThread.groupId);
        if (group) void runGroupThread(group, prompt, bots);
    }, [activeThread, groups, bots, runGroupThread]);
    /** The room view, hoisted so both the Chart AI dock and the Agents surface
     *  render the SAME room from the SAME runners instead of two copies that
     *  can drift. */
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
