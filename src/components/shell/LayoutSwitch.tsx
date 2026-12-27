/**
 * The switch between Desk (chart and chat side by side) and Chat (only the chat). `aria-pressed` is the layout that is
 * on, `aria-current` the page; Alt+D can make them differ. `LayoutMiniToggle` in the header changes only the layout.
 */
import React, { useSyncExternalStore } from 'react';
import {
    getWorkspaceLayout, setWorkspaceLayout, subscribeWorkspaceLayout, type WorkspaceLayout,
} from '../../utils/workspaceLayout';
import type { AppSurface } from '../../hooks/useSurface';

const SEGMENTS: ReadonlyArray<{
    layout: WorkspaceLayout;
    surface: AppSurface;
    label: string;
    short: string;
    title: string;
    /** Written out in full, so that tests can search for it. */
    testId: string;
    miniTestId: string;
}> = [
    {
        layout: 'desk', surface: 'trade', label: 'Desk', short: 'D',
        title: 'Desk: Chart + AI copilot (Alt+D)',
        testId: 'layout-pill-desk', miniTestId: 'layout-pill-mini-desk',
    },
    {
        layout: 'chat', surface: 'agents', label: 'Chat', short: 'C',
        title: 'Chat: Focused conversation (Alt+D)',
        testId: 'layout-pill-chat', miniTestId: 'layout-pill-mini-chat',
    },
];

const useLayout = (): WorkspaceLayout =>
    useSyncExternalStore(subscribeWorkspaceLayout, getWorkspaceLayout, getWorkspaceLayout);

interface LayoutPillProps {
    surface: AppSurface;
    /** Present in the sidebar: a segment also lands its surface, so the pill
     *  is the one switcher the merged rail carries. */
    onSelectSurface?: (surface: AppSurface) => void;
    /** The surface the rail is currently showing (drives `aria-current`). */
}

export const LayoutPill: React.FC<LayoutPillProps> = ({ surface, onSelectSurface }) => {
    const layout = useLayout();
    return (
        <div
            role="group"
            aria-label="Workspace layout"
            data-testid="layout-pill"
            className="flex items-center gap-0.5"
        >
            {SEGMENTS.map((s) => (
                <button
                    key={s.layout}
                    type="button"
                    onClick={() => {
                        setWorkspaceLayout(s.layout);
                        onSelectSurface?.(s.surface);
                    }}
                    aria-pressed={layout === s.layout}
                    aria-current={surface === s.surface ? 'page' : undefined}
                    title={s.title}
                    data-testid={s.testId}
                    className={`relative flex h-7 min-w-6 items-center justify-center rounded-control px-2.5 text-ui-sm font-medium transition-colors ${
                        layout === s.layout
                            ? 'text-zinc-100 after:absolute after:inset-x-2.5 after:bottom-0 after:h-px after:bg-zinc-100'
                            : 'text-zinc-500 hover:text-zinc-300'
                    }`}
                >
                    {s.label}
                </button>
            ))}
        </div>
    );
};

interface LayoutMiniToggleProps {
    surface?: AppSurface;
    onSelectSurface?: (surface: AppSurface) => void;
}

/** The small form for the header and the title bar. */
export const LayoutMiniToggle: React.FC<LayoutMiniToggleProps> = ({ surface, onSelectSurface }) => {
    const layout = useLayout();
    return (
        <div
            role="group"
            aria-label="Workspace layout"
            data-testid="layout-pill-mini"
            className="flex items-center gap-0.5"
        >
            {SEGMENTS.map((s) => (
                <button
                    key={s.layout}
                    type="button"
                    onClick={() => {
                        setWorkspaceLayout(s.layout);
                        onSelectSurface?.(s.surface);
                    }}
                    aria-pressed={layout === s.layout}
                    aria-current={surface && surface === s.surface ? 'page' : undefined}
                    title={s.title}
                    data-testid={s.miniTestId}
                    className={`relative flex h-6 min-w-6 items-center justify-center rounded-control px-2.5 text-ui-xs font-medium transition-colors ${
                        layout === s.layout
                            ? 'text-zinc-100 after:absolute after:inset-x-2.5 after:bottom-0 after:h-px after:bg-zinc-100'
                            : 'text-zinc-500 hover:text-zinc-300'
                    }`}
                >
                    {s.label}
                </button>
            ))}
        </div>
    );
};
