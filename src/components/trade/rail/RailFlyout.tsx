import React from 'react';
import {
    CHART_RAIL_GROUPS,
    type ChartRailCategory,
    type DrawingVisibilityScope,
    type MagnetMode,
} from '../../../services/trade/chartDeckCore';
import type { DrawTool } from '../../../services/trade/chartDrawings';
import { TONE, toneClass } from '../../../utils/runStatus';
import { StarIcon } from '../../shared/Icons';
import { focusFirstMenuItem, rovingKeyDown } from '../../shared/rovingKeys';
import { RailButton } from './RailButton';
import { renderRailToolIcon } from './railToolIcon';

export type OpenFlyout = { top: number; left: number } & (
    | { kind: 'group'; category: ChartRailCategory }
    | { kind: 'magnet' | 'visibility' | 'trash' }
);

export interface RailFlyoutProps {
    tool: DrawTool;
    /** Tools on the floating favorites bar. */
    favorites: ReadonlyArray<DrawTool>;
    onToggleFavorite: (t: DrawTool) => void;
    magnetMode: MagnetMode;
    onMagnetModeChange: (mode: MagnetMode) => void;
    visibilityScope: DrawingVisibilityScope;
    onVisibilityScopeChange: (scope: DrawingVisibilityScope) => void;
    userDrawingCount: number;
    agentDrawingCount: number;
    onClearAgentDrawings?: () => void;
    onClearUserDrawings?: () => void;
    onClearAllDrawings?: () => void;
}

const MAGNET_MODES = [
    { mode: 'off', label: 'Off', hint: 'Free' },
    { mode: 'weak', label: 'Weak Magnet', hint: '12px' },
    { mode: 'strong', label: 'Strong Magnet', hint: '36px' },
] as const;

const VISIBILITY_SCOPES = [
    { scope: 'all', label: 'Show All Layers', hint: '' },
    { scope: 'hide_all', label: 'Hide All', hint: 'Ctrl+Alt+H' },
    { scope: 'hide_ai', label: 'Hide AI Levels Only', hint: '' },
    { scope: 'hide_user', label: 'Hide User Drawings Only', hint: '' },
] as const;

const FlyoutMenu: React.FC<{
    at: OpenFlyout;
    testId: string;
    title: string;
    width?: string;
    titleClass?: string;
    children: React.ReactNode;
}> = ({ at, testId, title, width = 'w-52', titleClass = '', children }) => (
    <div
        data-testid={testId}
        role="menu"
        onKeyDown={rovingKeyDown({ role: 'menuitem' })}
        ref={focusFirstMenuItem}
        style={{ top: at.top, left: at.left }}
        className={`fixed z-flyout ${width} rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated`}
    >
        <div className={`px-2 py-1 font-figure text-ui-2xs ${titleClass}text-zinc-500`}>{title}</div>
        {children}
    </div>
);

/** One choice in a menu where a single choice is on. */
const ChoiceItem: React.FC<{
    testId: string;
    label: string;
    hint: string;
    hintClass: string;
    chosen: boolean;
    onChoose: () => void;
}> = ({ testId, label, hint, hintClass, chosen, onChoose }) => (
    <RailButton
        role="menuitemradio"
        ariaChecked={chosen}
        testId={testId}
        onClick={onChoose}
        className={`flex w-full items-center justify-between rounded-control px-2 py-1.5 text-ui-dense transition-colors ${
            chosen ? 'bg-white/[0.08] text-zinc-100' : 'text-zinc-300 hover:bg-white/[0.04]'
        }`}
    >
        <span>{label}</span>
        {hint && <span className={`font-figure text-ui-2xs ${hintClass}`}>{hint}</span>}
    </RailButton>
);

const ClearItem: React.FC<{
    testId: string;
    label: string;
    count: number;
    onClear?: () => void;
    onClose: () => void;
    danger?: boolean;
}> = ({ testId, label, count, onClear, onClose, danger = false }) => (
    <RailButton
        role="menuitem"
        testId={testId}
        disabled={count === 0 || !onClear}
        onClick={() => {
            onClear?.();
            onClose();
        }}
        className={`flex w-full items-center justify-between rounded-control px-2 py-1.5 text-ui-dense ${
            danger ? toneClass('negative') : 'text-zinc-300'
        } transition-colors ${danger ? TONE.negative.hoverSurface : 'hover:bg-white/[0.05]'} disabled:opacity-30`}
    >
        <span>{label}</span>
        <span className={`font-figure text-ui-2xs${danger ? '' : ' text-zinc-500'}`}>{count}</span>
    </RailButton>
);

const ToolGroupMenu: React.FC<Pick<RailFlyoutProps, 'tool' | 'favorites' | 'onToggleFavorite'> & {
    at: OpenFlyout;
    category: ChartRailCategory;
    onPickTool: (category: ChartRailCategory, tool: DrawTool) => void;
}> = ({ at, category, tool, favorites, onToggleFavorite, onPickTool }) => {
    const grp = CHART_RAIL_GROUPS.find(g => g.category === category);
    if (!grp) return null;
    return (
        <FlyoutMenu at={at} testId={`drawing-flyout-${grp.category}`} title={grp.label} titleClass="first-letter:uppercase ">
            {grp.tools.map(t => {
                const active = tool === t.tool;
                const starred = favorites.includes(t.tool);
                return (
                    <div
                        key={t.tool}
                        className={`flex items-center gap-1 rounded-control pr-1 transition-colors ${
                            active ? 'bg-white/[0.08] text-zinc-100' : 'text-zinc-300 hover:bg-white/[0.04]'
                        }`}
                    >
                        <RailButton
                            role="menuitem"
                            testId={`flyout-tool-${t.tool}`}
                            onClick={() => onPickTool(grp.category, t.tool)}
                            className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-ui-dense"
                        >
                            <span className="shrink-0 text-zinc-400">{renderRailToolIcon(t.tool)}</span>
                            <span className="min-w-0 flex-1 truncate">{t.label}</span>
                            {t.hotkey && (
                                <span className="shrink-0 font-figure text-ui-2xs text-zinc-600">{t.hotkey}</span>
                            )}
                        </RailButton>
                        {t.starrable && (
                            <RailButton
                                testId={`rail-star-${t.tool}`}
                                title={starred ? 'Remove from favorites bar' : 'Pin to favorites bar'}
                                ariaLabel={starred ? `Unstar ${t.label}` : `Star ${t.label}`}
                                active={starred}
                                onClick={(ev) => {
                                    ev.stopPropagation();
                                    onToggleFavorite(t.tool);
                                }}
                                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-control transition-colors ${
                                    starred
                                        ? 'text-zinc-100 hover:bg-white/[0.08]'
                                        : 'text-zinc-600 hover:bg-white/[0.06] hover:text-zinc-300'
                                }`}
                            >
                                <StarIcon
                                    className={`h-3 w-3 ${starred ? 'fill-zinc-200 text-zinc-200' : ''}`}
                                    aria-hidden="true"
                                />
                            </RailButton>
                        )}
                    </div>
                );
            })}
        </FlyoutMenu>
    );
};

/** The menu open beside the rail. A click anywhere else closes it. */
export const RailFlyout: React.FC<RailFlyoutProps & {
    open: OpenFlyout;
    onClose: () => void;
    onPickTool: (category: ChartRailCategory, tool: DrawTool) => void;
}> = ({ open, onClose, onPickTool, ...rail }) => {
    const { userDrawingCount, agentDrawingCount } = rail;
    return (
        <>
            <div className="fixed inset-0 z-shield" aria-hidden="true" onClick={onClose} />
            {open.kind === 'group' && <ToolGroupMenu {...rail} at={open} category={open.category} onPickTool={onPickTool} />}
            {open.kind === 'magnet' && (
                <FlyoutMenu at={open} testId="drawing-flyout-magnet" title="Magnet (Ctrl flips)" width="w-48">
                    {MAGNET_MODES.map(({ mode, label, hint }) => (
                        <ChoiceItem
                            key={mode}
                            testId={`magnet-mode-${mode}`}
                            label={label}
                            hint={hint}
                            hintClass="text-zinc-500"
                            chosen={rail.magnetMode === mode}
                            onChoose={() => { rail.onMagnetModeChange(mode); onClose(); }}
                        />
                    ))}
                </FlyoutMenu>
            )}
            {open.kind === 'visibility' && (
                <FlyoutMenu at={open} testId="drawing-flyout-visibility" title="Drawing Visibility">
                    {VISIBILITY_SCOPES.map(({ scope, label, hint }) => (
                        <ChoiceItem
                            key={scope}
                            testId={`visibility-scope-${scope}`}
                            label={label}
                            hint={hint}
                            hintClass="text-zinc-600"
                            chosen={rail.visibilityScope === scope}
                            onChoose={() => { rail.onVisibilityScopeChange(scope); onClose(); }}
                        />
                    ))}
                </FlyoutMenu>
            )}
            {open.kind === 'trash' && (
                <FlyoutMenu at={open} testId="drawing-flyout-trash" title="Clear Drawings">
                    <ClearItem testId="rail-clear-ai" label="Clear AI Drawings" count={agentDrawingCount} onClear={rail.onClearAgentDrawings} onClose={onClose} />
                    <ClearItem testId="rail-clear-user" label="Clear User Drawings" count={userDrawingCount} onClear={rail.onClearUserDrawings} onClose={onClose} />
                    <ClearItem testId="rail-clear-all" label="Clear All" count={userDrawingCount + agentDrawingCount} onClear={rail.onClearAllDrawings} onClose={onClose} danger />
                </FlyoutMenu>
            )}
        </>
    );
};
