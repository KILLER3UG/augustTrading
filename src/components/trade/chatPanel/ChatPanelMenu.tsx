/** The ⋯ menu in the chat panel's title row. */

import React from 'react';
import type { AgentBot } from '../../../services/agents/agentRoster';
import { PANEL_MAX_MODELS } from '../../../services/trade/chatSessions';
import type { ChatSession } from '../../../services/trade/chatSessionTypes';
import * as chatStore from '../../../services/trade/chatStore';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { PanelRightOpen } from '../../shared/Icons';

export interface ChatPanelMenuActions {
    activeSession: ChatSession;
    sessions: ChatSession[];
    entries: LiveEntry[];
    isChatFocus: boolean;
    canRerun: boolean;
    onRerun: (userEntryId: string) => void;
    onEditSeats: () => void;
    onNewBot: () => void;
    bots: AgentBot[];
    onOpenBot: (botId: string) => void;
    onNewGroup?: () => void;
    /** Rooms that can be opened here. Empty when the host cannot show one. */
    groups: ReadonlyArray<{ id: string; name: string }>;
    expanded?: boolean;
    /** Missing where there is no chart to cover. */
    onToggleExpanded?: () => void;
    onToggleUtilityRail?: () => void;
    utilityRailOpen?: boolean;
}

interface ChatPanelMenuProps extends ChatPanelMenuActions {
    transcriptViewMode: string;
    cycleViewMode: () => void;
    onNewPanel: () => void;
    onClose: () => void;
}

const ChatPanelMenu: React.FC<ChatPanelMenuProps> = ({
    activeSession, sessions, entries, isChatFocus, canRerun, onRerun, onEditSeats, onNewBot, bots, onOpenBot,
    onNewGroup, groups, expanded, onToggleExpanded, onToggleUtilityRail, utilityRailOpen,
    transcriptViewMode, cycleViewMode, onNewPanel, onClose,
}) => {
    const isPanel = activeSession.kind === 'panel';
    const lastUser = [...entries].reverse().find(x => x.role === 'user' && x.text && x.text !== '(chart screenshot)');
    const openGroup = (id: string, name: string): void => {
        onClose();
        const existing = sessions.find(s => s.groupId === id);
        if (existing) chatStore.setActiveId(existing.id);
        else chatStore.addSession({ kind: 'group', title: name, groupId: id });
    };
    return (
        <>
            <div className="fixed inset-0 z-shield" aria-hidden onClick={() => onClose()} />
            <div className="motion-popover-down absolute right-0 top-9 z-shield max-h-96 w-56 overflow-y-auto rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated" data-testid="chat-new-menu">
                {/* Stays open, so the three modes can be stepped through. */}
                <button type="button" onClick={cycleViewMode}
                    data-testid="transcript-view-mode-pill"
                    data-view-mode={transcriptViewMode}
                    aria-label={`Transcript view mode: ${transcriptViewMode}`}
                    className="flex w-full items-center justify-between rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                    <span>Transcript · <span className="font-figure text-zinc-400">{transcriptViewMode}</span></span>
                    <span className="text-ui-2xs text-zinc-600">Ctrl+O</span>
                </button>
                <button type="button" onClick={() => { onClose(); onToggleUtilityRail?.(); }}
                    aria-label={utilityRailOpen ? 'Close utility panel' : 'Open utility panel'}
                    aria-expanded={!!utilityRailOpen}
                    data-testid="utility-rail-open"
                    className="flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                    <PanelRightOpen className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" />
                    {utilityRailOpen ? 'Close utility panel' : 'Utility panel'}
                </button>
                <div className="my-1 border-t border-hairline" aria-hidden="true" />
                {isPanel && (
                    <button type="button" onClick={() => { onClose(); onEditSeats(); }}
                        className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                        Panel models <span className="text-zinc-600">· {activeSession.panelModels?.length ?? 0}/{PANEL_MAX_MODELS}</span>
                    </button>
                )}
                <button type="button"
                    onClick={() => { onClose(); if (lastUser) onRerun(lastUser.id); }}
                    disabled={!canRerun || !lastUser}
                    data-testid="dock-rerun"
                    className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06] disabled:opacity-40">
                    Re-run last question
                </button>
                {onToggleExpanded && !isChatFocus && (
                    <button type="button" onClick={() => { onClose(); onToggleExpanded(); }}
                        className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                        {expanded ? 'Shrink back' : 'Expand over chart'}
                    </button>
                )}
                <div className="my-1 border-t border-hairline" />
                <p className="px-2 py-0.5 text-ui-2xs text-zinc-600">{isChatFocus ? 'Multi-model & rooms' : 'Start'}</p>
                <button type="button" onClick={() => onNewPanel()} className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                    New panel <span className="text-zinc-600">· up to {PANEL_MAX_MODELS} models</span>
                </button>
                <button type="button" onClick={() => { onClose(); onNewBot(); }}
                    data-testid="new-agent-option"
                    className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                    New agent <span className="text-zinc-600">· create a roster bot</span>
                </button>
                {onNewGroup && (
                    <button type="button" onClick={() => { onClose(); onNewGroup(); }}
                        data-testid="new-group-option"
                        className="block w-full rounded-control px-2 py-1.5 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.06]">
                        New room <span className="text-zinc-600">· create a group</span>
                    </button>
                )}
                {groups.slice(0, 6).map(g => (
                    <button key={g.id} type="button"
                        onClick={() => openGroup(g.id, g.name)}
                        className="block w-full truncate rounded-control px-2 py-1 text-left text-ui-dense text-zinc-400 hover:bg-white/[0.06]" title={g.name}>
                        {g.name} <span className="text-zinc-600">· room</span>
                    </button>
                ))}
                {bots.slice(0, 6).map(b => (
                    <button key={b.id} type="button" onClick={() => onOpenBot(b.id)}
                        className="block w-full truncate rounded-control px-2 py-1 text-left text-ui-dense text-zinc-400 hover:bg-white/[0.06]" title={b.name}>
                        {b.name} <span className="text-zinc-600">· as bot</span>
                    </button>
                ))}
            </div>
        </>
    );
};

export default ChatPanelMenu;
