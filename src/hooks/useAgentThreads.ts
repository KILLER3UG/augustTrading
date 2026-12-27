import { useCallback, useEffect, useState } from 'react';
import {
    getBots, getGroups, saveBot, saveGroup, updateGroup, removeBot, removeGroup, subscribeAgentRoster,
    findBotById, groupDisplayName,
    type AgentBot, type AgentGroup,
} from '../services/agents/agentRoster';
import { type ThreadSelection, markThreadOpened, loadThreadOpenedMap, saveThreadOpenedMap } from '../utils/agentThreads';
import type { ConfirmOptions } from '../components/shared/ConfirmDialog';

interface UseAgentThreadsArgs {
    activeUsername: string | null;
    /** Opening a bot thread flips the composer to that bot's model. */
    setSelectedChatModel: (modelId: string) => void;
    confirmDialog: (opts: ConfirmOptions) => Promise<boolean>;
}

interface UseAgentThreadsResult {
    activeThread: ThreadSelection;
    setActiveThread: React.Dispatch<React.SetStateAction<ThreadSelection>>;
    /** Per-thread last-opened timestamps (unread badges). */
    threadOpenedMap: Record<string, string>;
    bots: AgentBot[];
    groups: AgentGroup[];
    isNewBotOpen: boolean;
    setIsNewBotOpen: React.Dispatch<React.SetStateAction<boolean>>;
    isNewGroupOpen: boolean;
    setIsNewGroupOpen: React.Dispatch<React.SetStateAction<boolean>>;
    /** When set, the New Group dialog EDITS this room: create becomes
     *  update-membership. Null = plain create. */
    groupEditTarget: AgentGroup | null;
    setGroupEditTarget: React.Dispatch<React.SetStateAction<AgentGroup | null>>;
    selectBotThread: (botId: string) => void;
    selectGroupThread: (groupId: string) => void;
    createBot: (draft: Omit<AgentBot, 'id' | 'createdAt'>) => void;
    createGroup: (memberIds: string[]) => void;
    updateGroupMembers: (groupId: string, memberIds: string[]) => void;
    deleteBot: (botId: string) => void;
    deleteGroup: (groupId: string) => void;
}

/**
 * The bots and groups, which one is open, unread marks, and creating, changing and deleting them. Changes made
 * elsewhere show at once.
 */
export const useAgentThreads = (args: UseAgentThreadsArgs): UseAgentThreadsResult => {
    const { activeUsername, setSelectedChatModel, confirmDialog } = args;

    // Starts with the main conversation.
    const [activeThread, setActiveThread] = useState<ThreadSelection>({ kind: 'team' });
    // When each thread was last opened, by the id of the bot or group.
    const [threadOpenedMap, setThreadOpenedMap] = useState<Record<string, string>>(
        () => loadThreadOpenedMap(activeUsername ?? ''));
    const [bots, setBots] = useState<AgentBot[]>(() => getBots());
    const [groups, setGroups] = useState<AgentGroup[]>(() => getGroups());
    // Read again when the profile changes. Otherwise the last profile's bots would stay, and a change would be stored
    // in the new one.
    useEffect(() => {
        setBots(getBots());
        setGroups(getGroups());
    }, [activeUsername]);
    useEffect(() => subscribeAgentRoster(() => {
        setBots(getBots());
        setGroups(getGroups());
    }), []);
    const [isNewBotOpen, setIsNewBotOpen] = useState(false);
    const [isNewGroupOpen, setIsNewGroupOpen] = useState(false);
    // When set, the New Group dialog EDITS this room: create
    // becomes update-membership. Null = plain create.
    const [groupEditTarget, setGroupEditTarget] = useState<AgentGroup | null>(null);

    // Opening a bot also shows its model in the composer.
    const selectBotThread = useCallback((botId: string) => {
        setActiveThread({ kind: 'bot', botId });
        const bot = findBotById(bots, botId);
        if (bot?.modelId) setSelectedChatModel(bot.modelId);
    }, [bots, setSelectedChatModel]);

    // Opening a group needs nothing else.
    const selectGroupThread = useCallback((groupId: string) => {
        setActiveThread({ kind: 'group', groupId });
    }, []);

    // An opened thread is read.
    useEffect(() => {
        if ((activeThread.kind !== 'bot' && activeThread.kind !== 'group') || !activeUsername) return;
        const key = activeThread.kind === 'bot' ? activeThread.botId : activeThread.groupId;
        setThreadOpenedMap(prev => {
            const next = markThreadOpened(prev, key);
            saveThreadOpenedMap(activeUsername, next);
            return next;
        });
    }, [activeThread, activeUsername]);

    // User switch: reload that user's opened-map so badges are per-account.
    useEffect(() => {
        setThreadOpenedMap(loadThreadOpenedMap(activeUsername ?? ''));
    }, [activeUsername]);

    const createBot = useCallback((draft: Omit<AgentBot, 'id' | 'createdAt'>) => {
        const bot: AgentBot = { ...draft, id: `bot-${Date.now()}`, createdAt: new Date().toISOString() };
        saveBot(bot);
        // With the bot itself, because the list here doesn't have it yet.
        setActiveThread({ kind: 'bot', botId: bot.id });
        if (bot.modelId) setSelectedChatModel(bot.modelId);
    }, [setSelectedChatModel]);

    const createGroup = useCallback((memberIds: string[]) => {
        const group: AgentGroup = { id: `grp-${Date.now()}`, memberIds, createdAt: new Date().toISOString() };
        saveGroup(group);
        setActiveThread({ kind: 'group', groupId: group.id });
    }, []);

    // Changes the members of a group, in the window for a new group.
    const updateGroupMembers = useCallback((groupId: string, memberIds: string[]) => {
        updateGroup(groupId, { memberIds });
    }, []);

    // A deleted bot also leaves its groups. If it was open, the main conversation opens. Its messages stay, without its
    // name.
    const deleteBot = useCallback((botId: string) => {
        const bot = findBotById(bots, botId);
        void confirmDialog({
            title: `Delete ${bot?.name ?? 'bot'}?`,
            message: 'The bot is removed from the roster and from any groups it belongs to. Its messages stay in your conversations.',
            destructive: true,
        }).then(ok => {
            if (!ok) return;
            removeBot(botId);
            if (activeThread.kind === 'bot' && activeThread.botId === botId) {
                setActiveThread({ kind: 'team' });
            }
        });
    }, [bots, activeThread, confirmDialog]);

    const deleteGroup = useCallback((groupId: string) => {
        const group = groups.find(g => g.id === groupId);
        void confirmDialog({
            title: `Delete ${groupDisplayName(group ?? { id: groupId, memberIds: [], createdAt: '' }, bots)}?`,
            message: 'The group room is removed. Member bots and their messages are untouched.',
            destructive: true,
        }).then(ok => {
            if (!ok) return;
            removeGroup(groupId);
            if (activeThread.kind === 'group' && activeThread.groupId === groupId) {
                setActiveThread({ kind: 'team' });
            }
        });
    }, [groups, bots, activeThread, confirmDialog]);

    return {
        activeThread, setActiveThread,
        threadOpenedMap,
        bots, groups,
        isNewBotOpen, setIsNewBotOpen,
        isNewGroupOpen, setIsNewGroupOpen,
        groupEditTarget, setGroupEditTarget,
        selectBotThread, selectGroupThread,
        createBot, createGroup, updateGroupMembers,
        deleteBot, deleteGroup,
    };
};
