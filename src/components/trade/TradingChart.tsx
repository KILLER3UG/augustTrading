/**
 * The price chart: candles, studies, drawings and the tools around them.
 *
 * Drawn here with lightweight-charts and the exchange's candles. The desktop app's security policy blocks an embedded
 * TradingView chart. Drawings are saved by time and price, so they stay on their candles. The work is in `chart/hooks/`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DrawingVisibilityScope, MagnetMode } from '../../services/trade/chartDeckCore';
import { DRAW_COLORS, type ChartDrawing, type DrawTool } from '../../services/trade/chartDrawings';
import { countHiddenLowerTf, type PriceScaleMode } from '../../services/trade/chartGeometry';
import { countAgentDrawings } from '../../services/trade/drawingCommandStack';
import { fmtChartPrice } from '../../utils/axisPriceFormat';
import { ChartContextMenu } from './ChartContextMenu';
import { ChartFavoritesBar } from './ChartFavoritesBar';
import { createHoverReadout, HoverCrossTag, HoverLegend, PriceAxisPlusButton, type HoverReadout } from './ChartHoverReadouts';
import { CHART_RAIL_WIDTH, ChartToolRail } from './ChartToolRail';
import {
    ChartNotice, LowerTfButton, MeasureLabel, PaperDragLabel, RailExpandButton, VerdictChip, type PaperDragPreview,
} from './chart/ChartOverlays';
import { DayStatsRow, DraftReadout, LastPriceTag } from './chart/ChartReadouts';
import type { TradingChartProps } from './chart/chartProps';
import { ChartToolPill } from './chart/ChartToolPill';
import type { CandleDisplayStyle, ChartScaleMode } from './chart/chartTypes';
import { DrawingEditors, type InspectorState, type TextEditState } from './chart/DrawingEditors';
import { askAugust, attachPng, useChartActions } from './chart/hooks/useChartActions';
import { useChartAppearance } from './chart/hooks/useChartAppearance';
import { useChartCandles } from './chart/hooks/useChartCandles';
import { useChartCoordinates } from './chart/hooks/useChartCoordinates';
import { useChartHandle } from './chart/hooks/useChartHandle';
import { useChartInstance } from './chart/hooks/useChartInstance';
import { useChartNotice } from './chart/hooks/useChartNotice';
import { useChartRefs, useLatestRefs } from './chart/hooks/useChartRefs';
import { useChartShortcuts } from './chart/hooks/useChartShortcuts';
import { useChartStudies, useStudyPaint } from './chart/hooks/useChartStudies';
import { useCursorTools } from './chart/hooks/useCursorTools';
import { useDrawingLayer, useDrawingSpotlight, useSyncPrimitive } from './chart/hooks/useDrawingLayer';
import { useDrawingPlacement } from './chart/hooks/useDrawingPlacement';
import { useDrawings } from './chart/hooks/useDrawings';
import { useFavoriteTools } from './chart/hooks/useFavoriteTools';
import { removeLastPriceLine, useChatLevelLines, useLastPriceLine, useVerdictLines } from './chart/hooks/useLevelLines';
import { useOverlayPaint, useRepaintSchedule } from './chart/hooks/useOverlayPaint';
import { useOverridableState } from './chart/hooks/useOverridableState';
import { usePaperContext } from './chart/hooks/usePaperContext';
import { useStudySettings } from './chart/hooks/useStudySettings';
import { PlotFrame } from './chart/PlotFrame';
import { studyLegendRows } from './chart/StudyLegend';
import { PaperTradesPrimitive } from './paperTradesPrimitive';
import { useCandleHoverFocus } from './useCandleHoverFocus';
import { useLastPriceTag } from './useLastPriceTag';

const NO_DRAWINGS: ChartDrawing[] = [];
const NEW_DRAWING_COLOR = DRAW_COLORS[0];

const TradingChart: React.FC<TradingChartProps> = ({
    symbol, interval, sessionId, verdict, showSma = false, live = false, liveKline, lastPrice, markPrice, chartHandle,
    onDrawingsChange, modelDrawings = NO_DRAWINGS, onRemoveModelShape, onReplaceModelDrawings, chatLevels, ohlcvRow,
    chartFocus = false, onToggleChartFocus, scaleMode: controlledScaleMode, onScaleModeChange,
    autoScale: controlledAutoScale, onAutoScaleChange, onResetViewRef, planOverlay, paperUser = 'default',
}) => {
    const refs = useChartRefs();
    const rootRef = useRef<HTMLDivElement | null>(null);
    const canvasWrapperRef = useRef<HTMLDivElement | null>(null);
    const price = markPrice ?? lastPrice ?? null;

    // ── State ──
    const [overPlot, setOverPlot] = useState(false);
    const [legendExpanded, setLegendExpanded] = useState(false);
    const [scaleMode, setScaleMode] = useOverridableState<ChartScaleMode>(controlledScaleMode, onScaleModeChange, 'normal');
    const [autoScale, setAutoScale] = useOverridableState(controlledAutoScale, onAutoScaleChange, true);
    const [candleStyle, setCandleStyle] = useState<CandleDisplayStyle>('candles');
    const [showGrid, setShowGrid] = useState(true);
    const [railCollapsed, setRailCollapsed] = useState(false);
    const [drawings, setDrawings] = useState<ChartDrawing[]>([]);
    const [tool, setTool] = useState<DrawTool>('cursor');
    const [selectedId, setSelectedId] = useState<string | null>(null);
    /** The popover for exact prices, opened by a double click. */
    const [inspector, setInspector] = useState<InspectorState | null>(null);
    /** The note being typed. */
    const [textEdit, setTextEdit] = useState<TextEditState | null>(null);
    const [visibilityScope, setVisibilityScope] = useState<DrawingVisibilityScope>('all');
    const [showLowerTf, setShowLowerTf] = useState(false);
    const [magnetMode, setMagnetMode] = useState<MagnetMode>('off');
    /** Keep the tool after placing a drawing. */
    const [keepTool, setKeepTool] = useState(false);
    const [paperDrag, setPaperDrag] = useState<PaperDragPreview | null>(null);
    const [contextMenu, setContextMenu] = useState<{ price: number; x: number; y: number } | null>(null);

    const { settings: studySettings, toggleStudy, avwapAnchor, setAvwapAnchor } = useStudySettings(refs);
    const [favorites, toggleFavorite] = useFavoriteTools();
    const [notice, showNotice] = useChartNotice();
    const { paperDrawings, accountRef, paperEnabled, sizing, planMode } = usePaperContext(symbol, sessionId, paperUser);
    const drawingsHidden = visibilityScope === 'hide_all';
    const priceScale: PriceScaleMode = scaleMode === 'logarithmic' ? 'logarithmic' : 'normal';

    const layerState = {
        drawings, modelDrawings, paperDrawings, selectedId, visibilityScope, showLowerTf, interval, scaleMode: priceScale,
        sizing, planOverlay,
    };
    const latest = useLatestRefs({
        ...layerState, tool, drawingsHidden, magnetMode, planMode, overPlot, price,
        onDrawingsChange, onReplaceModelDrawings, onRemoveModelShape,
    });
    const hiddenLowerTfCount = useMemo(
        () => countHiddenLowerTf([...drawings, ...modelDrawings], interval),
        [drawings, modelDrawings, interval],
    );

    // ── Painting ──
    /** The crosshair's figures are kept outside of the state. They change on every pixel, and each change would draw the
     *  whole chart again. */
    const hoverReadout = useMemo<HoverReadout>(() => createHoverReadout(), []);
    useEffect(() => () => hoverReadout.dispose(), [hoverReadout]);
    /** For tests. Written to the page directly, without a render. */
    const setHoveredCandleAttr = useCallback((time: number | null): void => {
        const next = time === null ? '' : String(time);
        const el = rootRef.current;
        if (el && el.getAttribute('data-hovered-candle') !== next) el.setAttribute('data-hovered-candle', next);
    }, []);
    const { lastTag, axisW, measureAxis, syncLastTag, clearLastTag, lastTagWatcher } = useLastPriceTag(refs.chart, refs.candles, refs.axisW);
    const scheduleRepaint = useRepaintSchedule(refs);
    const { hoveredCandleTimeRef, hoverAnimsRef, stopHoverAnimation, setHoveredCandle } =
        useCandleHoverFocus({ symbol, interval, tool, scheduleRepaint, repaintRef: refs.repaint });
    const syncPrimitive = useSyncPrimitive(refs, latest);
    const [paperTrades] = useState(() => new PaperTradesPrimitive());
    useEffect(() => { paperTrades.show(symbol, drawingsHidden, paperUser); }, [paperTrades, symbol, drawingsHidden, paperUser]);

    // ── Drawings ──
    const clearSelection = useCallback((): void => { setSelectedId(null); setInspector(null); }, []);
    const deselect = useCallback((): void => setSelectedId(null), []);
    const onRemoved = useCallback((id: string): void => {
        if (latest.selectedId.current === id) setSelectedId(null);
        setInspector(prev => (prev?.drawingId === id ? null : prev));
    }, [latest]);
    const {
        canUndo, canRedo, undo, redo, commit, patch, add, rename, remove, clearAgent, clearUser, clearAll, allLocked, toggleLockAll,
    } = useDrawings({
        symbol, sessionId, interval, drawings, setDrawings, modelDrawings, latest, syncPrimitive, clearSelection, onRemoved,
    });
    const coordinates = useChartCoordinates(refs, interval, latest.magnetMode);
    const { toScreen, toData, plotSize } = coordinates;
    const {
        draft, setDraft, measureReadout, setMeasureReadout, onPointerDown, onPointerMove, onPointerUp,
    } = useDrawingPlacement({
        refs, coordinates, interval, tool, setTool, magnetMode, keepTool, color: NEW_DRAWING_COLOR, drawings, modelDrawings,
        visibilityScope, addDrawing: add, removeDrawing: remove, select: setSelectedId, scheduleRepaint,
        editText: (id, at) => setTextEdit({ id, ...at }),
    });
    const pickTool = (next: DrawTool): void => {
        setTool(next);
        setDraft(null);
        setTextEdit(null);
        setInspector(null);
    };
    // Another chart: stop what was being drawn.
    useEffect(() => {
        setTool('cursor');
        setDraft(null);
        setTextEdit(null);
        clearSelection();
    }, [symbol, sessionId, setDraft, clearSelection]);
    const spotlightShortId = useDrawingSpotlight(refs, latest, symbol, syncPrimitive);
    useDrawingLayer(layerState, syncPrimitive, scheduleRepaint, deselect);

    // ── The chart and its data. The order matters: each step reads what the one before it made. ──
    const endHover = useCallback((): void => {
        stopHoverAnimation();
        hoverAnimsRef.current.clear();
        hoveredCandleTimeRef.current = null;
    }, [stopHoverAnimation, hoverAnimsRef, hoveredCandleTimeRef]);
    useChartInstance({
        refs, hoverReadout, overPlotRef: latest.overPlot, setOverPlot, paperTrades, lastTagWatcher, measureAxis,
        setHoveredCandle, setHoveredCandleAttr, endHover,
    });
    const { status, loadSeq, staleKlineRef, retryRef } = useChartCandles({
        refs, symbol, interval, live, liveKline, syncPrimitive,
        onNewCoin: () => {
            removeLastPriceLine(refs);
            clearLastTag();
            // The pointer may still be on the old coin's candle, and two coins have candles at the same times.
            hoverReadout.setBar(null);
            hoverReadout.setCross(null);
            refs.legend.current = null;
            refs.legendTime.current = null;
            setOverPlot(false);
        },
    });
    const resetView = useChartAppearance({
        refs, symbol, interval, status, scaleMode, setScaleMode, autoScale, setAutoScale, showGrid, candleStyle,
        syncPrimitive, scheduleRepaint,
    });
    useLastPriceLine({ refs, symbol, interval, status, lastPrice, liveKline, syncLastTag });
    const studyPaint = useStudyPaint(studySettings.visible);
    const volumeFor = useChartStudies({
        refs, paint: studyPaint, settings: studySettings, symbol, interval, status, loadSeq, liveKline, staleKlineRef,
        hoverReadout, overPlot, overPlotRef: latest.overPlot, setHoveredCandleAttr, scheduleRepaint,
    });
    useChatLevelLines(refs, chatLevels, symbol, status);
    const levels = useVerdictLines(refs, verdict, symbol, status);
    useOverlayPaint({
        refs, coordinates, studies: studyPaint, hoverAnimsRef, drawingsHiddenRef: latest.drawingsHidden, draft, tool,
        color: NEW_DRAWING_COLOR, drawings, modelDrawings, paperDrawings, status, interval, syncLastTag, scheduleRepaint,
    });

    useCursorTools({
        refs, latest, coordinates, accountRef, symbol, sessionId, studySettings, commit, syncPrimitive, scheduleRepaint,
        showNotice, setSelectedId, setInspector, setMeasureReadout, setPaperDrag, setAvwapAnchor,
    });

    // ── What the parent and the keyboard can ask for ──
    useEffect(() => {
        if (!onResetViewRef) return;
        onResetViewRef.current = resetView;
        return () => { onResetViewRef.current = null; };
    }, [onResetViewRef, resetView]);

    useChartHandle({ chartHandle, refs, latest, symbol, interval, price, levels, chatLevels, commit, toScreen });

    const { armWatch, stagePaperLimit, stagePaperBox } = useChartActions({
        refs, symbol, sessionId, price, planMode, paperEnabled, sizingRef: latest.sizing, showNotice,
    });
    const drawLineAt = (at: number): void => {
        if (!Number.isFinite(at) || at <= 0) return;
        const t = refs.rows.current.at(-1)?.time ?? Math.floor(Date.now() / 1000);
        const created = add({ kind: 'hline', points: [{ t, p: at }], color: NEW_DRAWING_COLOR });
        setSelectedId(created.id);
        showNotice(`Placed ${created.shortId} @ $${fmtChartPrice(at)}`);
    };
    const sendSnapshotToChat = (): void => attachPng(chartHandle?.current?.capturePng() ?? null, `${symbol}-${interval}.png`);

    useChartShortcuts({
        cancel: () => {
            setDraft(null);
            if (refs.measureDrag.current) {
                refs.measureDrag.current = null;
                setMeasureReadout(null);
                scheduleRepaint();
            }
            clearSelection();
            setTool('cursor');
        },
        removeSelected: () => {
            if (selectedId) remove(selectedId);
            return selectedId !== null;
        },
        undo: () => { undo(); return canUndo; },
        redo: () => { redo(); return canRedo; },
        toggleFocus: () => { onToggleChartFocus?.(); return Boolean(onToggleChartFocus); },
        toggleRail: () => setRailCollapsed(v => !v),
        toggleDrawings: () => setVisibilityScope(prev => (prev === 'hide_all' ? 'all' : 'hide_all')),
        pickTool: next => { setTool(next); setDraft(null); },
        resetView,
    });

    const openContextMenu = (ev: React.MouseEvent): void => {
        const rect = canvasWrapperRef.current?.getBoundingClientRect();
        if (!rect) return;
        const x = ev.clientX - rect.left;
        const y = ev.clientY - rect.top;
        const { plotW, plotH } = plotSize();
        const at = Number(refs.candles.current?.coordinateToPrice?.(y) ?? NaN);
        if (x > plotW || y > plotH || !Number.isFinite(at) || at <= 0) return;
        ev.preventDefault();
        setContextMenu({ price: at, x, y });
    };

    const hostWidth = refs.host.current?.clientWidth;
    const toolActive = tool !== 'cursor';
    const overlayCursor = !toolActive ? 'pointer-events-none' : tool === 'erase' ? 'cursor-pointer' : 'cursor-crosshair';
    return (
        <div
            ref={rootRef}
            className="group/chart relative flex h-full min-h-0 flex-col bg-surface-page"
            data-testid="trading-chart"
            data-symbol={symbol}
            data-hovered-candle=""
            data-spotlight-drawing={spotlightShortId ?? ''}
        >
            {/* The legend and the toolbar share one wrapping row, so the toolbar goes below when there is no room. It is
                outside the plot, which would cut off its menus. */}
            <div
                data-testid="chart-top-overlay"
                style={{ left: (railCollapsed ? 0 : CHART_RAIL_WIDTH) + 8 }}
                className="pointer-events-none absolute right-2 top-1.5 z-30 flex flex-wrap items-start gap-1"
            >
                <HoverLegend
                    store={hoverReadout}
                    expanded={legendExpanded}
                    onToggleExpanded={() => setLegendExpanded(v => !v)}
                    renderRows={bar => studyLegendRows(bar, {
                        visible: studySettings.visible, avwapAnchor,
                        sessionLevels: studyPaint.sessionLevels.current, swings: studyPaint.swings.current,
                    })}
                    volumeFor={volumeFor}
                />
                <ChartToolPill
                    axisW={axisW}
                    indicatorsOn={Object.values(studySettings.visible).some(Boolean) || showSma}
                    visibleStudies={studySettings.visible}
                    onToggleStudy={toggleStudy}
                    candleStyle={candleStyle}
                    onCandleStyleChange={setCandleStyle}
                    canUndo={canUndo}
                    canRedo={canRedo}
                    onUndo={undo}
                    onRedo={redo}
                    onSnapshot={sendSnapshotToChat}
                    chartFocus={chartFocus}
                    onToggleChartFocus={onToggleChartFocus}
                    status={status}
                    userDrawings={drawings}
                    modelDrawings={modelDrawings}
                    selectedId={selectedId}
                    onSelectDrawing={setSelectedId}
                    onToggleVisibility={id => patch(id, d => ({ ...d, hidden: !d.hidden }))}
                    onToggleLock={id => patch(id, d => ({ ...d, locked: !d.locked }))}
                    onRenameDrawing={rename}
                    onDeleteDrawing={remove}
                    showGrid={showGrid}
                    onToggleGrid={() => setShowGrid(v => !v)}
                    railCollapsed={railCollapsed}
                    onToggleRail={() => setRailCollapsed(v => !v)}
                    onResetView={resetView}
                />
                {ohlcvRow && overPlot && (
                    <DayStatsRow row={ohlcvRow} />
                )}
            </div>

            <PlotFrame
                status={status}
                symbol={symbol}
                hasCandles={refs.rows.current.length > 0}
                onRetry={() => retryRef.current?.()}
            >
                <ChartToolRail
                    tool={tool}
                    onSelectTool={pickTool}
                    favorites={favorites}
                    onToggleFavorite={toggleFavorite}
                    magnetMode={magnetMode}
                    onMagnetModeChange={setMagnetMode}
                    stayInDrawingMode={keepTool}
                    onToggleStayInDrawingMode={() => setKeepTool(v => !v)}
                    allLocked={allLocked}
                    onToggleLockAll={toggleLockAll}
                    visibilityScope={visibilityScope}
                    onVisibilityScopeChange={setVisibilityScope}
                    userDrawingCount={drawings.length}
                    agentDrawingCount={countAgentDrawings({ userDrawings: drawings, modelDrawings })}
                    onClearAgentDrawings={clearAgent}
                    onClearUserDrawings={clearUser}
                    onClearAllDrawings={clearAll}
                    collapsed={railCollapsed}
                    onToggleCollapsed={() => setRailCollapsed(v => !v)}
                />
                <div
                    ref={canvasWrapperRef}
                    className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
                    data-testid="chart-canvas-wrapper"
                    onContextMenu={openContextMenu}
                >
                    <ChartFavoritesBar
                        favorites={favorites}
                        activeTool={tool}
                        onSelectTool={pickTool}
                        containerRef={canvasWrapperRef}
                    />
                    {notice && <ChartNotice message={notice} />}
                    {measureReadout && <MeasureLabel readout={measureReadout} />}
                    {paperDrag && <PaperDragLabel drag={paperDrag} />}
                    {lastTag && <LastPriceTag tag={lastTag} axisW={axisW} interval={interval} />}
                    <HoverCrossTag store={hoverReadout} axisW={axisW} />
                    <PriceAxisPlusButton
                        store={hoverReadout}
                        axisW={axisW}
                        onOpenMenu={(at, y) => {
                            const width = canvasWrapperRef.current?.clientWidth ?? 640;
                            setContextMenu({ price: at, x: Math.max(12, width - axisW - 256), y: Math.max(12, y - 16) });
                        }}
                    />
                    <ChartContextMenu
                        open={contextMenu !== null}
                        x={contextMenu?.x ?? 0}
                        y={contextMenu?.y ?? 0}
                        containerWidth={canvasWrapperRef.current?.clientWidth ?? 640}
                        containerHeight={canvasWrapperRef.current?.clientHeight ?? 420}
                        symbol={symbol}
                        price={contextMenu?.price ?? 0}
                        markPrice={price}
                        planMode={planMode}
                        paperEnabled={paperEnabled}
                        onClose={() => setContextMenu(null)}
                        onDrawHline={drawLineAt}
                        onArmWatch={at => armWatch(at, 'Chart price')}
                        onStagePaperLimit={(at, side) => { void stagePaperLimit(at, side); }}
                        onAskAugust={at => askAugust(`${symbol.replace(/USDT$/i, '')} @ $${fmtChartPrice(at)}`)}
                    />
                    {levels.length > 0 && <VerdictChip labels={levels.map(l => l.label)} />}
                    {hiddenLowerTfCount > 0 && (
                        <LowerTfButton
                            count={hiddenLowerTfCount}
                            showing={showLowerTf}
                            onToggle={() => setShowLowerTf(v => !v)}
                        />
                    )}
                    {railCollapsed && <RailExpandButton onExpand={() => setRailCollapsed(false)} />}
                    <div ref={refs.host} className="absolute inset-0" />
                    <canvas
                        ref={refs.overlay}
                        data-testid="draw-overlay"
                        className={`absolute inset-0 z-10 h-full w-full ${overlayCursor}`}
                        style={{ touchAction: 'none' }}
                        onPointerDown={onPointerDown}
                        onPointerMove={onPointerMove}
                        onPointerUp={onPointerUp}
                    />
                    {draft && toolActive && (
                        <DraftReadout points={draft.points} tool={tool} interval={interval} toData={toData} hostWidth={hostWidth ?? 600} />
                    )}
                    <DrawingEditors
                        drawings={drawings}
                        modelDrawings={modelDrawings}
                        visibilityScope={visibilityScope}
                        selectedId={selectedId}
                        placing={draft !== null}
                        inspector={inspector}
                        setInspector={setInspector}
                        textEdit={textEdit}
                        setTextEdit={setTextEdit}
                        host={refs.host.current}
                        toScreen={toScreen}
                        symbol={symbol}
                        interval={interval}
                        sizing={sizing}
                        planMode={planMode}
                        paperEnabled={paperEnabled}
                        onPatch={patch}
                        onRename={rename}
                        onDelete={remove}
                        onArmWatch={armWatch}
                        onStagePaper={box => { void stagePaperBox(box); }}
                    />
                </div>
            </PlotFrame>
        </div>
    );
};

export default React.memo(TradingChart);
