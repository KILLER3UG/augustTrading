/**
 * The column on the left: the switch between desk and chat, the list of conversations and the account row. It is the
 * same on every page. When it is closed, the header has the button to open it.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import SidebarToggle from './SidebarToggle';
import { AccountRow } from './shellChrome';
import { ConversationGroups } from './ConversationGroups';
import { LayoutPill } from './LayoutSwitch';
import type { AppSurface } from '../../hooks/useSurface';
import type { Conversation } from '../../types';
import { readConversationPins, toggleConversationPin } from '../../services/trade/conversationPins';

interface ShellRailProps {
    surface: AppSurface;
    onSelectSurface: (surface: AppSurface) => void;
    onNewChat: () => void;
    /** Not used here any more; kept so that the caller needs no change. */
    conversations: Conversation[];
    activeConversationId: string | null;
    onOpenConversation: (id: string) => void;
    onDeleteConversation: (id: string) => void;
    onClearConversation: (id: string) => void;
    activeUsername: string | null;
    onOpenSettings: () => void;
    /** The Customize row lands on a named Settings tab (Memory). */
    onOpenCustomize?: () => void;
    onOpenWatches?: () => void;
    onOpenActivity?: () => void;
    onRunDoctor?: () => void;
    onSwitchProfile?: () => void;
    onSelectProfile?: (username: string) => void;
    /** The dragged width of the conversation column; the whole rail is it. */
    width: number;
    isResizing: boolean;
    onResizeStart: (event: React.PointerEvent) => void;
    onResizeReset: () => void;
    /** Put the column away; the header's compact bar brings it back. */
    onCollapse: () => void;
    /** The profile write's state — the account row speaks only on ERROR. */
    saveStatus?: 'SAVED' | 'SAVING' | 'ERROR';
    /** Below the auto-collapse width the rail is a drawer over the content,
     *  not a column that squeezes it. */
    overlay?: boolean;
    onCloseOverlay?: () => void;
    /** On the desktop the title bar already has these buttons. */
    hideTopControls?: boolean;
}

const ShellRail: React.FC<ShellRailProps> = ({
    surface, onSelectSurface, onNewChat,
    conversations, activeConversationId, onOpenConversation,
    onDeleteConversation, onClearConversation,
    activeUsername, onOpenSettings, onOpenCustomize, onOpenWatches, onOpenActivity,
    onRunDoctor, onSwitchProfile, onSelectProfile,
    width, isResizing, onResizeStart, onResizeReset, onCollapse,
    saveStatus, overlay = false, onCloseOverlay, hideTopControls = false,
}) => {
    // The same list on every page.
    const railRef = useRef<HTMLElement | null>(null);
    // The pinned conversations. Read again when the trader or the length of the list changes.
    const [pinnedIds, setPinnedIds] = useState<ReadonlySet<string>>(
        () => new Set(readConversationPins(activeUsername ?? undefined)));
    useEffect(() => {
        setPinnedIds(new Set(readConversationPins(activeUsername ?? undefined)));
    }, [activeUsername, conversations.length]);
    const togglePin = useCallback((id: string) => {
        setPinnedIds(new Set(toggleConversationPin(id, activeUsername ?? undefined)));
    }, [activeUsername]);

    return (
        <>
            {overlay && (
                <button
                    type="button"
                    aria-label="Close navigation"
                    data-testid="shell-rail-backdrop"
                    onClick={onCloseOverlay}
                    className="motion-backdrop-in fixed inset-0 z-30 bg-black/60"
                />
            )}
            <aside
                ref={railRef}
                data-testid="shell-rail"
                data-expanded="true"
                aria-label="August navigation"
                style={{
                    width,
                    ...(overlay ? { maxWidth: 'calc(100vw - 24px)' } : null),
                }}
                className={`flex h-full bg-surface-backdrop ${
                    overlay
                        ? 'motion-drawer-left fixed inset-y-0 left-0 z-40 border-r border-hairline shadow-elevated'
                        : 'relative shrink-0'
                } ${isResizing ? '' : 'transition-[width] duration-150 ease-[var(--ease-out-expo)]'}`}
            >
                {/* The switch on top, the list, then the account row. The column has its own edge to drag. */}
                <div className="flex min-w-0 flex-1 flex-col" style={{ width }}>
                    {!hideTopControls && (
                        <div className="flex shrink-0 items-center gap-1 px-3 pb-2 pt-3">
                            <LayoutPill surface={surface} onSelectSurface={onSelectSurface} />
                            <span aria-hidden="true" className="flex-1" />
                            {/* The button to close the column, the same as in the header. */}
                            <SidebarToggle expanded onToggle={onCollapse} />
                        </div>
                    )}
                    <ConversationGroups
                        conversations={conversations}
                        activeConversationId={activeConversationId}
                        pinnedIds={pinnedIds}
                        onTogglePin={togglePin}
                        onNewChat={onNewChat}
                        onOpenConversation={onOpenConversation}
                        onDeleteConversation={onDeleteConversation}
                        onClearConversation={onClearConversation}
                        onOpenSettings={onOpenSettings}
                        onOpenCustomize={onOpenCustomize}
                        onOpenWatches={onOpenWatches}
                        onOpenActivity={onOpenActivity}
                    />
                    <AccountRow
                        expanded
                        activeUsername={activeUsername}
                        onOpenSettings={onOpenSettings}
                        onOpenActivity={onOpenActivity}
                        onNewChat={onNewChat}
                        onRunDoctor={onRunDoctor}
                        onSwitchProfile={onSwitchProfile}
                        onSelectProfile={onSelectProfile}
                        saveStatus={saveStatus}
                    />
                    <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label="Resize navigation"
                        data-testid="shell-rail-resize"
                        onPointerDown={onResizeStart}
                        onDoubleClick={onResizeReset}
                        title="Drag to resize · double-click to reset"
                        className="absolute inset-y-0 right-0 z-20 hidden w-1.5 cursor-col-resize touch-none items-center justify-center opacity-0 transition-opacity hover:opacity-100 md:flex"
                    >
                        <span aria-hidden="true" className="block h-10 w-0.5 rounded-full bg-zinc-600" />
                    </div>
                </div>
            </aside>
        </>
    );
};

export default React.memo(ShellRail);
