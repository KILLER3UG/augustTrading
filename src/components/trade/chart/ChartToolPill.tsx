/** The chart's floating toolbar: studies, candle style, undo, drawings list, snapshot, focus and settings. */

import React, { useMemo, useState } from 'react';
import type { ChartDrawing } from '../../../services/trade/chartDrawings';
import { CHART_INDICATOR_REGISTRY, offerableIndicatorIds } from '../../../services/trade/chartIndicatorRegistry';
import {
    CHART_INDICATOR_LABELS, type ChartIndicatorId, type ChartIndicatorSettings,
} from '../../../services/trade/chartIndicatorSettings';
import { Camera, Layers, Maximize2, Minimize2, Redo2, RotateCcw, Settings, Undo2 } from '../../shared/Icons';
import { focusFirstMenuItem, rovingKeyDown } from '../../shared/rovingKeys';
import { ChartObjectTreePopover } from '../ChartObjectTreePopover';
import type { CandleDisplayStyle } from './chartTypes';

interface ChartToolPillProps {
    axisW: number;
    indicatorsOn: boolean;
    visibleStudies: ChartIndicatorSettings['visible'];
    onToggleStudy: (id: ChartIndicatorId) => void;
    candleStyle: CandleDisplayStyle;
    onCandleStyleChange: (style: CandleDisplayStyle) => void;
    canUndo: boolean;
    canRedo: boolean;
    onUndo: () => void;
    onRedo: () => void;
    onSnapshot: () => void;
    chartFocus: boolean;
    onToggleChartFocus?: () => void;
    status: 'loading' | 'live' | 'unavailable';
    userDrawings: ChartDrawing[];
    modelDrawings: ChartDrawing[];
    selectedId: string | null;
    onSelectDrawing: (id: string | null) => void;
    onToggleVisibility: (id: string) => void;
    onToggleLock: (id: string) => void;
    onRenameDrawing: (id: string, label: string) => void;
    onDeleteDrawing: (id: string) => void;
    showGrid: boolean;
    onToggleGrid: () => void;
    railCollapsed: boolean;
    onToggleRail: () => void;
    onResetView: () => void;
}

export const ChartToolPill: React.FC<ChartToolPillProps> = ({
    axisW, indicatorsOn, visibleStudies, onToggleStudy, candleStyle, onCandleStyleChange, canUndo, canRedo, onUndo, onRedo,
    onSnapshot, chartFocus, onToggleChartFocus, status, userDrawings, modelDrawings, selectedId, onSelectDrawing,
    onToggleVisibility, onToggleLock, onRenameDrawing, onDeleteDrawing, showGrid, onToggleGrid, railCollapsed, onToggleRail,
    onResetView,
}) => {
    const [indicatorMenuOpen, setIndicatorMenuOpen] = useState(false);
    const [objectTreeOpen, setObjectTreeOpen] = useState(false);
    const [chartSettingsOpen, setChartSettingsOpen] = useState(false);
    const toolbarPinned = indicatorMenuOpen || objectTreeOpen || chartSettingsOpen;
    const activeStudyIds = useMemo(() => offerableIndicatorIds.filter(id => visibleStudies[id]), [visibleStudies]);

    // Shown on hover or focus, or while one of its menus is open. Opacity only: a transform would trap the
    // menus' full-screen backdrops. The right margin keeps it off the price axis.
    return (
        <div
            data-testid="chart-floating-toolbar"
            style={{ marginRight: Math.max(56, axisW) }}
            className={`ml-auto flex flex-nowrap items-center gap-0.5 rounded-card border border-hairline bg-surface-panel/95 px-1.5 py-1 shadow-elevated transition-opacity duration-150 motion-reduce:transition-none ${
                toolbarPinned
                    ? 'pointer-events-auto opacity-100'
                    : 'pointer-events-none opacity-0 group-hover/chart:pointer-events-auto group-hover/chart:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100'
            }`}
        >
            <div className="relative shrink-0">
                <button type="button" onClick={() => setIndicatorMenuOpen(v => !v)} aria-pressed={indicatorsOn}
                    aria-expanded={indicatorMenuOpen} title="Chart studies"
                    className={`inline-flex h-6 min-w-6 items-center whitespace-nowrap rounded-control px-1.5 text-ui-dense font-medium transition-colors ${
                        indicatorsOn
                            ? 'bg-white/[0.06] text-zinc-100'
                            : 'text-zinc-500 hover:bg-white/[0.05] hover:text-zinc-200'
                    }`}>
                    ƒ Studies
                </button>
                {indicatorMenuOpen && (
                    <>
                        <button type="button" aria-hidden="true" tabIndex={-1}
                            onClick={() => setIndicatorMenuOpen(false)}
                            className="fixed inset-0 z-20 cursor-default" />
                        <div role="menu" onKeyDown={rovingKeyDown({ role: 'menuitem' })} ref={focusFirstMenuItem} data-testid="chart-indicator-menu"
                            className="motion-popover-down absolute left-0 top-full z-30 mt-1 w-44 rounded-card border border-hairline bg-surface-panel py-1 shadow-elevated">
                            {offerableIndicatorIds.map(id => {
                                const on = visibleStudies[id];
                                return (
                                    <button key={id} type="button" role="menuitemcheckbox" aria-checked={on}
                                        onClick={() => onToggleStudy(id)}
                                        className="flex min-h-6 w-full items-center gap-2 px-2 py-1 text-left text-ui-dense text-zinc-300 hover:bg-white/[0.05]">
                                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${on ? 'bg-zinc-200' : 'bg-zinc-700'}`} />
                                        <span className="flex-1">{CHART_INDICATOR_LABELS[id]}</span>
                                        {CHART_INDICATOR_REGISTRY[id].delivery === 'sub-series' && (
                                            <span className="text-ui-micro text-zinc-600">pane</span>
                                        )}
                                    </button>
                                );
                            })}
                        </div>
                    </>
                )}
            </div>

            {/* Candle style cycle: Candles / Hollow / Line */}
            <button
                type="button"
                data-testid="chart-candle-style"
                title="Cycle candle style (Candles / Hollow / Line)"
                onClick={() => onCandleStyleChange(candleStyle === 'candles' ? 'hollow' : candleStyle === 'hollow' ? 'line' : 'candles')}
                className="inline-flex h-6 min-w-6 shrink-0 items-center whitespace-nowrap rounded-control px-1.5 text-ui-dense font-medium text-zinc-500 transition-colors hover:bg-white/[0.05] hover:text-zinc-200"
            >
                {candleStyle === 'candles' ? 'Candles' : candleStyle === 'hollow' ? 'Hollow' : 'Line'}
            </button>

            <span className="mx-0.5 h-3.5 border-l border-hairline" aria-hidden="true" />

            {/* Right utility cluster */}
            <div className="relative flex shrink-0 items-center gap-0.5">
                <button
                    type="button"
                    data-testid="rail-undo"
                    title="Undo last drawing (Ctrl+Z)"
                    aria-label="Undo last drawing (Ctrl+Z)"
                    disabled={!canUndo}
                    onClick={onUndo}
                    className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-white/[0.05] hover:text-zinc-200 disabled:opacity-30 disabled:hover:bg-transparent"
                >
                    <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    data-testid="rail-redo"
                    title="Redo drawing (Ctrl+Y)"
                    aria-label="Redo drawing (Ctrl+Y)"
                    disabled={!canRedo}
                    onClick={onRedo}
                    className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-white/[0.05] hover:text-zinc-200 disabled:opacity-30 disabled:hover:bg-transparent"
                >
                    <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    data-testid="chart-object-tree-btn"
                    aria-expanded={objectTreeOpen}
                    title="Object Tree (AI levels, drawings, studies)"
                    aria-label="Chart object tree"
                    onClick={() => { setChartSettingsOpen(false); setObjectTreeOpen(v => !v); }}
                    className={`flex h-6 w-6 items-center justify-center rounded-control transition-colors ${
                        objectTreeOpen ? 'bg-white/[0.08] text-zinc-100' : 'text-zinc-500 hover:bg-white/[0.05] hover:text-zinc-200'
                    }`}
                >
                    <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button
                    type="button"
                    data-testid="chart-snapshot-btn"
                    title="Snapshot chart to Chat composer"
                    aria-label="Snapshot chart to Chat"
                    onClick={onSnapshot}
                    className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-white/[0.05] hover:text-zinc-200"
                >
                    <Camera className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                {onToggleChartFocus && (
                    <button
                        type="button"
                        data-testid="chart-focus-toggle"
                        aria-pressed={chartFocus}
                        title={chartFocus ? 'Exit Full-Chart Focus (Ctrl+\\)' : 'Full-Chart Focus (Ctrl+\\)'}
                        aria-label={chartFocus ? 'Exit Full-Chart Focus' : 'Full-Chart Focus'}
                        onClick={onToggleChartFocus}
                        className={`flex h-6 w-6 items-center justify-center rounded-control transition-colors ${
                            chartFocus ? 'bg-white/[0.08] text-zinc-100' : 'text-zinc-500 hover:bg-white/[0.05] hover:text-zinc-200'
                        }`}
                    >
                        {chartFocus
                            ? <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                            : <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />}
                    </button>
                )}
                <button
                    type="button"
                    data-testid="chart-settings-btn"
                    aria-expanded={chartSettingsOpen}
                    title="Chart display settings"
                    aria-label="Chart settings"
                    onClick={() => { setObjectTreeOpen(false); setChartSettingsOpen(v => !v); }}
                    className={`flex h-6 w-6 items-center justify-center rounded-control transition-colors ${
                        chartSettingsOpen ? 'bg-white/[0.08] text-zinc-100' : 'text-zinc-500 hover:bg-white/[0.05] hover:text-zinc-200'
                    }`}
                >
                    <Settings className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <span className={`ml-1 h-1.5 w-1.5 rounded-full ${status === 'live' ? 'bg-zinc-300' : status === 'loading' ? 'animate-pulse bg-zinc-500' : 'bg-zinc-600'}`} aria-label={`chart ${status}`} />

                <ChartObjectTreePopover
                    open={objectTreeOpen}
                    onClose={() => setObjectTreeOpen(false)}
                    userDrawings={userDrawings}
                    modelDrawings={modelDrawings}
                    activeStudies={activeStudyIds}
                    selectedId={selectedId}
                    onSelectDrawing={onSelectDrawing}
                    onToggleVisibility={onToggleVisibility}
                    onToggleLock={onToggleLock}
                    onRenameDrawing={onRenameDrawing}
                    onDeleteDrawing={onDeleteDrawing}
                    onToggleStudy={onToggleStudy}
                />

                {chartSettingsOpen && (
                    <>
                        <div className="fixed inset-0 z-shield" aria-hidden="true" onClick={() => setChartSettingsOpen(false)} />
                        <div
                            data-testid="chart-settings-popover"
                            role="menu" onKeyDown={rovingKeyDown({ role: 'menuitem' })} ref={focusFirstMenuItem}
                            className="motion-popover-down absolute right-0 top-full z-flyout mt-1 w-48 rounded-card border border-hairline bg-surface-panel p-1.5 shadow-elevated"
                        >
                            <button
                                type="button"
                                role="menuitemcheckbox"
                                aria-checked={showGrid}
                                onClick={onToggleGrid}
                                className="flex w-full items-center justify-between rounded-control px-2 py-1.5 text-ui-dense text-zinc-300 hover:bg-white/[0.05]"
                            >
                                <span>Grid lines</span>
                                <span className="font-figure text-ui-2xs text-zinc-500">{showGrid ? 'On' : 'Off'}</span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => { onToggleRail(); setChartSettingsOpen(false); }}
                                className="flex w-full items-center justify-between rounded-control px-2 py-1.5 text-ui-dense text-zinc-300 hover:bg-white/[0.05]"
                            >
                                <span>{railCollapsed ? 'Show drawing rail' : 'Hide drawing rail'}</span>
                                <span className="font-figure text-ui-2xs text-zinc-500">Ctrl+Alt+D</span>
                            </button>
                            <button
                                type="button"
                                role="menuitem"
                                onClick={() => { onResetView(); setChartSettingsOpen(false); }}
                                className="flex w-full items-center justify-between rounded-control px-2 py-1.5 text-ui-dense text-zinc-300 hover:bg-white/[0.05]"
                            >
                                <span className="flex items-center gap-1.5">
                                    <RotateCcw className="h-3 w-3 text-zinc-400" aria-hidden="true" />
                                    Reset view
                                </span>
                                <span className="font-figure text-ui-2xs text-zinc-500">Alt+R</span>
                            </button>
                        </div>
                    </>
                )}
            </div>
        </div>
    );
};
