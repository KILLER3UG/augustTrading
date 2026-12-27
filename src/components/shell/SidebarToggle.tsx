/**
 * The button that shows and hides the left column. It is at the top, because a hidden column has no edge to click.
 * While hidden, it carries the dot for updates.
 */
import React from 'react';
import { PanelLeftClose, PanelLeftOpen } from '../shared/Icons';
import { useUpdateStatusDot } from '../shared/UpdateButton';

interface SidebarToggleProps {
    /** True when the rail is on screen. */
    expanded: boolean;
    onToggle: () => void;
}

const SidebarToggle: React.FC<SidebarToggleProps> = ({ expanded, onToggle }) => {
    const updateDot = useUpdateStatusDot();
    const Icon = expanded ? PanelLeftClose : PanelLeftOpen;
    // The name stays the same and `aria-pressed` has the state, so that screen readers get both. The tooltip says what
    // a click will do.
    const action = expanded ? 'Hide conversation · Ctrl+B' : 'Show conversation · Ctrl+B';
    return (
        <button
            type="button"
            data-testid={expanded ? 'shell-rail-collapse' : 'nav-rail-toggle-header'}
            onClick={onToggle}
            aria-label="Toggle sidebar"
            aria-pressed={expanded}
            title={action}
            aria-controls="nav-rail-panel"
            aria-keyshortcuts="Control+B Meta+B"
            className="relative -ml-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400"
        >
            <Icon className="h-4 w-4" aria-hidden="true" />
            {!expanded && updateDot && (
                <span data-testid="nav-update-dot-header" className="absolute -right-0.5 -top-0.5">
                    {updateDot}
                </span>
            )}
        </button>
    );
};

export default SidebarToggle;
