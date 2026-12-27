/** The column of drawing tools at the left of the chart. Zinc only; green and red are for long and short. */

import React, { useMemo, useState } from 'react';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import { CHART_RAIL_GROUPS, findCategoryForTool, type ChartRailCategory } from '../../services/trade/chartDeckCore';
import type { DrawTool } from '../../services/trade/chartDrawings';
import { ChevronLeftIcon, Eye, EyeOff, Lock, Magnet, Pin, Ruler, Trash2, Unlock } from '../shared/Icons';
import { RailButton } from './rail/RailButton';
import { RailFlyout, type OpenFlyout, type RailFlyoutProps } from './rail/RailFlyout';
import { renderRailToolIcon } from './rail/railToolIcon';

/** In CSS pixels. */
export const CHART_RAIL_WIDTH = 38;

const RailSep: React.FC = () => <span className="my-1 h-px w-5 shrink-0 bg-white/[0.06]" aria-hidden="true" />;

/** The small corner arrow that opens a button's menu. */
const FlyoutArrow: React.FC<{ testId: string; title: string; className: string; onToggle: (el: HTMLElement) => void }> = ({
    testId, title, className, onToggle,
}) => (
    <span
        data-testid={testId}
        title={title}
        onClick={(ev) => {
            ev.stopPropagation();
            onToggle(ev.currentTarget);
        }}
        className={`absolute bottom-0 right-0 flex h-3 w-3 cursor-pointer items-center justify-center text-[7px] leading-none text-zinc-600 ${className}hover:text-zinc-200`}
    >
        ▸
    </span>
);

interface ChartToolRailProps extends RailFlyoutProps {
    onSelectTool: (t: DrawTool) => void;
    /** Keep the tool after a shape is placed. */
    stayInDrawingMode: boolean;
    onToggleStayInDrawingMode: () => void;
    allLocked: boolean;
    onToggleLockAll: () => void;
    collapsed?: boolean;
    onToggleCollapsed?: () => void;
}

export const ChartToolRail: React.FC<ChartToolRailProps> = ({
    onSelectTool,
    stayInDrawingMode,
    onToggleStayInDrawingMode,
    allLocked,
    onToggleLockAll,
    collapsed = false,
    onToggleCollapsed,
    ...flyoutProps
}) => {
    const { tool, magnetMode, onMagnetModeChange, visibilityScope, onVisibilityScopeChange, userDrawingCount, agentDrawingCount } = flyoutProps;
    const [openFlyout, setOpenFlyout] = useState<OpenFlyout | null>(null);
    const [lastToolByCategory, setLastToolByCategory] = useState<Record<ChartRailCategory, DrawTool>>(() => {
        const init = {} as Record<ChartRailCategory, DrawTool>;
        for (const g of CHART_RAIL_GROUPS) init[g.category] = g.defaultTool;
        return init;
    });

    useEscapeClose(openFlyout !== null, () => setOpenFlyout(null));

    const activeCategory = useMemo(() => findCategoryForTool(tool), [tool]);

    if (collapsed) return null;

    const anchorFor = (el: HTMLElement): { top: number; left: number } => {
        const rect = el.getBoundingClientRect();
        const maxTop = Math.max(8, window.innerHeight - 230);
        return {
            top: Math.max(8, Math.min(maxTop, Math.round(rect.top))),
            left: Math.round(rect.right + 4),
        };
    };

    const pickTool = (category: ChartRailCategory, nextTool: DrawTool): void => {
        setLastToolByCategory(prev => ({ ...prev, [category]: nextTool }));
        onSelectTool(nextTool);
        setOpenFlyout(null);
    };

    const hiddenActive = visibilityScope !== 'all';
    const totalDrawings = userDrawingCount + agentDrawingCount;

    const renderGroupSlot = (category: ChartRailCategory): React.ReactNode => {
        const group = CHART_RAIL_GROUPS.find(g => g.category === category);
        if (!group) return null;
        const groupTool = activeCategory === group.category
            ? tool
            : (lastToolByCategory[group.category] ?? group.defaultTool);
        const def = group.tools.find(t => t.tool === groupTool) ?? group.tools[0];
        const isActive = activeCategory === group.category;
        const hasSubmenu = group.tools.length > 1;
        const flyoutOpen = openFlyout?.kind === 'group' && openFlyout.category === group.category;

        return (
            <div key={group.category} className="group/slot relative flex h-7 w-7 shrink-0 items-center justify-center">
                <RailButton
                    testId={def.testId}
                    title={def.title}
                    active={isActive}
                    onClick={() => {
                        setOpenFlyout(null);
                        if (group.category === 'cursor') {
                            onSelectTool('cursor');
                        } else {
                            onSelectTool(tool === def.tool ? 'cursor' : def.tool);
                        }
                    }}
                    onContextMenu={(ev) => {
                        if (!hasSubmenu) return;
                        ev.preventDefault();
                        const pos = anchorFor(ev.currentTarget);
                        setOpenFlyout({ kind: 'group', category: group.category, ...pos });
                    }}
                >
                    {renderRailToolIcon(def.tool)}
                </RailButton>
                {hasSubmenu && (
                    <FlyoutArrow
                        testId={`rail-group-chevron-${group.category}`}
                        title={`${group.label} tools (click corner or right-click)`}
                        className="transition-colors "
                        onToggle={el => setOpenFlyout(flyoutOpen ? null : { kind: 'group', category: group.category, ...anchorFor(el) })}
                    />
                )}
            </div>
        );
    };

    return (
        <>
            <div
                data-testid="chart-tool-rail"
                role="toolbar"
                aria-label="Chart drawing tools"
                style={{ width: CHART_RAIL_WIDTH }}
                className="relative z-20 flex h-full shrink-0 flex-col items-center gap-0.5 overflow-y-auto overflow-x-hidden border-r border-hairline bg-surface-page py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
                {renderGroupSlot('cursor')}
                {renderGroupSlot('lines')}
                {renderGroupSlot('fib')}
                {renderGroupSlot('zones')}
                {renderGroupSlot('position')}
                {renderGroupSlot('annotations')}

                <RailSep />

                <RailButton
                    testId="rail-tool-measure"
                    title="Measure / Ruler — Shift+Drag anywhere or drag to measure % / $ / bars"
                    ariaLabel="Measure / Ruler"
                    active={tool === 'measure'}
                    onClick={() => {
                        setOpenFlyout(null);
                        onSelectTool(tool === 'measure' ? 'cursor' : 'measure');
                    }}
                >
                    <Ruler className="h-3.5 w-3.5" aria-hidden="true" />
                </RailButton>

                <div className="relative flex h-7 w-7 shrink-0 items-center justify-center">
                    <RailButton
                        testId="rail-magnet"
                        title={`Magnet: ${magnetMode.toUpperCase()} — snaps to OHLC (hold Ctrl to flip)`}
                        ariaLabel={`Magnet mode (${magnetMode})`}
                        active={magnetMode !== 'off'}
                        onClick={() => {
                            setOpenFlyout(null);
                            onMagnetModeChange(magnetMode === 'off' ? 'weak' : magnetMode === 'weak' ? 'strong' : 'off');
                        }}
                    >
                        <Magnet className="h-3.5 w-3.5" aria-hidden="true" />
                        {magnetMode === 'strong' && (
                            <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-zinc-200" aria-hidden="true" />
                        )}
                    </RailButton>
                    <FlyoutArrow
                        testId="rail-magnet-chevron"
                        title="Magnet mode options"
                        className=""
                        onToggle={el => setOpenFlyout(openFlyout?.kind === 'magnet' ? null : { kind: 'magnet', ...anchorFor(el) })}
                    />
                </div>

                <RailButton
                    testId="rail-stay-drawing"
                    title={stayInDrawingMode ? 'Stay in drawing mode: ON' : 'Stay in drawing mode: OFF (returns to cursor after placing)'}
                    ariaLabel="Stay in drawing mode"
                    active={stayInDrawingMode}
                    onClick={onToggleStayInDrawingMode}
                >
                    <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                </RailButton>

                <span className="flex-1" aria-hidden="true" />

                {/* Nothing to lock, hide or clear until there is a drawing. A mode that is on can still be turned off. */}
                {(totalDrawings > 0 || allLocked || hiddenActive) && (<>
                <RailSep />

                <RailButton
                    testId="rail-lock-all"
                    title={allLocked ? 'Unlock all drawings' : 'Lock all drawings'}
                    ariaLabel={allLocked ? 'Unlock all drawings' : 'Lock all drawings'}
                    active={allLocked}
                    onClick={onToggleLockAll}
                >
                    {allLocked ? <Lock className="h-3.5 w-3.5" aria-hidden="true" /> : <Unlock className="h-3.5 w-3.5" aria-hidden="true" />}
                </RailButton>

                <div className="relative flex h-7 w-7 shrink-0 items-center justify-center">
                    <RailButton
                        testId="rail-toggle-hidden"
                        title={hiddenActive ? 'Show all drawings (Ctrl+Alt+H)' : 'Hide all drawings (Ctrl+Alt+H)'}
                        ariaLabel={hiddenActive ? 'Show all drawings' : 'Hide all drawings'}
                        active={hiddenActive}
                        onClick={() => {
                            setOpenFlyout(null);
                            onVisibilityScopeChange(hiddenActive ? 'all' : 'hide_all');
                        }}
                    >
                        {hiddenActive ? <EyeOff className="h-3.5 w-3.5" aria-hidden="true" /> : <Eye className="h-3.5 w-3.5" aria-hidden="true" />}
                    </RailButton>
                    <FlyoutArrow
                        testId="rail-visibility-chevron"
                        title="Visibility layer options"
                        className=""
                        onToggle={el => setOpenFlyout(openFlyout?.kind === 'visibility' ? null : { kind: 'visibility', ...anchorFor(el) })}
                    />
                </div>

                <RailButton
                    testId="rail-trash-menu"
                    title="Clear drawings…"
                    ariaLabel="Clear drawings options"
                    ariaExpanded={openFlyout?.kind === 'trash'}
                    disabled={totalDrawings === 0}
                    onClick={(ev) => {
                        if (openFlyout?.kind === 'trash') setOpenFlyout(null);
                        else setOpenFlyout({ kind: 'trash', ...anchorFor(ev.currentTarget) });
                    }}
                >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </RailButton>
                </>)}

                {onToggleCollapsed && (
                    <RailButton
                        testId="rail-collapse-toggle"
                        title="Hide drawing rail (Ctrl+Alt+D)"
                        ariaLabel="Hide drawing rail"
                        onClick={() => {
                            setOpenFlyout(null);
                            onToggleCollapsed();
                        }}
                        className="flex h-6 w-7 shrink-0 items-center justify-center rounded-control text-zinc-600 transition-colors hover:bg-white/[0.05] hover:text-zinc-300"
                    >
                        <ChevronLeftIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    </RailButton>
                )}
            </div>

            {/* Beside the rail and not in it, because the rail cuts off what overflows. */}
            {openFlyout && (
                <RailFlyout {...flyoutProps} open={openFlyout} onClose={() => setOpenFlyout(null)} onPickTool={pickTool} />
            )}
        </>
    );
};
