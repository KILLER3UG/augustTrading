/**
 * The frame of every panel on the right: tabs, the edge to drag, and its two forms. The content always stays alive,
 * also when hidden or behind another tab, so that a draft isn't lost. The width is only published as `--panel-w`; the
 * page decides whether to use it. While hidden the panel keeps its width and scroll position, so its container needs a
 * position of its own.
 */

import React, { useLayoutEffect, useRef } from 'react';
import { playMotion } from '../../utils/motion';
import { X } from '../shared/Icons';
import type { RightPanelDock, RightPanelPresentation } from '../../hooks/useRightPanel';

import { rovingKeyDown } from '../shared/rovingKeys';
interface RightPanelProps {
    presentation: RightPanelPresentation;
    isResizing: boolean;
    width: number;
    /** True while this specific panel is the visible one. */
    isActive: boolean;
    /** Hide, don't close: the children stay mounted, this just takes the box
     *  out of flow and makes it inert. */
    isHidden: boolean;
    docks: RightPanelDock[];
    openIds: string[];
    activeId: string | null;
    onSelectDock: (id: string) => void;
    onCloseDock: (id: string) => void;
    onResizeStart: (event: React.PointerEvent) => void;
    onResizeReset: () => void;
    /** Accessible name for the region; the visible tab strip is not enough. */
    label: string;
    children: React.ReactNode;
    className?: string;
    style?: React.CSSProperties;
    testId?: string;
    /**
     * The chat fills the window: no edge to drag, no tabs, and the text in a column in the middle. The content stays
     * alive.
     */
    focusMode?: boolean;
}

const RightPanel: React.FC<RightPanelProps> = ({
    presentation, isResizing, width, isActive, isHidden,
    docks, openIds, activeId,
    onSelectDock, onCloseDock, onResizeStart, onResizeReset,
    label, children, className, style, testId, focusMode = false,
}) => {
    const openDocks = docks.filter(d => openIds.includes(d.id));
    // When it opens, the content slides in from the right. Closing is instant. Only the content moves, not the panel's
    // width.
    const interiorRef = useRef<HTMLDivElement>(null);
    const wasHiddenRef = useRef(isHidden);
    useLayoutEffect(() => {
        if (wasHiddenRef.current && !isHidden) {
            playMotion(interiorRef.current, [
                { opacity: 0, transform: 'translate3d(12px, 0, 0)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0)' },
            ], { duration: 200 });
        }
        wasHiddenRef.current = isHidden;
    }, [isHidden]);
    const showStrip = !focusMode && openDocks.length > 1;

    return (
        <aside
            data-testid={testId}
            data-presentation={presentation}
            data-active={isActive ? 'true' : 'false'}
            data-hidden={isHidden ? 'true' : 'false'}
            aria-label={label}
            aria-hidden={isHidden || undefined}
            inert={isHidden ? true : undefined}
            style={{
                '--panel-w': `${width}px`,
                ...style,
                ...(isHidden ? {
                    /* With the same width as before, so that the scroll position stays. `display: none` would lose
                       it. */
                    position: 'absolute',
                    right: 0,
                    top: 0,
                    height: '100%',
                    width: `${width}px`,
                    visibility: 'hidden',
                    pointerEvents: 'none',
                    zIndex: -1,
                } : null),
            } as React.CSSProperties}
            /* No animation while dragging, or the edge would lag behind the mouse. */
            className={[
                presentation === 'fullscreen'
                    ? 'absolute inset-0 z-modal flex min-h-0 w-full flex-col bg-surface-panel'
                    : 'z-drawer flex min-h-0 shrink-0 flex-col',
                isResizing ? '' : 'transition-[width] duration-[150ms] ease-[var(--ease-snappy)]',
                className,
            ].filter(Boolean).join(' ')}
        >
            {showStrip && (
                <div
                    role="tablist" onKeyDown={rovingKeyDown({ role: 'tab', activate: true })}
                    aria-label={`${label} panels`}
                    data-testid="right-panel-tabs"
                    className="flex shrink-0 items-center gap-1 border-b border-hairline px-2 pt-2"
                >
                    {openDocks.map(dock => {
                        const selected = dock.id === activeId;
                        return (
                            <span key={dock.id} className="flex items-center">
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={selected} tabIndex={(selected) ? 0 : -1}
                                    onClick={() => onSelectDock(dock.id)}
                                    className={`rounded-t-lg px-2.5 py-1.5 text-ui-dense transition-colors ${
                                        selected
                                            ? 'bg-white/[0.06] text-zinc-100'
                                            : 'text-zinc-500 hover:bg-white/[0.04] hover:text-zinc-300'
                                    }`}
                                >
                                    {dock.label}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => onCloseDock(dock.id)}
                                    aria-label={`Close ${dock.label}`}
                                    className="rounded-control p-1 text-zinc-600 transition-colors hover:bg-white/[0.06] hover:text-zinc-200"
                                >
                                    <X className="h-3 w-3" aria-hidden="true" />
                                </button>
                            </span>
                        );
                    })}
                </div>
            )}

            <div ref={interiorRef} className="flex min-h-0 flex-1 flex-row">
                {/* Not when closed or full, where there is nothing to drag. */}
                {!focusMode && !isHidden && presentation === 'push' && (
                    <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={`Resize ${label}`}
                        onPointerDown={onResizeStart}
                        onDoubleClick={onResizeReset}
                        title="Drag to resize · double-click to reset"
                        /* A thin line, but wide enough to take hold of. */
                        className="group/resize hidden w-1.5 shrink-0 cursor-col-resize touch-none items-center justify-center border-l border-hairline text-zinc-600 transition-colors hover:text-zinc-300 lg:flex"
                    >
                        <span aria-hidden className="block h-6 w-px bg-current opacity-0 transition-opacity group-hover/resize:opacity-70" />
                    </div>
                )}

                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    {children}
                </div>
            </div>
        </aside>
    );
};

export default React.memo(RightPanel);