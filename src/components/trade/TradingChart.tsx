/**
 * The price chart: candles, studies, drawings and the tools around them.
 *
 * Drawn locally with lightweight-charts and Binance candles, not an embedded TradingView widget, which the
 * desktop app's security policy blocks. Drawings are stored by time and price, so they stay on their
 * candles through zoom, pan and restarts. Painting, studies and the model's snapshot are in `chart/`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PlanOverlayOptions } from './drawingsPrimitive';
import { findPlanLevelDrawingId, type PlanSpotlightLevel } from '../../services/trade/positionHandleCore';
import {
    createChart,
    CandlestickSeries,
    HistogramSeries,
    LineSeries,
    PriceScaleMode as LwcPriceScaleMode,
    type IChartApi,
    type IPriceLine,
    type ISeriesApi,
    type SeriesType,
    type UTCTimestamp,
} from 'lightweight-charts';
import { fetchKlines } from '../../services/analysis/KlineService';
import { ChevronRight } from '../shared/Icons';
import type { LevelRow } from '../../services/market/levelsCore';
import type { StructureRead } from '../../services/market/swingStructureCore';
import { phtAxisTick } from '../../utils/timezone';
import { toCandles, toVolumes, verdictLevels, VOLUME_UP, VOLUME_DOWN, type ChartLevel } from '../../services/trade/chartData';
import {
    loadSessionDrawingsWithLegacy,
    createDrawingId,
    pointsForKind,
    DRAW_WIDTH_DEFAULT,
    CLICK_CLICK_KINDS,
    CLICK_COMMIT_THRESHOLD_PX,
    type ChartDrawing,
    type DrawKind,
    type DrawPoint,
    type DrawTool,
    DRAW_COLORS,
} from '../../services/trade/chartDrawings';
import {
    allocateDrawingShortId,
    computeAtr14,
    ensureStableShortIds,
    type EvalCandle,
    type PriceScaleMode,
} from '../../services/trade/chartGeometry';
import {
    bumpDrawingVersion,
    canRedoDrawing,
    canUndoDrawing,
    clearAgentDrawingsFromHistory,
    countAgentDrawings,
    createDrawingHistory,
    pushDrawingSnapshot,
    redoDrawingState,
    syncDrawingHistoryPresent,
    undoDrawingState,
    type DrawingCommandHistory,
} from '../../services/trade/drawingCommandStack';
import { isPositionBoxKind } from '../../services/trade/positionBoxMath';
import {
    computePositionBoxReadout,
    type PaperHandlePreview,
    type PositionBoxSizing,
} from '../../services/trade/positionHandleCore';
import { getHarnessSettings, subscribeHarnessSettings } from '../../utils/harnessSettings';
import type { PaperAccount } from '../../services/paper/paperCore';
import { drawingsControl } from '../../services/trade/drawingsControl';
import { countHiddenLowerTf } from '../../services/trade/chartGeometry';
import type { LiveKline } from '../../services/trade/futuresStreams';
import type { MessageLevelLines } from '../../services/trade/keyLevels';
import { getActiveUsername } from '../../utils/activeUser';
import { intervalSeconds, toKlineInterval, type ChartInterval } from '../../utils/chartIntervals';
import { chartColor } from '../../utils/themeColors';
import { chartPaperLimit, placeChartPaperLimit } from './chartPaperLimit';
import { axisPriceFormat, fmtChartPrice as fmtPriceForChart } from '../../utils/axisPriceFormat';
import { toneClass } from '../../utils/runStatus';
import { TradeAnalysis } from '../../types';
import { ChartToolRail, CHART_RAIL_WIDTH } from './ChartToolRail';
import { ChartFavoritesBar } from './ChartFavoritesBar';
import { ChartContextMenu } from './ChartContextMenu';
import ChartFrame from '../shared/ChartFrame';
import * as watchService from '../../services/trade/watchService';
import * as chatStore from '../../services/trade/chatStore';
import { submitPaperOrder } from '../../services/paper/PaperBrokerService';
import {
    computeMeasureMetrics,
    filterInteractiveDrawings,
    isEditableKeyboardTarget,
    normalizeFavoriteTools,
    resolveEffectiveMagnetMode,
    resolveMagnetThresholdPx,
    toggleFavoriteTool,
    type DrawingVisibilityScope,
    type MagnetMode,
    type MeasureMetrics,
} from '../../services/trade/chartDeckCore';
import { ChartDrawingsPrimitive, paperDrawingsFromAccount } from './drawingsPrimitive';
import { PaperTradesPrimitive } from './paperTradesPrimitive';
import { DrawingInspectorPopover } from './DrawingInspectorPopover';
import { hitTestDrawings, type MagnetSnapResult, type ScreenXY } from './drawingHitTest';
import { installCursorArbitration } from './chartCursorArbitration';
import { CANDLE_DOWN, CANDLE_UP } from './chart/candleColors';
import { dataToScreen, screenToData, snapToCandle } from './chart/chartCoordinates';
import { DayStatsRow, DraftReadout, LastPriceTag, type DayStats } from './chart/ChartReadouts';
import { ChartToolPill } from './chart/ChartToolPill';
import { captureChart, readChartSnapshot } from './chart/chartSnapshot';
import type { CandleDisplayStyle, ChartHandle, ChartRow, ChartScaleMode, ChartSnapshot } from './chart/chartTypes';
import {
    paintBand, paintDraft, paintHoveredCandles, paintMagnetReticle, paintMeasureBox, paintRangeTags, paintSessionLevels,
    paintSessionProfile, paintSwings, paintVisibleRangeProfile, paintVwapAnchor, type BandPoints, type PlotView,
} from './chart/plotPainters';
import {
    addMainStudies, addSubPaneStudies, readSessionLevels, readSwings, studyPoints, type BandCalc, type StudyDef,
} from './chart/studies';
import { DrawingSelectionToolbar } from './chart/DrawingSelectionToolbar';
import { positionBoxPoints } from './chart/positionBoxPlacement';
import { studyLegendRows } from './chart/StudyLegend';
import { openOnRecentBars, takesLiveBar } from './chartRecentView';
import { useCandleHoverFocus } from './useCandleHoverFocus';
import { useLastPriceTag } from './useLastPriceTag';
import {
    createHoverReadout,
    HoverLegend,
    HoverCrossTag,
    PriceAxisPlusButton,
    type HoverReadout,
} from './ChartHoverReadouts';
import type { Series } from '../../services/trade/chartIndicators';
import { getPaperAccount, subscribePaperAccount } from '../../services/paper/PaperBrokerService';
import {
    readChartIndicatorSettings,
    subscribeChartIndicatorSettings,
    writeChartIndicatorSettings,
    type ChartIndicatorId,
    type ChartIndicatorSettings,
} from '../../services/trade/chartIndicatorSettings';

const REFRESH_MS = 15_000;
/** With the feed live, reload the history if no candle arrives for this long. */
const LIVE_STALL_MS = 12_000;
/** Candles loaded. 1000 is the most Binance returns at once. */
const HISTORY_BARS = 1000;

interface TradingChartProps {
    symbol: string;
    interval: ChartInterval;
    onIntervalChange: (interval: ChartInterval) => void;
    /** Where the drawings are saved. Required, so two charts of a coin never keep separate sets unnoticed. Use
     *  a conversation id, or a fixed name such as 'analyze'. */
    sessionId: string;
    /** Its entry, stop and targets are drawn when it is for this coin. */
    verdict?: TradeAnalysis | null;
    showSma?: boolean;
    /** The candle feed is connected, so the 15 s reload stops. */
    live?: boolean;
    liveKline?: LiveKline | null;
    /** The last trade. */
    lastPrice?: number | null;
    /** The futures mark price, preferred because it keeps moving when nobody trades. */
    markPrice?: number | null;
    /** Filled in while the chart is mounted. */
    chartHandle?: React.MutableRefObject<ChartHandle | null>;
    onDrawingsChange?: (drawings: ChartDrawing[]) => void;
    /** What the model drew. The parent saves these, apart from the trader's own. */
    modelDrawings?: ChartDrawing[];
    /** The trader erased one of the model's drawings. */
    onRemoveModelShape?: (id: string) => void;
    /** The trader edited, cleared or restored the model's drawings. */
    onReplaceModelDrawings?: (next: ChartDrawing[]) => void;
    /** Levels the chat is showing on the chart. Not saved, and ignored when they are for another coin. */
    chatLevels?: MessageLevelLines | null;
    /** The day's figures, shown while the pointer is on the chart. */
    ohlcvRow?: DayStats | null;
    /** Full-chart focus (Ctrl+\). */
    chartFocus?: boolean;
    onToggleChartFocus?: () => void;
    scaleMode?: ChartScaleMode;
    onScaleModeChange?: (mode: ChartScaleMode) => void;
    autoScale?: boolean;
    onAutoScaleChange?: (auto: boolean) => void;
    /** Filled in for the footer's Reset button. */
    onResetViewRef?: React.MutableRefObject<(() => void) | null>;
    /** The header's Plan and Guide switches. */
    planOverlay?: PlanOverlayOptions;
    /** Whose paper trades to draw. */
    paperUser?: string;
}

const TradingChart: React.FC<TradingChartProps> = ({
    symbol, interval, onIntervalChange: _onIntervalChange, sessionId, verdict, showSma = false, live = false, liveKline,
    lastPrice, markPrice, chartHandle, onDrawingsChange, modelDrawings, onRemoveModelShape,
    onReplaceModelDrawings, chatLevels, ohlcvRow,
    chartFocus = false, onToggleChartFocus,
    scaleMode: controlledScaleMode, onScaleModeChange,
    autoScale: controlledAutoScale, onAutoScaleChange,
    onResetViewRef,
    planOverlay,
    paperUser = 'default',
}) => {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const chartRef = useRef<IChartApi | null>(null);
    /** For code that runs outside a render. The crosshair handler sets it at once, so a tick cannot take the
     *  legend back while the pointer is on the chart. */
    const overPlotRef = useRef(false);
    const [overPlot, setOverPlot] = useState(false);
    overPlotRef.current = overPlot;
    /** The crosshair's figures live outside this component's state. It moves on every pixel, and each move would
     *  otherwise redraw the whole chart. */
    const hoverReadout = useMemo<HoverReadout>(() => createHoverReadout(), []);
    useEffect(() => () => hoverReadout.dispose(), [hoverReadout]);
    /** Written directly to the page, for tests, without a render. */
    const rootRef = useRef<HTMLDivElement | null>(null);
    const setHoveredCandleAttr = useCallback((time: number | null): void => {
        const el = rootRef.current;
        if (!el) return;
        const next = time === null ? '' : String(time);
        if (el.getAttribute('data-hovered-candle') !== next) el.setAttribute('data-hovered-candle', next);
    }, []);
    /** The study rows are hidden until asked for. */
    const [legendExpanded, setLegendExpanded] = useState(false);
    const legendTimeRef = useRef<number | null>(null);
    const liveKlineRef = useRef(liveKline);
    liveKlineRef.current = liveKline;
    const staleKlineRef = useRef<typeof liveKline>(null);
    const candlesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
    /** The measured width of the price axis. */
    const axisWRef = useRef(58);
    const { lastTag, axisW, measureAxis, syncLastTag, clearLastTag, lastTagWatcher } = useLastPriceTag(chartRef, candlesRef, axisWRef);
    const volumeRef = useRef<ISeriesApi<'Histogram'> | null>(null);
    const indicatorSeriesRef = useRef<ISeriesApi<'Line'>[]>([]);
    /** The Bollinger lines, for shading between them. */
    const bandRef = useRef<BandPoints | null>(null);
    const bandCalcRef = useRef<BandCalc | null>(null);
    /** The candles with their volumes, kept in step with every tick. */
    const chartRowsRef = useRef<ChartRow[]>([]);
    /** The bar the trader Alt+clicked, where the anchored VWAP starts. Not saved. */
    const [avwapAnchor, setAvwapAnchor] = useState<number | null>(null);
    const avwapAnchorRef = useRef<number | null>(null);
    /** Studies that have their own pane. */
    const subPaneSeriesRef = useRef<ISeriesApi<SeriesType>[]>([]);
    const sessionLevelsRef = useRef<LevelRow[]>([]);
    const swingsRef = useRef<StructureRead | null>(null);
    const indicatorDefsRef = useRef<StudyDef[]>([]);
    /** Recalculate the studies. `full` rewrites every point; otherwise only the last one moves. */
    const refreshIndicatorsRef = useRef<(full: boolean) => void>(() => {});
    /** The bars and study values the legend reads, the same ones the lines are drawn from. */
    const legendRef = useRef<{
        times: number[];
        bars: { open: number; high: number; low: number; close: number }[];
        volumes: Map<number, number>;
        series: Record<string, Series>;
    } | null>(null);
    const levelLinesRef = useRef<ISeriesApi<'Line'>[]>([]);
    const lastLineRef = useRef<IPriceLine | null>(null);
    /** The chat's levels on the chart, by id. */
    const chatLevelLinesRef = useRef<Map<string, IPriceLine>>(new Map());
    const [status, setStatus] = useState<'loading' | 'live' | 'unavailable'>('loading');
    /** Goes up when a new coin or timeframe has loaded. `status` cannot show that when the candles were cached. */
    const [loadSeq, setLoadSeq] = useState(0);
    /** What the Retry button runs. */
    const retryLoadRef = useRef<(() => void) | null>(null);
    const [levels, setLevels] = useState<ChartLevel[]>([]);
    /** Which studies are on, saved per user. */
    const [indicatorSettings, setIndicatorSettings] = useState<ChartIndicatorSettings>(
        () => readChartIndicatorSettings(getActiveUsername() || 'default'),
    );
    /** The same, for painting, which runs outside a render. */
    const visibleRef = useRef(indicatorSettings.visible);
    const indicatorsOn = Object.values(indicatorSettings.visible).some(Boolean) || showSma;
    const toggleIndicator = (id: ChartIndicatorId) => {
        // Only compute here. Saving notifies subscribers at once, and doing it inside this function toggled the
        // study twice.
        setIndicatorSettings(prev => ({
            visible: { ...prev.visible, [id]: !prev.visible[id] },
        }));
    };
    // Save each change once. Saving sends the same object back through the subscription below, which
    // `lastWrittenRef` recognizes. The first run is only the value just read.
    const lastWrittenRef = useRef<ChartIndicatorSettings | null>(null);
    const firstSettingsEffectRef = useRef(true);
    useEffect(() => {
        if (firstSettingsEffectRef.current) { firstSettingsEffectRef.current = false; return; }
        if (lastWrittenRef.current === indicatorSettings) return;
        lastWrittenRef.current = indicatorSettings;
        writeChartIndicatorSettings(getActiveUsername() || 'default', indicatorSettings);
        // Turning it on again starts from a new anchor.
        if (!indicatorSettings.visible.avwap) {
            avwapAnchorRef.current = null;
            setAvwapAnchor(null);
        }
    }, [indicatorSettings]);
    // The model can switch studies too.
    useEffect(() => subscribeChartIndicatorSettings(next => {
        setIndicatorSettings(next);
    }), []);

    // ── Drawings ──
    const overlayRef = useRef<HTMLCanvasElement | null>(null);
    const primitiveRef = useRef<ChartDrawingsPrimitive | null>(null);
    const [drawings, setDrawings] = useState<ChartDrawing[]>([]);
    const [tool, setTool] = useState<DrawTool>('cursor');
    const toolRef = useRef<DrawTool>(tool);
    toolRef.current = tool;
    const [color] = useState<string>(DRAW_COLORS[0]);
    const [internalScaleMode, setInternalScaleMode] = useState<ChartScaleMode>('normal');
    const activeScaleMode: ChartScaleMode = controlledScaleMode ?? internalScaleMode;
    const setScaleMode = useCallback((next: ChartScaleMode | ((prev: ChartScaleMode) => ChartScaleMode)): void => {
        const resolved = typeof next === 'function' ? next(activeScaleMode) : next;
        setInternalScaleMode(resolved);
        onScaleModeChange?.(resolved);
    }, [activeScaleMode, onScaleModeChange]);
    const priceScaleMode: PriceScaleMode = activeScaleMode === 'logarithmic' ? 'logarithmic' : 'normal';
    const priceScaleModeRef = useRef<PriceScaleMode>(priceScaleMode);
    priceScaleModeRef.current = priceScaleMode;
    const [internalAutoScale, setInternalAutoScale] = useState(true);
    const activeAutoScale = controlledAutoScale ?? internalAutoScale;
    const setAutoScale = useCallback((next: boolean | ((prev: boolean) => boolean)): void => {
        const resolved = typeof next === 'function' ? next(activeAutoScale) : next;
        setInternalAutoScale(resolved);
        onAutoScaleChange?.(resolved);
    }, [activeAutoScale, onAutoScaleChange]);
    const [candleStyle, setCandleStyle] = useState<CandleDisplayStyle>('candles');
    const closeLineRef = useRef<ISeriesApi<'Line'> | null>(null);
    const [railCollapsed, setRailCollapsed] = useState(false);
    const [showGrid, setShowGrid] = useState(true);
    const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
    const selectedDrawingIdRef = useRef<string | null>(null);
    selectedDrawingIdRef.current = selectedDrawingId;
    const hoveredDrawingIdRef = useRef<string | null>(null);
    /** The exact-price popover, opened by a double click. */
    const [inspector, setInspector] = useState<{ drawingId: string; x: number; y: number } | null>(null);
    /** Undo history, for the trader's and the model's drawings together. */
    const historyRef = useRef<DrawingCommandHistory>(createDrawingHistory({ userDrawings: [], modelDrawings: [] }));
    const [historyMeta, setHistoryMeta] = useState<{ canUndo: boolean; canRedo: boolean }>({
        canUndo: false,
        canRedo: false,
    });
    const syncHistoryMeta = useCallback((h: DrawingCommandHistory): void => {
        historyRef.current = h;
        setHistoryMeta({ canUndo: canUndoDrawing(h), canRedo: canRedoDrawing(h) });
    }, []);
    const magnetSnapRef = useRef<MagnetSnapResult | null>(null);
    /** The drawing being placed, in screen points. */
    const [draft, setDraft] = useState<{ points: { x: number; y: number }[] } | null>(null);
    // Where the press began. A release close to it is a click, and the drawing waits for a second click.
    // Further away it is a drag, and the drawing is done.
    const draftStartRef = useRef<{ x: number; y: number } | null>(null);
    useEffect(() => {
        if (!draft) draftStartRef.current = null;
    }, [draft]);
    const [visibilityScope, setVisibilityScope] = useState<DrawingVisibilityScope>('all');
    const visibilityScopeRef = useRef<DrawingVisibilityScope>(visibilityScope);
    visibilityScopeRef.current = visibilityScope;
    const drawingsHidden = visibilityScope === 'hide_all';
    // Reads the paper account itself.
    const [paperTrades] = useState(() => new PaperTradesPrimitive());
    useEffect(() => { paperTrades.show(symbol, drawingsHidden, paperUser); }, [paperTrades, symbol, drawingsHidden, paperUser]);
    /** Show drawings made on a lower timeframe, which are hidden by default. */
    const [showLowerTfDrawings, setShowLowerTfDrawings] = useState(false);
    /** Snap to candle prices. Holding Ctrl flips it. */
    const [magnetMode, setMagnetMode] = useState<MagnetMode>('off');
    const magnetModeRef = useRef<MagnetMode>(magnetMode);
    magnetModeRef.current = magnetMode;
    /** Keep the tool after placing a drawing. */
    const [stayInDrawingMode, setStayInDrawingMode] = useState(false);
    const stayInDrawingModeRef = useRef(stayInDrawingMode);
    stayInDrawingModeRef.current = stayInDrawingMode;
    const favStorageKey = `august_chart_favorites_v1_${getActiveUsername() || 'default'}`;
    const [favoriteTools, setFavoriteTools] = useState<DrawTool[]>(() => {
        try {
            const raw = localStorage.getItem(`august_chart_favorites_v1_${getActiveUsername() || 'default'}`);
            return raw ? normalizeFavoriteTools(JSON.parse(raw)) : [];
        } catch {
            return [];
        }
    });
    const handleToggleFavorite = useCallback((t: DrawTool): void => {
        setFavoriteTools(prev => {
            const next = toggleFavoriteTool(prev, t);
            try { localStorage.setItem(favStorageKey, JSON.stringify(next)); } catch { /* ignore */ }
            return next;
        });
    }, [favStorageKey]);
    const canvasWrapperRef = useRef<HTMLDivElement | null>(null);
    /** The ruler. Never saved. */
    const measureDragRef = useRef<{ start: ScreenXY; end: ScreenXY; metrics: MeasureMetrics | null } | null>(null);
    const [measureReadout, setMeasureReadout] = useState<{ x: number; y: number; metrics: MeasureMetrics } | null>(null);
    /** For new drawings only. */
    const [lineWidth] = useState<number>(DRAW_WIDTH_DEFAULT);
    const drawingsHiddenRef = useRef(drawingsHidden);
    const planOverlayRef = useRef<PlanOverlayOptions | undefined>(planOverlay);
    drawingsHiddenRef.current = drawingsHidden;
    const showLowerTfRef = useRef(showLowerTfDrawings);
    showLowerTfRef.current = showLowerTfDrawings;
    /** The text note being typed. */
    const [textEdit, setTextEdit] = useState<{ id: string; x: number; y: number } | null>(null);
    const lastTickRef = useRef<number>(Date.now());
    const drawingsRef = useRef<ChartDrawing[]>([]);
    drawingsRef.current = drawings;
    const modelDrawingsRef = useRef<ChartDrawing[]>([]);
    modelDrawingsRef.current = modelDrawings ?? [];
    const hiddenLowerTfCount = useMemo(
        () => countHiddenLowerTf([...drawings, ...(modelDrawings ?? [])], interval),
        [drawings, modelDrawings, interval],
    );
    // Kept apart from the drawings, so a paper trade can never be saved or undone as one.
    const [paperDrawings, setPaperDrawings] = useState<ReadonlyArray<ChartDrawing>>([]);
    const paperDrawingsRef = useRef<ReadonlyArray<ChartDrawing>>([]);
    paperDrawingsRef.current = paperDrawings;
    const paperAccountRef = useRef<PaperAccount | null>(null);
    const [paperEnabled, setPaperEnabled] = useState(false);
    const [planMode, setPlanMode] = useState<boolean>(() => chatStore.getPlanMode(sessionId));
    const planModeRef = useRef(planMode);
    planModeRef.current = planMode;
    const [harnessSizing, setHarnessSizing] = useState<PositionBoxSizing>(() => {
        const s = getHarnessSettings();
        return { equityUsd: s.equityUsd, riskPercent: s.riskPercent, leverage: s.defaultLeverage };
    });
    const harnessSizingRef = useRef<PositionBoxSizing>(harnessSizing);
    harnessSizingRef.current = harnessSizing;
    useEffect(() => subscribeHarnessSettings(() => {
        const s = getHarnessSettings();
        const acct = paperAccountRef.current;
        const equity = s.equityUsd > 0 ? s.equityUsd : (acct?.cashBalanceUsd ?? 0);
        setHarnessSizing({ equityUsd: equity, riskPercent: s.riskPercent, leverage: s.defaultLeverage });
    }), []);
    const [paperDragPreview, setPaperDragPreview] = useState<{ x: number; y: number; preview: PaperHandlePreview } | null>(null);
    useEffect(() => {
        setPlanMode(chatStore.getPlanMode(sessionId));
        return chatStore.subscribe(() => {
            setPlanMode(chatStore.getPlanMode(sessionId));
        });
    }, [sessionId]);
    const [contextMenu, setContextMenu] = useState<{ price: number; x: number; y: number } | null>(null);
    const [chartNotice, setChartNotice] = useState<string | null>(null);
    const chartNoticeTimerRef = useRef<number | null>(null);
    const showChartNotice = useCallback((msg: string): void => {
        setChartNotice(msg);
        if (chartNoticeTimerRef.current !== null) window.clearTimeout(chartNoticeTimerRef.current);
        chartNoticeTimerRef.current = window.setTimeout(() => {
            chartNoticeTimerRef.current = null;
            setChartNotice(null);
        }, 3200);
    }, []);
    useEffect(() => () => {
        if (chartNoticeTimerRef.current !== null) window.clearTimeout(chartNoticeTimerRef.current);
    }, []);
    /** The drawing whose #D chip the pointer is on in the chat. */
    const [spotlightShortId, setSpotlightShortId] = useState<string | null>(null);
    const spotlightIdRef = useRef<string | null>(null);
    const onReplaceModelDrawingsRef = useRef(onReplaceModelDrawings);
    onReplaceModelDrawingsRef.current = onReplaceModelDrawings;
    /** So the loading effect does not run again when the callback changes. */
    const onDrawingsChangeRef = useRef(onDrawingsChange);
    onDrawingsChangeRef.current = onDrawingsChange;
    const intervalRef = useRef<ChartInterval>(interval);
    intervalRef.current = interval;
    // The current `repaint`, for effects declared before it.
    const repaintRef = useRef<() => void>(() => {});
    /** Repaint at most once per frame. Panning asks several times a frame. */
    const repaintFrameRef = useRef<number | null>(null);
    const scheduleRepaint = useCallback((): void => {
        if (repaintFrameRef.current !== null) return;
        repaintFrameRef.current = window.requestAnimationFrame(() => {
            repaintFrameRef.current = null;
            repaintRef.current();
        });
    }, []);

    const {
        hoveredCandleTimeRef,
        hoverAnimsRef,
        stopHoverAnimation,
        setHoveredCandle,
    } = useCandleHoverFocus({ symbol, interval, tool, scheduleRepaint, repaintRef });

    // Load the saved drawings for this chat and coin. `cancelled` stops a slow, older load from replacing a
    // newer one.
    useEffect(() => {
        let cancelled = false;
        setDraft(null);
        setTool('cursor');
        setTextEdit(null);
        setSelectedDrawingId(null);
        setInspector(null);
        const load = async (): Promise<void> => {
            const list = await loadSessionDrawingsWithLegacy(sessionId, symbol);
            if (!cancelled) {
                const normalized = ensureStableShortIds(
                    list.map(d => (d.origin ? d : { ...d, origin: 'user' as const })),
                    symbol,
                );
                setDrawings(normalized);
                // Tell the parent what was loaded, or the model keeps seeing the last chart's drawings. Not
                // `publishDrawings`, which would save them again.
                onDrawingsChangeRef.current?.(normalized);
                syncHistoryMeta(createDrawingHistory({ userDrawings: normalized, modelDrawings: modelDrawingsRef.current }));
            }
        };
        void load();
        return () => { cancelled = true; };
    }, [symbol, sessionId, syncHistoryMeta]);

    // The model changed its drawings: keep undo in step.
    useEffect(() => {
        const currentModel = modelDrawings ?? [];
        const present = historyRef.current.present;
        if (present.modelDrawings !== currentModel) {
            historyRef.current = syncDrawingHistoryPresent(
                historyRef.current,
                { userDrawings: drawingsRef.current, modelDrawings: currentModel },
            );
        }
    }, [modelDrawings]);

    // Read the paper account and follow its changes. This never writes to it.
    useEffect(() => {
        let alive = true;
        const applyAccount = (account: PaperAccount): void => {
            paperAccountRef.current = account;
            setPaperEnabled(account.config.enabled === true);
            setPaperDrawings(paperDrawingsFromAccount(account, symbol));
            const s = getHarnessSettings();
            const equity = s.equityUsd > 0 ? s.equityUsd : account.cashBalanceUsd;
            setHarnessSizing({
                equityUsd: equity,
                riskPercent: s.riskPercent,
                leverage: s.defaultLeverage,
                takerFeeBps: account.config.takerFeeBps,
            });
        };
        const unsubscribe = subscribePaperAccount(account => {
            if (alive) applyAccount(account);
        });
        void getPaperAccount(paperUser).then(account => {
            if (alive) applyAccount(account);
        }).catch(() => { /* no readable paper account — overlay stays empty */ });
        return () => { alive = false; unsubscribe(); };
    }, [symbol, paperUser]);

    // Hand the current state to the layer that paints the saved drawings.
    const syncPrimitive = useCallback((overrides?: {
        userDrawings?: ReadonlyArray<ChartDrawing>;
        modelDrawings?: ReadonlyArray<ChartDrawing>;
        paperDrawings?: ReadonlyArray<ChartDrawing>;
        selectedId?: string | null;
        hoveredId?: string | null;
    }): void => {
        const prim = primitiveRef.current;
        if (!prim) return;
        const bars: ReadonlyArray<EvalCandle> = chartRowsRef.current.length > 0
            ? chartRowsRef.current
            : ((candlesRef.current?.data?.() ?? []) as readonly EvalCandle[]);
        prim.setState({
            userDrawings: overrides?.userDrawings ?? drawingsRef.current,
            modelDrawings: overrides?.modelDrawings ?? modelDrawingsRef.current,
            paperDrawings: overrides?.paperDrawings ?? paperDrawingsRef.current,
            selectedId: overrides?.selectedId !== undefined ? overrides.selectedId : selectedDrawingIdRef.current,
            hoveredId: overrides?.hoveredId !== undefined ? overrides.hoveredId : hoveredDrawingIdRef.current,
            spotlightId: spotlightIdRef.current,
            planOverlay: planOverlayRef.current,
            hidden: drawingsHiddenRef.current,
            visibilityScope: visibilityScopeRef.current,
            includeLowerTf: showLowerTfRef.current,
            activeTf: intervalRef.current,
            barSeconds: intervalSeconds(intervalRef.current),
            priceScaleMode: priceScaleModeRef.current,
            candles: bars,
            sizing: harnessSizingRef.current,
        });
    }, []);

    useEffect(() => {
        const onSpotlight = (ev: Event): void => {
            const shortId = (ev as CustomEvent<{ shortId?: string | null }>).detail?.shortId ?? null;
            setSpotlightShortId(shortId);
            if (!shortId) {
                spotlightIdRef.current = null;
            } else {
                const upper = shortId.trim().toUpperCase();
                const found = [...drawingsRef.current, ...modelDrawingsRef.current]
                    .find(d => d.shortId?.toUpperCase() === upper);
                spotlightIdRef.current = found ? found.id : null;
            }
            syncPrimitive();
        };
        window.addEventListener('august:chart-spotlight', onSpotlight);
        return () => window.removeEventListener('august:chart-spotlight', onSpotlight);
    }, [syncPrimitive]);

    // Brighten the plan line whose tile the pointer is on in the chat, without a render.
    useEffect(() => {
        const onPlanSpotlight = (ev: Event): void => {
            const detail = (ev as CustomEvent<{ symbol?: string; level?: PlanSpotlightLevel | null }>).detail;
            const sameCoin = !detail?.symbol || detail.symbol.toUpperCase() === symbol.toUpperCase();
            spotlightIdRef.current = sameCoin ? findPlanLevelDrawingId(modelDrawingsRef.current, detail?.level ?? null) : null;
            syncPrimitive();
        };
        window.addEventListener('august:chart-plan-spotlight', onPlanSpotlight);
        return () => window.removeEventListener('august:chart-plan-spotlight', onPlanSpotlight);
    }, [syncPrimitive, symbol]);

    useEffect(() => {
        planOverlayRef.current = planOverlay;
        syncPrimitive();
    }, [planOverlay?.guide, planOverlay?.bands, syncPrimitive]);

    useEffect(() => {
        syncPrimitive();
        scheduleRepaint();
    }, [drawings, modelDrawings, paperDrawings, selectedDrawingId, visibilityScope, showLowerTfDrawings, interval, priceScaleMode, harnessSizing, syncPrimitive, scheduleRepaint]);

    // Drop the selection when its drawing is hidden.
    useEffect(() => {
        if (!selectedDrawingId) return;
        const interactive = filterInteractiveDrawings({
            userDrawings: drawings,
            modelDrawings: modelDrawings ?? [],
            visibilityScope,
            activeTf: interval,
        });
        if (!interactive.some(d => d.id === selectedDrawingId)) {
            setSelectedDrawingId(null);
        }
    }, [drawings, modelDrawings, visibilityScope, selectedDrawingId]);

    useEffect(() => {
        try {
            chartRef.current?.priceScale('right')?.applyOptions({
                mode: activeScaleMode === 'logarithmic'
                    ? LwcPriceScaleMode.Logarithmic
                    : activeScaleMode === 'percentage'
                        ? LwcPriceScaleMode.Percentage
                        : LwcPriceScaleMode.Normal,
                autoScale: activeAutoScale,
            });
            syncPrimitive();
            scheduleRepaint();
        } catch { /* chart tearing down */ }
    }, [activeScaleMode, activeAutoScale, syncPrimitive, scheduleRepaint]);

    useEffect(() => {
        try {
            const c = showGrid ? 'rgba(255,255,255,0.025)' : 'transparent';
            chartRef.current?.applyOptions({
                grid: { vertLines: { color: c }, horzLines: { color: c } },
            });
        } catch { /* chart tearing down */ }
    }, [showGrid]);

    useEffect(() => {
        const chart = chartRef.current;
        const cs = candlesRef.current;
        if (!chart || !cs) return;
        try {
            if (candleStyle === 'line') {
                cs.applyOptions({
                    upColor: 'transparent',
                    downColor: 'transparent',
                    borderVisible: false,
                    wickVisible: false,
                });
                if (!closeLineRef.current) {
                    closeLineRef.current = chart.addSeries(LineSeries, {
                        color: chartColor('--color-zinc-200', '#e4e4e7'),
                        lineWidth: 2,
                        priceLineVisible: false,
                        lastValueVisible: false,
                    });
                }
                closeLineRef.current.setData(
                    chartRowsRef.current.map(r => ({ time: r.time as UTCTimestamp, value: r.close })),
                );
            } else {
                if (closeLineRef.current) {
                    try { chart.removeSeries(closeLineRef.current); } catch { /* removed */ }
                    closeLineRef.current = null;
                }
                const up = CANDLE_UP();
                const dn = CANDLE_DOWN();
                cs.applyOptions({
                    upColor: candleStyle === 'hollow' ? 'transparent' : up,
                    downColor: dn,
                    borderVisible: true,
                    borderUpColor: up,
                    borderDownColor: dn,
                    wickVisible: true,
                    wickUpColor: up,
                    wickDownColor: dn,
                });
            }
        } catch { /* chart tearing down */ }
    }, [candleStyle, status, symbol, interval]);

    const handleResetView = useCallback((): void => {
        try {
            setScaleMode('normal');
            setAutoScale(true);
            chartRef.current?.priceScale('right')?.applyOptions({
                mode: LwcPriceScaleMode.Normal,
                autoScale: true,
            });
            chartRef.current?.timeScale()?.fitContent?.();
            syncPrimitive();
            scheduleRepaint();
        } catch { /* chart tearing down */ }
    }, [setScaleMode, setAutoScale, syncPrimitive, scheduleRepaint]);

    useEffect(() => {
        if (!onResetViewRef) return;
        onResetViewRef.current = handleResetView;
        return () => { onResetViewRef.current = null; };
    }, [onResetViewRef, handleResetView]);

    const publishDrawings = useCallback((next: ChartDrawing[]): void => {
        setDrawings(next);
        drawingsRef.current = next;
        drawingsControl('user', sessionId, symbol).replace(next);
        onDrawingsChange?.(next);
        syncPrimitive({ userDrawings: next });
    }, [symbol, sessionId, onDrawingsChange, syncPrimitive]);

    const publishModelDrawings = useCallback((next: ChartDrawing[]): void => {
        modelDrawingsRef.current = next;
        onReplaceModelDrawingsRef.current?.(next);
        syncPrimitive({ modelDrawings: next });
    }, [syncPrimitive]);

    /** Change the drawings, with undo. */
    const commitDrawingChange = useCallback((nextUser: ChartDrawing[], nextModel?: ChartDrawing[]): void => {
        const resolvedModel = nextModel ?? modelDrawingsRef.current;
        const nextHistory = pushDrawingSnapshot(historyRef.current, { userDrawings: nextUser, modelDrawings: resolvedModel });
        syncHistoryMeta(nextHistory);
        publishDrawings(nextUser);
        if (nextModel !== undefined) publishModelDrawings(nextModel);
    }, [publishDrawings, publishModelDrawings, syncHistoryMeta]);

    /** Change one drawing, whoever drew it. */
    const patchDrawing = useCallback((id: string, change: (d: ChartDrawing) => ChartDrawing): void => {
        const apply = (list: ChartDrawing[]): ChartDrawing[] =>
            list.map(d => (d.id === id ? bumpDrawingVersion(change(d)) : d));
        if (modelDrawingsRef.current.some(d => d.id === id)) {
            commitDrawingChange(drawingsRef.current, apply(modelDrawingsRef.current));
        } else {
            commitDrawingChange(apply(drawingsRef.current));
        }
    }, [commitDrawingChange]);

    const newUserDrawing = useCallback((params: {
        kind: DrawKind;
        points: DrawPoint[];
        shortId: string;
        color: string;
        label?: string;
    }): ChartDrawing => ({
        id: createDrawingId(),
        shortId: params.shortId,
        origin: 'user',
        createdOnTf: interval,
        version: 1,
        kind: params.kind,
        points: params.points,
        color: params.color,
        createdAt: Date.now(),
        ...(params.label !== undefined ? { label: params.label } : {}),
        drawnPrice: markPrice ?? lastPrice ?? undefined,
        width: lineWidth,
    }), [interval, markPrice, lastPrice, lineWidth]);

    const handleDrawHlineAtPrice = useCallback((price: number): void => {
        if (!Number.isFinite(price) || price <= 0) return;
        const bars = chartRowsRef.current;
        const t = bars.length > 0 ? bars[bars.length - 1].time : Math.floor(Date.now() / 1000);
        const shortId = allocateDrawingShortId(symbol, [...drawingsRef.current, ...modelDrawingsRef.current]);
        const created = newUserDrawing({ kind: 'hline', points: [{ t, p: price }], shortId, color });
        commitDrawingChange([...drawingsRef.current, created]);
        setSelectedDrawingId(created.id);
        showChartNotice(`Placed ${shortId} @ $${fmtPriceForChart(price)}`);
    }, [symbol, color, newUserDrawing, commitDrawingChange, showChartNotice]);

    const handleArmWatchAtPrice = useCallback((price: number, notePrefix = 'Chart level'): void => {
        const armed = watchService.armLevelWatch({
            symbol,
            price,
            liveMark: markPrice ?? lastPrice ?? null,
            note: `${notePrefix} @ $${fmtPriceForChart(price)}`,
            sid: sessionId,
        });
        if (!armed) return;
        const { condition } = armed;
        showChartNotice(
            armed.result === 'armed'
                ? `Watch armed: ${symbol.replace(/USDT$/i, '')} ${condition} $${fmtPriceForChart(price)}`
                : `Watch refused — mark already ${condition} $${fmtPriceForChart(price)}`,
        );
    }, [symbol, sessionId, markPrice, lastPrice, showChartNotice]);

    const handleStagePaperLimitAtPrice = useCallback(async (price: number, side: 'long' | 'short'): Promise<void> => {
        if (planMode) {
            showChartNotice('Blocked in Plan Mode (read-only) — toggle Plan Mode off to stage paper orders');
            return;
        }
        if (!paperEnabled) {
            showChartNotice('Paper Mode is off — enable Paper Mode in Settings');
            return;
        }
        const atr = computeAtr14(chartRowsRef.current.slice(-200));
        const { receipt, cut } = await placeChartPaperLimit(chartPaperLimit(symbol, price, side, atr, harnessSizingRef.current));
        if (receipt.ok) {
            showChartNotice(`Staged Paper Limit ${side.toUpperCase()} @ $${fmtPriceForChart(price)}${cut}`);
        } else {
            showChartNotice(`Paper refused: ${receipt.reason ?? receipt.error ?? 'blocked'}`);
        }
    }, [planMode, paperEnabled, symbol, showChartNotice]);

    const handleAskAugust = useCallback((snippet: string): void => {
        window.dispatchEvent(new CustomEvent('august:composer-inject', {
            detail: { text: snippet, focus: true },
        }));
    }, []);

    const handleStagePaperFromPositionBox = useCallback(async (sel: ChartDrawing): Promise<void> => {
        if (!isPositionBoxKind(sel.kind)) return;
        if (planMode) {
            showChartNotice('Blocked in Plan Mode (read-only) — toggle Plan Mode off to stage paper orders');
            return;
        }
        if (!paperEnabled) {
            showChartNotice('Paper Mode is off — enable Paper Mode in Settings');
            return;
        }
        const readout = computePositionBoxReadout(sel.kind, sel.points, harnessSizingRef.current);
        if (!readout || readout.inverted) {
            showChartNotice('Position box geometry is inverted — adjust SL/TP before staging');
            return;
        }
        const side = readout.direction === 'Long' ? 'long' : 'short';
        const receipt = await submitPaperOrder({
            action: 'open_limit',
            symbol,
            side,
            entry_price: readout.entry,
            stop_loss: readout.stopLoss,
            take_profits: [readout.takeProfit],
            risk_pct: harnessSizingRef.current.riskPercent,
            leverage: harnessSizingRef.current.leverage,
            thesis: `Position box ${sel.shortId ?? ''} (${readout.direction} Net ${readout.netRR.toFixed(2)}R)`.trim(),
        });
        if (receipt.ok) {
            showChartNotice(`Staged Paper ${readout.direction} @ $${fmtPriceForChart(readout.entry)} (SL $${fmtPriceForChart(readout.stopLoss)})`);
        } else {
            showChartNotice(`Paper refused: ${receipt.reason ?? receipt.error ?? 'blocked'}`);
        }
    }, [planMode, paperEnabled, symbol, showChartNotice]);

    const handleUndoDrawing = useCallback((): void => {
        const nextHistory = undoDrawingState(historyRef.current);
        if (nextHistory === historyRef.current) return;
        syncHistoryMeta(nextHistory);
        publishDrawings(nextHistory.present.userDrawings);
        publishModelDrawings(nextHistory.present.modelDrawings);
        setSelectedDrawingId(null);
        setInspector(null);
    }, [publishDrawings, publishModelDrawings, syncHistoryMeta]);

    const handleRedoDrawing = useCallback((): void => {
        const nextHistory = redoDrawingState(historyRef.current);
        if (nextHistory === historyRef.current) return;
        syncHistoryMeta(nextHistory);
        publishDrawings(nextHistory.present.userDrawings);
        publishModelDrawings(nextHistory.present.modelDrawings);
        setSelectedDrawingId(null);
        setInspector(null);
    }, [publishDrawings, publishModelDrawings, syncHistoryMeta]);

    const handleClearAgentDrawings = useCallback((): void => {
        const { history: nextHistory, removedCount } = clearAgentDrawingsFromHistory(historyRef.current);
        if (removedCount === 0) return;
        syncHistoryMeta(nextHistory);
        publishDrawings(nextHistory.present.userDrawings);
        publishModelDrawings(nextHistory.present.modelDrawings);
        setSelectedDrawingId(null);
        setInspector(null);
    }, [publishDrawings, publishModelDrawings, syncHistoryMeta]);

    const handleClearUserDrawings = useCallback((): void => {
        if (drawingsRef.current.length === 0) return;
        commitDrawingChange([], modelDrawingsRef.current);
        setSelectedDrawingId(null);
        setInspector(null);
    }, [commitDrawingChange]);

    const handleClearAllDrawings = useCallback((): void => {
        if (drawingsRef.current.length === 0 && modelDrawingsRef.current.length === 0) return;
        commitDrawingChange([], []);
        setSelectedDrawingId(null);
        setInspector(null);
    }, [commitDrawingChange]);

    const allLocked = useMemo(() => {
        const combined = [...drawings, ...(modelDrawings ?? [])];
        return combined.length > 0 && combined.every(d => d.locked === true);
    }, [drawings, modelDrawings]);

    const handleToggleLockAll = useCallback((): void => {
        const nextLocked = !allLocked;
        const nextUser = drawingsRef.current.map(d => bumpDrawingVersion({ ...d, locked: nextLocked }));
        const nextModel = modelDrawingsRef.current.map(d => bumpDrawingVersion({ ...d, locked: nextLocked }));
        commitDrawingChange(nextUser, nextModel);
    }, [allLocked, commitDrawingChange]);

    const deleteDrawingById = useCallback((id: string): void => {
        const inUser = drawingsRef.current.some(d => d.id === id);
        const inModel = modelDrawingsRef.current.some(d => d.id === id);
        if (!inUser && !inModel) return;
        // A locked drawing must be unlocked first.
        const target = [...drawingsRef.current, ...modelDrawingsRef.current].find(d => d.id === id);
        if (target?.locked === true) return;
        const nextUser = inUser ? drawingsRef.current.filter(d => d.id !== id) : drawingsRef.current;
        const nextModel = inModel ? modelDrawingsRef.current.filter(d => d.id !== id) : modelDrawingsRef.current;
        if (inModel && !onReplaceModelDrawingsRef.current) {
            onRemoveModelShape?.(id);
            if (inUser) commitDrawingChange(nextUser);
        } else {
            commitDrawingChange(nextUser, nextModel);
        }
        if (selectedDrawingIdRef.current === id) setSelectedDrawingId(null);
        setInspector(prev => (prev?.drawingId === id ? null : prev));
    }, [commitDrawingChange, onRemoveModelShape]);

    // Keyboard shortcuts.
    useEffect(() => {
        const onKeyDown = (ev: KeyboardEvent): void => {
            const target = ev.target as HTMLElement | null;
            if (isEditableKeyboardTarget(target?.tagName, target?.isContentEditable)) return;
            if (ev.key === 'Escape') {
                if (draft) setDraft(null);
                if (measureDragRef.current) {
                    measureDragRef.current = null;
                    setMeasureReadout(null);
                    scheduleRepaint();
                }
                if (inspector) setInspector(null);
                if (selectedDrawingIdRef.current) setSelectedDrawingId(null);
                if (toolRef.current !== 'cursor') setTool('cursor');
                return;
            }
            if ((ev.key === 'Delete' || ev.key === 'Backspace') && selectedDrawingIdRef.current) {
                ev.preventDefault();
                deleteDrawingById(selectedDrawingIdRef.current);
                return;
            }
            const mod = ev.ctrlKey || ev.metaKey;
            const lower = ev.key.toLowerCase();
            if (mod && ev.altKey && lower === 'd') {
                ev.preventDefault();
                setRailCollapsed(v => !v);
                return;
            }
            if (mod && ev.altKey && lower === 'h') {
                ev.preventDefault();
                setVisibilityScope(prev => (prev === 'hide_all' ? 'all' : 'hide_all'));
                return;
            }
            if (mod && !ev.altKey && !ev.shiftKey && (ev.key === '\\' || ev.code === 'Backslash')) {
                if (onToggleChartFocus) {
                    ev.preventDefault();
                    onToggleChartFocus();
                }
                return;
            }
            if (ev.altKey && !mod) {
                if (ev.shiftKey && lower === 'r') {
                    ev.preventDefault();
                    setTool('rect');
                    setDraft(null);
                    return;
                }
                if (!ev.shiftKey) {
                    if (lower === 'r') {
                        ev.preventDefault();
                        handleResetView();
                        return;
                    }
                    const altMap: Record<string, DrawTool> = {
                        t: 'trend',
                        h: 'hline',
                        j: 'hray',
                        v: 'vline',
                        f: 'fib',
                        a: 'text',
                    };
                    const mapped = altMap[lower];
                    if (mapped) {
                        ev.preventDefault();
                        setTool(mapped);
                        setDraft(null);
                        return;
                    }
                }
            }
            if (mod && lower === 'z' && !ev.shiftKey) {
                if (canUndoDrawing(historyRef.current)) {
                    ev.preventDefault();
                    handleUndoDrawing();
                }
                return;
            }
            if (mod && (lower === 'y' || (lower === 'z' && ev.shiftKey))) {
                if (canRedoDrawing(historyRef.current)) {
                    ev.preventDefault();
                    handleRedoDrawing();
                }
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [draft, inspector, deleteDrawingById, handleUndoDrawing, handleRedoDrawing, handleResetView, onToggleChartFocus]);

    // Create the chart once.
    useEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        const chart = createChart(host, {
            autoSize: true,
            layout: {
                background: { color: 'transparent' },
                textColor: chartColor('--color-zinc-500', '#9d998f'),
                attributionLogo: false,
            },
            grid: {
                vertLines: { color: 'rgba(255,255,255,0.025)' },
                horzLines: { color: 'rgba(255,255,255,0.025)' },
            },
            rightPriceScale: {
                borderColor: 'rgba(255,255,255,0.08)',
                scaleMargins: { top: 0.12, bottom: 0.12 },
                entireTextOnly: true,
            },
            timeScale: {
                borderColor: 'rgba(255,255,255,0.08)', timeVisible: true, secondsVisible: false,
                // Philippine time. The library shows UTC.
                tickMarkFormatter: (time: number | { year: number; month: number; day: number }, tickMarkType: unknown) => {
                    if (typeof time !== 'number') return `${time.year}-${String(time.month).padStart(2, '0')}-${String(time.day).padStart(2, '0')}`;
                    // 0 and 1 are times of day, 2 and up are dates.
                    return phtAxisTick(time, Number(tickMarkType) >= 2 ? 'day' : 'time');
                },
            },
            localization: {
                timeFormatter: (time: number | { year: number; month: number; day: number }) =>
                    typeof time === 'number' ? phtAxisTick(time, 'full') : `${phtAxisTick(Date.UTC(time.year, time.month - 1, time.day) / 1000, 'day')}`,
            },
            crosshair: { mode: 0 },
        });
        const candles = chart.addSeries(CandlestickSeries, {
            upColor: CANDLE_UP(), downColor: CANDLE_DOWN(),
            borderUpColor: CANDLE_UP(), borderDownColor: CANDLE_DOWN(),
            wickUpColor: CANDLE_UP(), wickDownColor: CANDLE_DOWN(),
            // The chart draws its own dotted line and tag, which carries a countdown.
            priceLineVisible: false,
            lastValueVisible: false,
        });
        const volume = chart.addSeries(HistogramSeries, {
            priceFormat: { type: 'volume' },
            priceScaleId: 'volume',
            lastValueVisible: false,
        });
        chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
        const drawingsPrimitive = new ChartDrawingsPrimitive();
        try {
            candles.attachPrimitive(drawingsPrimitive);
            candles.attachPrimitive(lastTagWatcher);
            candles.attachPrimitive(paperTrades);
            primitiveRef.current = drawingsPrimitive;
        } catch {
            primitiveRef.current = null;
        }
        chartRef.current = chart;
        candlesRef.current = candles;
        volumeRef.current = volume;
        // The pointer moves many times a frame. Update once per frame, and the legend only when the candle under
        // it changes.
        let crossFrame: number | null = null;
        let pendingCrossTime: number | null = null;
        let pendingCrossY: number | null = null;
        let pendingCrossPane = 1;
        const flushCrosshair = (): void => {
            crossFrame = null;
            const t = pendingCrossTime;
            const y = pendingCrossY;
            const pane = pendingCrossPane;
            const data = legendRef.current;
            if (typeof t === 'number' && data && t !== legendTimeRef.current) {
                legendTimeRef.current = t;
                const idx = data.times.indexOf(t);
                const bar = idx >= 0 ? data.bars[idx] : undefined;
                if (bar) {
                    const values: Record<string, number | null> = {};
                    for (const [k, s] of Object.entries(data.series)) values[k] = s[idx] ?? null;
                    hoverReadout.setBar({ time: t, ...bar, values });
                }
            }
            setHoveredCandleAttr(typeof t === 'number' ? t : null);
            // The price under the pointer and its distance from the last price. Main pane only.
            const cs = candlesRef.current;
            if (typeof y !== 'number' || pane !== 0 || !cs || typeof cs.coordinateToPrice !== 'function') {
                hoverReadout.setCross(null);
                return;
            }
            const price = cs.coordinateToPrice(y as never);
            const rows = chartRowsRef.current;
            const lastClose = rows.length > 0 ? rows[rows.length - 1].close : undefined;
            if (price === null || price === undefined || !Number.isFinite(Number(price)) || !lastClose) {
                hoverReadout.setCross(null);
                return;
            }
            const p = Number(price);
            hoverReadout.setCross({ y, price: p, pct: ((p - lastClose) / lastClose) * 100 });
        };
        const onCrosshair = (param: Parameters<Parameters<IChartApi['subscribeCrosshairMove']>[0]>[0]) => {
            // Only entering or leaving the plot renders this component.
            const over = !!param?.time;
            if (over !== overPlotRef.current) {
                overPlotRef.current = over;
                setOverPlot(over);
            }
            measureAxis();
            const t = param?.time;
            setHoveredCandle(typeof t === 'number' && param?.point ? t : null);
            pendingCrossTime = typeof t === 'number' ? t : null;
            pendingCrossY = param?.point && Number.isFinite(Number(param.point.y)) ? Number(param.point.y) : null;
            pendingCrossPane = typeof param?.paneIndex === 'number' ? param.paneIndex : 0;
            if (crossFrame === null) crossFrame = window.requestAnimationFrame(flushCrosshair);
        };
        chart.subscribeCrosshairMove(onCrosshair);
        return () => {
            stopHoverAnimation();
            hoverAnimsRef.current.clear();
            hoveredCandleTimeRef.current = null;
            if (crossFrame !== null) {
                window.cancelAnimationFrame(crossFrame);
                crossFrame = null;
            }
            chart.unsubscribeCrosshairMove(onCrosshair);
            try { candles.detachPrimitive(paperTrades); } catch { /* chart removed */ }
            if (primitiveRef.current) {
                try { candles.detachPrimitive(primitiveRef.current); } catch { /* chart removed */ }
                primitiveRef.current = null;
            }
            chart.remove();
            chartRef.current = null;
            candlesRef.current = null;
            volumeRef.current = null;
            chartRowsRef.current = [];
            indicatorSeriesRef.current = [];
            subPaneSeriesRef.current = [];
            levelLinesRef.current = [];
            lastLineRef.current = null;
            chatLevelLinesRef.current = new Map();
        };
    }, [measureAxis, setHoveredCandle, stopHoverAnimation, hoverReadout, setHoveredCandleAttr, lastTagWatcher, paperTrades]);

    const dataSymbolRef = useRef(symbol);
    const fittedViewRef = useRef(''); // the coin and timeframe whose history the chart holds: a feed drop keeps the trader's zoom

    useEffect(() => {
        // The parent clears the last candle after this runs, so this one is from the coin or timeframe being
        // left.
        staleKlineRef.current = liveKlineRef.current;
        // A new coin: clear the old one's prices now, not when the new candles arrive.
        if (dataSymbolRef.current !== symbol) {
            dataSymbolRef.current = symbol;
            if (lastLineRef.current) {
                try { candlesRef.current?.removePriceLine(lastLineRef.current); } catch { /* series gone */ }
                lastLineRef.current = null;
            }
            clearLastTag();
            // The pointer may still be on the old coin's candle.
            hoverReadout.setBar(null);
            hoverReadout.setCross(null);
            legendRef.current = null;
            legendTimeRef.current = null; // two coins share bar times
            setOverPlot(false);
            setStatus('loading');
            candlesRef.current?.setData([]);
            volumeRef.current?.setData([]);
            chartRowsRef.current = [];
            fittedViewRef.current = '';
            syncPrimitive();
            lastTickRef.current = Date.now();
        }
        let cancelled = false;
        let timer = 0;
        let watchdog = 0;
        // The stall check fires while a load may still be running.
        let inFlight = false;
        const view = `${symbol}|${interval}`;
        const load = async (mayUseCache: boolean): Promise<void> => {
            if (cancelled || inFlight) return;
            window.clearTimeout(timer); // one retry pending at a time, whoever asked
            inFlight = true;
            try {
                // Only the first load may use the cache. It lasts 30 s, longer than the refresh.
                const klines = await fetchKlines(symbol, toKlineInterval(interval), HISTORY_BARS, mayUseCache ? undefined : { noCache: true });
                if (cancelled) return;
                const cs = candlesRef.current;
                const vs = volumeRef.current;
                if (!cs || !vs || klines.length === 0) { setStatus('unavailable'); timer = window.setTimeout(() => void load(false), 4000); return; }
                const candles = toCandles(klines);
                chartRowsRef.current = candles;
                cs.applyOptions({ priceFormat: axisPriceFormat(candles[candles.length - 1]?.close ?? NaN) });
                cs.setData(candles.map(c => ({ ...c, time: c.time as UTCTimestamp })));
                vs.setData(toVolumes(klines).map(v => ({ ...v, time: v.time as UTCTimestamp })));
                setStatus('live');
                // Asked here because a retry can be the first load to succeed.
                if (fittedViewRef.current !== view) { fittedViewRef.current = view; setLoadSeq(n => n + 1); } else refreshIndicatorsRef.current(true);
                lastTickRef.current = Date.now();
                // The rows were replaced, so the drawings need the new ones.
                syncPrimitive();
                // Paint now. If `status` was already 'live', nothing else would.
                repaintRef.current();
                if (!live) timer = window.setTimeout(() => void load(false), REFRESH_MS);
            } catch {
                // Inside the check, or a coin the trader has left keeps retrying for ever.
                if (!cancelled) {
                    setStatus('unavailable');
                    timer = window.setTimeout(() => void load(false), 4000);
                }
            } finally {
                inFlight = false;
            }
        };
        void load(fittedViewRef.current !== view);
        retryLoadRef.current = () => void load(false);
        if (live) {
            // Reload when the feed goes quiet, so the last candle is never stuck.
            watchdog = window.setInterval(() => {
                if (Date.now() - lastTickRef.current > LIVE_STALL_MS) void load(false);
            }, 5000);
        }
        return () => { cancelled = true; retryLoadRef.current = null; window.clearTimeout(timer); window.clearInterval(watchdog); };
    }, [symbol, interval, live, syncPrimitive]);

    // Live candle: update the last bar.
    useEffect(() => {
        if (!liveKline || liveKline === staleKlineRef.current || !candlesRef.current || !volumeRef.current) return;
        const t = Math.floor(liveKline.openTime / 1000);
        const view = `${symbol}|${interval}`;
        if (!takesLiveBar(fittedViewRef.current, view, chartRowsRef.current.at(-1)?.time, t)) return;
        lastTickRef.current = Date.now(); // only a bar the chart took: refused ones must not quiet the stall watchdog
        candlesRef.current.update({
            time: t as UTCTimestamp,
            open: liveKline.open, high: liveKline.high, low: liveKline.low, close: liveKline.close,
        });
        {
            const rows = chartRowsRef.current;
            const lastRow = rows[rows.length - 1];
            const row: ChartRow = { time: t, open: liveKline.open, high: liveKline.high, low: liveKline.low, close: liveKline.close, volume: liveKline.volume };
            if (lastRow && lastRow.time === t) rows[rows.length - 1] = row;
            else rows.push(row);
        }
        volumeRef.current.update({
            time: t as UTCTimestamp,
            value: liveKline.volume,
            color: liveKline.close >= liveKline.open ? VOLUME_UP : VOLUME_DOWN,
        });
        // The candle closed: fetch its final prices, past the cache.
        if (liveKline.closed) {
            const cs = candlesRef.current;
            void fetchKlines(symbol, toKlineInterval(interval), 3, { noCache: true }).then(kl => {
                if (kl.length === 0 || cs.data().length === 0) return;
                const last = kl[kl.length - 1];
                const tClosed = Math.floor(last.time / 1000);
                if (!takesLiveBar(fittedViewRef.current, view, chartRowsRef.current.at(-1)?.time, tClosed)) return;
                cs.update({ time: tClosed as UTCTimestamp, open: last.open, high: last.high, low: last.low, close: last.close });
                {
                    const rows = chartRowsRef.current;
                    const row: ChartRow = { time: tClosed, open: last.open, high: last.high, low: last.low, close: last.close, volume: last.volume, takerBuyVolume: last.takerBuyVolume };
                    if (rows.length && rows[rows.length - 1].time === tClosed) rows[rows.length - 1] = row;
                    else rows.push(row);
                }
                refreshIndicatorsRef.current(true);
            }).catch(() => { /* the next tick or the watchdog covers it */ });
            refreshIndicatorsRef.current(true);
        }
    }, [liveKline, symbol, interval]);

    // The dotted last-price line, in the last candle's color.
    useEffect(() => {
        const cs = candlesRef.current;
        if (!cs) return;
        // First, because an existing line returns below.
        syncLastTag();
        const removeLine = (): void => {
            if (lastLineRef.current) {
                try { cs.removePriceLine?.(lastLineRef.current); } catch { /* already gone */ }
                lastLineRef.current = null;
            }
        };
        const data = (cs.data?.() ?? []) as readonly { open: number; close: number }[];
        const last = data[data.length - 1];
        if (!last) { removeLine(); return; }
        const up = last.close >= last.open;
        const color = up ? chartColor('--color-emerald-500', '#22c55e') : chartColor('--color-rose-500', '#ef4444');
        const opts = { price: last.close, color, lineWidth: 1 as const, lineStyle: 1 as const };
        if (lastLineRef.current) {
            try { lastLineRef.current.applyOptions(opts); return; } catch { removeLine(); }
        }
        try {
            lastLineRef.current = cs.createPriceLine({ ...opts, axisLabelVisible: false }) ?? null;
        } catch { /* series without price-line support (test mock) */ }
    }, [symbol, lastPrice, status, interval, liveKline, syncLastTag]);

    // Rebuild the study lines when the coin, timeframe or set of studies changes. Removing a pane moves the
    // others, so they are all rebuilt together. Between rebuilds `refreshIndicatorsRef` updates the same
    // lines, so they follow the live price without flicker.
    useEffect(() => {
        const chart = chartRef.current;
        if (!chart) return;
        for (const s of indicatorSeriesRef.current) { try { chart.removeSeries(s); } catch { /* already gone */ } }
        indicatorSeriesRef.current = [];
        indicatorDefsRef.current = [];
        const candles = chartRowsRef.current.length > 0
            ? chartRowsRef.current
            : (candlesRef.current?.data?.() ?? []) as readonly ChartRow[];
        // Before the return below, or a study switched off during a load stays painted.
        const visible = indicatorSettings.visible;
        visibleRef.current = visible;
        bandRef.current = null;
        bandCalcRef.current = null;
        if (candles.length === 0) { refreshIndicatorsRef.current = () => {}; scheduleRepaint(); return; }
        const main = addMainStudies(chart, visible, () => avwapAnchorRef.current);
        indicatorSeriesRef.current = main.series;
        bandCalcRef.current = main.band;
        for (const s of subPaneSeriesRef.current) { try { chart.removeSeries(s); } catch { /* already gone */ } }
        subPaneSeriesRef.current = [];
        while (chart.panes().length > 1) {
            try { chart.removePane(chart.panes().length - 1); } catch { break; }
        }
        const sub = addSubPaneStudies(chart, visible);
        subPaneSeriesRef.current = sub.series;
        indicatorDefsRef.current = [...main.defs, ...sub.defs];
        refreshIndicatorsRef.current = (full: boolean): void => {
            const cs = chartRowsRef.current.length > 0
                ? chartRowsRef.current
                : (candlesRef.current?.data?.() ?? []) as readonly ChartRow[];
            if (cs.length === 0) return;
            const times = cs.map(c => c.time as UTCTimestamp);
            const legendSeries: Record<string, Series> = {};
            // Levels and swings are not lines, so `repaint` draws them.
            sessionLevelsRef.current = [];
            swingsRef.current = null;
            const reference = cs[cs.length - 1].close;
            const visibleNow = visibleRef.current;
            if (visibleNow.sessionLevels && Number.isFinite(reference)) {
                sessionLevelsRef.current = readSessionLevels(cs, reference);
            }
            if (visibleNow.swings) {
                swingsRef.current = readSwings(cs);
            }
            for (const def of indicatorDefsRef.current) {
                const values = def.calc(cs);
                if (def.name) legendSeries[def.name] = values;
                const points = studyPoints(def.kind, times, values);
                try {
                    if (full || points.length === 0) def.series.setData(points);
                    else def.series.update(points[points.length - 1]);
                } catch {
                    // `update` refuses a time before its last point, which CVD can produce: the open candle has no
                    // taker volume. Rewrite the line instead.
                    try { def.series.setData(points); } catch { /* unmounted */ }
                }
            }
            const bandCalc = bandCalcRef.current;
            if (bandCalc) {
                const band = bandCalc(cs);
                bandRef.current = { times: cs.map(c => c.time), upper: band.upper, lower: band.lower };
                legendSeries.bollMid = band.mid;
                legendSeries.bollUpper = band.upper;
                legendSeries.bollLower = band.lower;
            }
            // A tick changes only the last row, so patch it rather than rebuild a thousand.
            const lastRow = cs[cs.length - 1];
            const prevLegend = legendRef.current;
            if (!full && prevLegend && prevLegend.times.length === cs.length && prevLegend.bars.length === cs.length) {
                prevLegend.times[cs.length - 1] = lastRow.time;
                prevLegend.bars[cs.length - 1] = { open: lastRow.open, high: lastRow.high, low: lastRow.low, close: lastRow.close };
                prevLegend.volumes.set(lastRow.time, (volumeRef.current?.data?.() as readonly { time: number; value: number }[] | undefined)?.slice(-1)[0]?.value ?? 0);
                prevLegend.series = legendSeries;
            } else {
                legendRef.current = {
                    times: cs.map(c => c.time),
                    bars: cs.map(c => ({ open: c.open, high: c.high, low: c.low, close: c.close })),
                    volumes: new Map(((volumeRef.current?.data?.() ?? []) as readonly { time: number; value: number }[])
                        .map(p => [p.time, p.value] as const)),
                    series: legendSeries,
                };
            }
            // On the next frame. The library has not laid out the new panes yet, so painting now would use the
            // old positions.
            scheduleRepaint();
            // Keep the resting legend on the latest candle.
            if ((!overPlotRef.current || legendTimeRef.current === null) && cs.length > 0) {
                const lastIdx = cs.length - 1;
                const row = cs[lastIdx];
                const values: Record<string, number | null> = {};
                for (const [k, s] of Object.entries(legendSeries)) values[k] = s[lastIdx] ?? null;
                hoverReadout.setBar({ time: row.time, open: row.open, high: row.high, low: row.low, close: row.close, values });
            }
        };
        refreshIndicatorsRef.current(true);
    }, [symbol, interval, indicatorSettings, status, loadSeq, scheduleRepaint]);

    // After the rebuild above, so no line still holds the old timeframe.
    useEffect(() => {
        if (loadSeq > 0) return openOnRecentBars(chartRef.current?.timeScale(), () => chartRowsRef.current.length);
    }, [loadSeq]);

    // Each tick updates the studies, and a closed candle recalculates them.
    useEffect(() => {
        if (!liveKline || liveKline === staleKlineRef.current) return;
        refreshIndicatorsRef.current(liveKline.closed === true);
    }, [liveKline]);

    /** With the pointer away, the legend shows the last candle. */
    useEffect(() => {
        if (overPlot) return;
        const data = legendRef.current;
        if (!data || data.times.length === 0) return;
        const idx = data.times.length - 1;
        const bar = data.bars[idx];
        if (!bar) return;
        const values: Record<string, number | null> = {};
        for (const [k, s] of Object.entries(data.series)) values[k] = s[idx] ?? null;
        hoverReadout.setBar({ time: data.times[idx], ...bar, values });
        // So pointing at the same candle again counts as a change.
        legendTimeRef.current = data.times[idx];
        setHoveredCandleAttr(null);
    }, [overPlot, indicatorSettings, symbol, interval, status, hoverReadout, setHoveredCandleAttr]);

    const volumeFor = useCallback((time: number): number | null => {
        const v = legendRef.current?.volumes.get(time);
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
    }, []);

    // The chat's levels. The dock decides which to show; this adds, updates and removes the lines.
    useEffect(() => {
        const cs = candlesRef.current;
        const lines = (chatLevels && chatLevels.symbol === symbol ? chatLevels.lines : [])
            .filter(l => l.state !== 'hidden' && Number.isFinite(l.price) && l.price > 0);
        const wanted = new Map(lines.map(l => [l.id, l] as const));
        for (const [id, line] of [...chatLevelLinesRef.current]) {
            if (!wanted.has(id)) {
                try { cs?.removePriceLine?.(line); } catch { /* already gone */ }
                chatLevelLinesRef.current.delete(id);
            }
        }
        if (!cs) return;
        for (const l of wanted.values()) {
            const bright = l.state === 'pinned' || l.state === 'preview';
            const opts = {
                // Half strength unless pinned or pointed at.
                price: l.price,
                color: bright ? l.color : `${l.color}80`,
                lineWidth: l.state === 'preview' ? 2 : 1,
                lineStyle: 2,
                axisLabelVisible: true,
                title: l.label,
            } as const;
            const existing = chatLevelLinesRef.current.get(l.id);
            if (existing) {
                try { existing.applyOptions(opts); continue; } catch { /* recreate below */ }
            }
            try {
                chatLevelLinesRef.current.set(l.id, cs.createPriceLine(opts));
            } catch { /* series without price-line support (test mock) */ }
        }
    }, [chatLevels, symbol, status]);

    // The verdict's entry, stop and targets.
    useEffect(() => {
        const chart = chartRef.current;
        const cs = candlesRef.current;
        if (!chart || !cs) return;
        const next = verdictLevels(verdict, symbol);
        setLevels(next);
        levelLinesRef.current.forEach(l => { try { chart.removeSeries(l); } catch { /* already gone */ } });
        levelLinesRef.current = next.map(level => {
            const line = chart.addSeries(LineSeries, {
                color: level.color,
                lineWidth: 1,
                lineStyle: level.dashed ? 2 : 0,
                priceLineVisible: false,
                lastValueVisible: false,
                crosshairMarkerVisible: false,
                // Leave these out of the auto scale. A distant level would squash the candles.
                autoscaleInfoProvider: () => null,
            });
            const data = (cs.data?.() ?? []) as readonly { time: number }[];
            if (data.length > 0) line.setData([{ time: data[0].time as UTCTimestamp, value: level.price }, { time: data[data.length - 1].time as UTCTimestamp, value: level.price }]);
            return line;
        });
    }, [verdict, symbol, status]);

    const toScreen = useCallback((p: DrawPoint): ScreenXY | null =>
        dataToScreen({ chart: chartRef.current, series: candlesRef.current, rows: chartRowsRef.current, interval }, p), [interval]);

    const toData = useCallback((x: number, y: number): DrawPoint | null =>
        screenToData({ chart: chartRef.current, series: candlesRef.current, rows: chartRowsRef.current, interval }, x, y), [interval]);

    /** Pull a point onto the nearest candle price, if the magnet is on. */
    const magnetPoint = useCallback((pt: ScreenXY, ctrlPressed = false): MagnetSnapResult => {
        const effective = resolveEffectiveMagnetMode(magnetModeRef.current, ctrlPressed);
        return snapToCandle(
            { chart: chartRef.current, series: candlesRef.current, rows: chartRowsRef.current, interval },
            pt, resolveMagnetThresholdPx(effective),
        );
    }, [interval]);

    // Paint everything that is not a saved drawing.
    const repaint = useCallback((): void => {
        const canvas = overlayRef.current;
        const host = hostRef.current;
        if (!canvas || !host) return;
        const dpr = window.devicePixelRatio || 1;
        const w = host.clientWidth;
        const h = host.clientHeight;
        if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
            canvas.width = w * dpr;
            canvas.height = h * dpr;
        }
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        // Keep off the price axis and the 28 px time axis.
        const plotW = Math.max(0, w - axisWRef.current);
        const plotH = Math.max(0, h - 28);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, plotW, plotH);
        ctx.clip();

        const plot: PlotView = {
            ctx, plotW, plotH, chart: chartRef.current, series: candlesRef.current, rows: chartRowsRef.current, toScreen,
        };
        if (bandRef.current) paintBand(plot, bandRef.current);
        if (visibleRef.current.avwap && avwapAnchorRef.current !== null) paintVwapAnchor(plot, avwapAnchorRef.current);
        if (visibleRef.current.volumeProfile) paintVisibleRangeProfile(plot);
        if (visibleRef.current.volumeProfileSession) paintSessionProfile(plot);
        paintSessionLevels(plot, sessionLevelsRef.current);
        if (swingsRef.current) paintSwings(plot, swingsRef.current);
        paintHoveredCandles(plot, hoverAnimsRef.current);

        // Do not call `syncPrimitive` here. This runs on every hover frame, and that redraws the whole chart.

        paintRangeTags(plot);

        // Saved drawings are painted by `ChartDrawingsPrimitive`. Painting them here too would double them in
        // screenshots.
        if (!drawingsHiddenRef.current && draft && draft.points.length > 0 && tool !== 'measure') {
            paintDraft(plot, tool, draft.points, color, lineWidth);
        }

        if (measureDragRef.current) paintMeasureBox(ctx, measureDragRef.current);

        if (magnetSnapRef.current?.snapped) paintMagnetReticle(ctx, magnetSnapRef.current);
        ctx.restore();
    }, [toScreen, draft, tool, color, lineWidth, syncPrimitive]);
    repaintRef.current = repaint;

    useEffect(() => {
        repaintRef.current();
        const chart = chartRef.current;
        if (!chart) return;
        const handler = (): void => { scheduleRepaint(); syncLastTag(); };
        const ts = chart.timeScale();
        const sub = ts.subscribeVisibleLogicalRangeChange?.bind(ts);
        const unsub = ts.unsubscribeVisibleLogicalRangeChange?.bind(ts);
        if (sub) sub(handler);
        const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(handler) : null;
        if (ro && hostRef.current) ro.observe(hostRef.current);
        return () => {
            if (unsub) { try { unsub(handler); } catch { /* chart removed */ } }
            ro?.disconnect();
            if (repaintFrameRef.current !== null) {
                window.cancelAnimationFrame(repaintFrameRef.current);
                repaintFrameRef.current = null;
            }
        };
    }, [drawings, modelDrawings, paperDrawings, status, interval, syncLastTag, scheduleRepaint]);

    useEffect(() => {
        repaint();
    }, [repaint]);

    // Selecting and dragging drawings with the plain cursor.
    useEffect(() => installCursorArbitration({
        hostRef,
        chartRef,
        candlesRef,
        chartRowsRef,
        axisWRef,
        toolRef,
        intervalRef,
        drawingsRef,
        modelDrawingsRef,
        paperDrawingsRef,
        paperAccountRef,
        selectedDrawingIdRef,
        hoveredDrawingIdRef,
        measureDragRef,
        magnetSnapRef,
        drawingsHiddenRef,
        visibilityScopeRef,
        avwapAnchorRef,
        refreshIndicatorsRef,
        planModeRef,
        harnessSizingRef,
        setSelectedDrawingId,
        setMeasureReadout,
        setInspector,
        setPaperDragPreview,
        setAvwapAnchor,
        syncPrimitive,
        toScreen,
        toData,
        magnetPoint,
        commitDrawingChange,
        scheduleRepaint,
        showChartNotice,
        indicatorSettings,
        symbol,
        sessionId,
    }), [toScreen, toData, magnetPoint, syncPrimitive, commitDrawingChange, scheduleRepaint, indicatorSettings.visible.avwap, sessionId, symbol, showChartNotice]);

    // ── Placing a drawing ──
    const localPoint = (ev: React.PointerEvent): { x: number; y: number } => {
        const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
        return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    };

    const resolveToolPoint = (ev: React.PointerEvent): ScreenXY => {
        const raw = localPoint(ev);
        const snap = magnetPoint(raw, ev.ctrlKey);
        magnetSnapRef.current = snap.snapped ? snap : null;
        return snap.snapped ? { x: snap.x, y: snap.y } : raw;
    };

    const onPointerDown = (ev: React.PointerEvent): void => {
        if (tool === 'cursor') return;
        ev.preventDefault();
        const pt = resolveToolPoint(ev);
        if (tool === 'measure') {
            measureDragRef.current = { start: pt, end: pt, metrics: null };
            setMeasureReadout(null);
            setDraft({ points: [pt] });
            (ev.currentTarget as HTMLElement).setPointerCapture?.(ev.pointerId);
            scheduleRepaint();
            return;
        }
        if (tool === 'erase') {
            const host = hostRef.current;
            const plotW = Math.max(0, (host?.clientWidth ?? 600) - axisWRef.current);
            const plotH = Math.max(0, (host?.clientHeight ?? 400) - 28);
            const erasable = drawingsHiddenRef.current
                ? []
                : filterInteractiveDrawings({
                    userDrawings: drawingsRef.current,
                    modelDrawings: modelDrawingsRef.current,
                    visibilityScope: visibilityScopeRef.current,
                    activeTf: intervalRef.current,
                });
            const hit = hitTestDrawings(
                pt.x,
                pt.y,
                erasable,
                null,
                toScreen,
                plotW,
                plotH,
            );
            // A stray click must not delete a locked drawing.
            if (hit && hit.drawing.locked !== true) deleteDrawingById(hit.drawing.id);
            return;
        }
        if (tool === 'hline' || tool === 'hray' || tool === 'vline') {
            const dp = toData(pt.x, pt.y);
            if (dp) {
                const shortId = allocateDrawingShortId(symbol, [...drawingsRef.current, ...modelDrawingsRef.current]);
                const created = newUserDrawing({ kind: tool, points: [dp], shortId, color });
                commitDrawingChange([...drawingsRef.current, created]);
                setSelectedDrawingId(created.id);
                if (!stayInDrawingModeRef.current) setTool('cursor');
            }
            magnetSnapRef.current = null;
            return;
        }
        if (tool === 'text') {
            const dp = toData(pt.x, pt.y);
            if (dp) {
                const shortId = allocateDrawingShortId(symbol, [...drawingsRef.current, ...modelDrawingsRef.current]);
                const created = newUserDrawing({ kind: 'text', points: [dp], shortId, color, label: 'Note' });
                commitDrawingChange([...drawingsRef.current, created]);
                setTextEdit({ id: created.id, x: pt.x, y: pt.y });
                if (!stayInDrawingModeRef.current) setTool('cursor');
            }
            magnetSnapRef.current = null;
            return;
        }
        if (CLICK_CLICK_KINDS.has(tool as DrawKind)) {
            if (draft && draft.points.length >= 1) {
                // The second click. Use where it was pressed, not the last preview point.
                const pts = [draft.points[0], pt];
                setDraft(null);
                magnetSnapRef.current = null;
                draftStartRef.current = null;
                commitPlacement(tool as DrawKind, pts);
                return;
            }
            draftStartRef.current = { x: pt.x, y: pt.y };
            setDraft({ points: [pt] });
            (ev.currentTarget as HTMLElement).setPointerCapture?.(ev.pointerId);
            return;
        }
        // The brush is always a drag.
        draftStartRef.current = { x: pt.x, y: pt.y };
        setDraft({ points: [pt] });
        (ev.currentTarget as HTMLElement).setPointerCapture?.(ev.pointerId);
    };

    const onPointerMove = (ev: React.PointerEvent): void => {
        if (tool === 'cursor' || tool === 'erase') return;
        const pt = resolveToolPoint(ev);
        if (tool === 'measure') {
            const m = measureDragRef.current;
            if (!m) return;
            const startData = toData(m.start.x, m.start.y);
            const endData = toData(pt.x, pt.y);
            const metrics = startData && endData ? computeMeasureMetrics({
                startPrice: startData.p,
                endPrice: endData.p,
                startTimeSec: startData.t,
                endTimeSec: endData.t,
                barSeconds: intervalSeconds(interval),
            }) : null;
            measureDragRef.current = { start: m.start, end: pt, metrics };
            if (metrics) {
                const hostW = hostRef.current?.clientWidth ?? 600;
                setMeasureReadout({
                    x: Math.min(Math.max(8, pt.x + 12), Math.max(8, hostW - 240)),
                    y: Math.max(8, pt.y - 34),
                    metrics,
                });
            }
            scheduleRepaint();
            return;
        }
        if (!draft) {
            if (magnetMode !== 'off' || ev.ctrlKey) scheduleRepaint();
            return;
        }
        if (tool === 'brush') {
            const last = draft.points[draft.points.length - 1];
            if (Math.hypot(pt.x - last.x, pt.y - last.y) < 3) return;
            setDraft({ points: [...draft.points, pt] });
        } else {
            const a = draft.points[0];
            setDraft({ points: [a, pt] });
        }
    };

    /** Finish a placement, by drag or by second click. */
    const commitPlacement = (kind: DrawKind, pts: { x: number; y: number }[]): void => {
        if (isPositionBoxKind(kind)) {
            const entry = toData(pts[0].x, pts[0].y);
            if (!entry) return;
            const dragged = pts.length >= 2 && Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) > 8;
            const finalPts = positionBoxPoints({
                kind, entry, dragTo: dragged ? toData(pts[1].x, pts[1].y) : null,
                atr: computeAtr14(chartRowsRef.current.slice(-200)), barSeconds: intervalSeconds(interval),
            });
            const shortId = allocateDrawingShortId(symbol, [...drawingsRef.current, ...modelDrawingsRef.current]);
            const created = newUserDrawing({
                kind,
                points: finalPts,
                shortId,
                color: kind === 'long_position' ? '#10b981' : '#f43f5e',
            });
            commitDrawingChange([...drawingsRef.current, created]);
            setSelectedDrawingId(created.id);
            setTool('cursor');
            return;
        }

        if (pts.length < 2) return;
        const dataPts = pts.map(p => toData(p.x, p.y)).filter((p): p is DrawPoint => p !== null);
        // Place the parallel line 1.5 ATR away, ready to be dragged.
        if (kind === 'channel' && dataPts.length === 2) {
            const atr = computeAtr14(chartRowsRef.current.slice(-200));
            const offset = atr && atr > 0 ? atr * 1.5 : Math.max(Math.abs(dataPts[0].p) * 0.01, 1e-6);
            dataPts.push({ t: dataPts[0].t, p: dataPts[0].p + offset });
        }
        const finalPts = pointsForKind(kind, dataPts);
        if (!finalPts || finalPts.length < 2) return;
        const shortId = allocateDrawingShortId(symbol, [...drawingsRef.current, ...modelDrawingsRef.current]);
        const created = newUserDrawing({ kind, points: finalPts, shortId, color });
        commitDrawingChange([...drawingsRef.current, created]);
        setSelectedDrawingId(created.id);
        if (!stayInDrawingModeRef.current) setTool('cursor');
    };

    const onPointerUp = (ev: React.PointerEvent): void => {
        if (tool === 'measure') {
            (ev.currentTarget as HTMLElement).releasePointerCapture?.(ev.pointerId);
            setDraft(null);
            measureDragRef.current = null;
            setMeasureReadout(null);
            scheduleRepaint();
            if (!stayInDrawingModeRef.current) setTool('cursor');
            return;
        }
        if (!draft) return;
        const kind = tool as DrawKind;
        const pts = draft.points;
        const start = draftStartRef.current;
        (ev.currentTarget as HTMLElement).releasePointerCapture?.(ev.pointerId);

        // A click, not a drag: wait for the second one.
        const last = pts[pts.length - 1];
        const isClick = !start
            || (pts.length === 1 && Math.hypot(last.x - start.x, last.y - start.y) < CLICK_COMMIT_THRESHOLD_PX);
        if (isClick && CLICK_CLICK_KINDS.has(kind)) {
            return;
        }
        setDraft(null);
        magnetSnapRef.current = null;
        draftStartRef.current = null;
        commitPlacement(kind, pts);
    };

    const renameTextDrawing = (id: string, label: string): void => {
        publishDrawings(drawingsRef.current.map(d => (d.id === id ? bumpDrawingVersion({ ...d, label: label.slice(0, 80) }) : d)));
    };
    const finishTextEdit = (cancel = false): void => {
        if (!textEdit) return;
        if (cancel) deleteDrawingById(textEdit.id);
        setTextEdit(null);
    };

    const applyInspectorUpdate = (updated: ChartDrawing): void => {
        patchDrawing(updated.id, () => updated);
        setInspector(null);
    };

    // What the parent can ask for: the picture, the data, and clearing drawings.
    useEffect(() => {
        if (!chartHandle) return;
        chartHandle.current = {
            capturePng: (): string | null => {
                const chart = chartRef.current;
                const host = hostRef.current;
                if (!chart || !host) return null;
                return captureChart({
                    chart, host, overlay: overlayRef.current, axisWidth: axisWRef.current, symbol, toScreen,
                    userDrawings: drawingsRef.current, modelDrawings: modelDrawingsRef.current,
                    drawingsHidden: drawingsHiddenRef.current,
                });
            },
            getSnapshot: (): ChartSnapshot | null => {
                const series = candlesRef.current;
                if (!series) return null;
                return readChartSnapshot({
                    chart: chartRef.current, series, host: hostRef.current, rows: chartRowsRef.current,
                    symbol, interval, priceScaleMode: priceScaleModeRef.current,
                    studies: legendRef.current?.series ?? {},
                    userDrawings: drawingsRef.current, modelDrawings: modelDrawingsRef.current,
                    markPrice: markPrice ?? lastPrice ?? null,
                    levels: [
                        ...levels,
                        ...(chatLevels && chatLevels.symbol === symbol ? chatLevels.lines.filter(l => l.state !== 'hidden') : []),
                    ],
                });
            },
            clearUserDrawings: (): void => commitDrawingChange([]),
        };
        return () => { chartHandle.current = null; };
    }, [chartHandle, symbol, interval, lastPrice, markPrice, levels, chatLevels, commitDrawingChange, toScreen]);

    const handleToggleDrawingVisibility = useCallback((id: string): void => {
        patchDrawing(id, d => ({ ...d, hidden: !d.hidden }));
    }, [patchDrawing]);

    const handleToggleDrawingLock = useCallback((id: string): void => {
        patchDrawing(id, d => ({ ...d, locked: !d.locked }));
    }, [patchDrawing]);

    const handleSnapshotToChat = useCallback((): void => {
        const png = chartHandle?.current?.capturePng?.();
        if (!png) return;
        window.dispatchEvent(new CustomEvent('august:composer-attach-png', {
            detail: { dataUrl: png, name: `${symbol}-${interval}.png` },
        }));
    }, [chartHandle, symbol, interval]);

    const toolActive = tool !== 'cursor';

    return (
        <div
            ref={rootRef}
            className="group/chart relative flex h-full min-h-0 flex-col bg-surface-page"
            data-testid="trading-chart"
            data-symbol={symbol}
            data-hovered-candle=""
            data-spotlight-drawing={spotlightShortId ?? ''}
        >
            {/* The legend and the toolbar share one wrapping row, so the toolbar drops below when there is no room.
                            It sits outside the plot, which would clip its menus. */}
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
                    visible: indicatorSettings.visible, avwapAnchor,
                    sessionLevels: sessionLevelsRef.current, swings: swingsRef.current,
                })}
                volumeFor={volumeFor}
            />
            <ChartToolPill
                axisW={axisW}
                indicatorsOn={indicatorsOn}
                visibleStudies={indicatorSettings.visible}
                onToggleStudy={toggleIndicator}
                candleStyle={candleStyle}
                onCandleStyleChange={setCandleStyle}
                canUndo={historyMeta.canUndo}
                canRedo={historyMeta.canRedo}
                onUndo={handleUndoDrawing}
                onRedo={handleRedoDrawing}
                onSnapshot={handleSnapshotToChat}
                chartFocus={chartFocus}
                onToggleChartFocus={onToggleChartFocus}
                status={status}
                userDrawings={drawings}
                modelDrawings={modelDrawings ?? []}
                selectedId={selectedDrawingId}
                onSelectDrawing={setSelectedDrawingId}
                onToggleVisibility={handleToggleDrawingVisibility}
                onToggleLock={handleToggleDrawingLock}
                onRenameDrawing={renameTextDrawing}
                onDeleteDrawing={deleteDrawingById}
                showGrid={showGrid}
                onToggleGrid={() => setShowGrid(v => !v)}
                railCollapsed={railCollapsed}
                onToggleRail={() => setRailCollapsed(v => !v)}
                onResetView={handleResetView}
            />
            {/* On its own line, below both. */}
            {ohlcvRow && overPlot && (
                <DayStatsRow row={ohlcvRow} />
            )}
            </div>

            <ChartFrame
                variant="plain"
                state={status === 'loading' ? 'loading' : status === 'unavailable' ? 'error' : 'ready'}
                message="Candles unavailable — Binance fetch failed; retrying in 4s."
                onRetry={() => retryLoadRef.current?.()}
                bodyClassName="flex min-h-0 flex-1 overflow-hidden bg-surface-page"
                testId="trading-chart-plot"
            >
                {/* Outside the canvas wrapper, so the two never overlap. */}
                <ChartToolRail
                    tool={tool}
                    onSelectTool={t => { setTool(t); setDraft(null); setTextEdit(null); setInspector(null); }}
                    favorites={favoriteTools}
                    onToggleFavorite={handleToggleFavorite}
                    magnetMode={magnetMode}
                    onMagnetModeChange={setMagnetMode}
                    stayInDrawingMode={stayInDrawingMode}
                    onToggleStayInDrawingMode={() => setStayInDrawingMode(v => !v)}
                    allLocked={allLocked}
                    onToggleLockAll={handleToggleLockAll}
                    visibilityScope={visibilityScope}
                    onVisibilityScopeChange={setVisibilityScope}
                    userDrawingCount={drawings.length}
                    agentDrawingCount={countAgentDrawings({ userDrawings: drawings, modelDrawings: modelDrawings ?? [] })}
                    onClearAgentDrawings={handleClearAgentDrawings}
                    onClearUserDrawings={handleClearUserDrawings}
                    onClearAllDrawings={handleClearAllDrawings}
                    collapsed={railCollapsed}
                    onToggleCollapsed={() => setRailCollapsed(v => !v)}
                />
                <div
                    ref={canvasWrapperRef}
                    className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
                    data-testid="chart-canvas-wrapper"
                    onContextMenu={(ev) => {
                        const wrapper = canvasWrapperRef.current;
                        const cs = candlesRef.current;
                        if (!wrapper || !cs || typeof cs.coordinateToPrice !== 'function') return;
                        const rect = wrapper.getBoundingClientRect();
                        const localX = ev.clientX - rect.left;
                        const localY = ev.clientY - rect.top;
                        const plotW = Math.max(0, rect.width - axisWRef.current);
                        const plotH = Math.max(0, rect.height - 28);
                        if (localX > plotW || localY > plotH) return;
                        const pRaw = cs.coordinateToPrice(localY as never);
                        const price = pRaw === null || pRaw === undefined ? NaN : Number(pRaw);
                        if (!Number.isFinite(price) || price <= 0) return;
                        ev.preventDefault();
                        setContextMenu({ price, x: localX, y: localY });
                    }}
                >
                <ChartFavoritesBar
                    favorites={favoriteTools}
                    activeTool={tool}
                    onSelectTool={t => { setTool(t); setDraft(null); setTextEdit(null); setInspector(null); }}
                    containerRef={canvasWrapperRef}
                />
                {chartNotice && (
                    <div
                        data-testid="chart-action-notice"
                        role="status"
                        className="pointer-events-none absolute bottom-9 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded-control border border-hairline bg-surface-page/95 px-2.5 py-1 font-figure text-ui-dense text-zinc-200 shadow-elevated"
                    >
                        {chartNotice}
                    </div>
                )}
                {measureReadout && (
                    <div
                        data-testid="chart-measure-readout"
                        style={{ transform: `translate3d(${measureReadout.x}px, ${measureReadout.y}px, 0)` }}
                        className="pointer-events-none absolute left-0 top-0 z-20 whitespace-nowrap rounded-control border border-hairline bg-surface-page/95 px-2 py-1 font-figure text-ui-dense tabular-nums text-zinc-200 shadow-elevated will-change-transform"
                    >
                        {measureReadout.metrics.formattedSummary}
                    </div>
                )}
                {paperDragPreview && (
                    <div
                        data-testid="paper-handle-preview-pill"
                        style={{ transform: `translate3d(${paperDragPreview.x}px, ${paperDragPreview.y}px, 0)` }}
                        className={`pointer-events-none absolute left-0 top-0 z-30 whitespace-nowrap rounded-control border border-hairline bg-surface-page/95 px-2 py-1 font-figure text-ui-dense tabular-nums shadow-elevated will-change-transform ${
                            !paperDragPreview.preview.valid
                                ? toneClass('negative')
                                : paperDragPreview.preview.pnlUsd >= 0
                                    ? toneClass('positive')
                                    : toneClass('negative')
                        }`}
                    >
                        {paperDragPreview.preview.pillText}
                    </div>
                )}
                {lastTag && <LastPriceTag tag={lastTag} axisW={axisW} interval={interval} />}
                <HoverCrossTag store={hoverReadout} axisW={axisW} />
                <PriceAxisPlusButton
                    store={hoverReadout}
                    axisW={axisW}
                    onOpenMenu={(price, y) => {
                        const w = canvasWrapperRef.current?.clientWidth ?? 640;
                        setContextMenu({ price, x: Math.max(12, w - axisW - 256), y: Math.max(12, y - 16) });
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
                    markPrice={markPrice ?? lastPrice ?? null}
                    planMode={planMode}
                    paperEnabled={paperEnabled}
                    onClose={() => setContextMenu(null)}
                    onDrawHline={handleDrawHlineAtPrice}
                    onArmWatch={price => handleArmWatchAtPrice(price, 'Chart price')}
                    onStagePaperLimit={(price, side) => { void handleStagePaperLimitAtPrice(price, side); }}
                    onAskAugust={price => handleAskAugust(`${symbol.replace(/USDT$/i, '')} @ $${fmtPriceForChart(price)}`)}
                />
                {levels.length > 0 && (
                    /* Above the volume bars, which fill the bottom 18%. */
                    <span className="pointer-events-none absolute bottom-[19%] right-20 z-10 rounded-full border border-hairline bg-surface-panel/90 px-2 py-0.5 text-ui-2xs text-zinc-400" title="Current verdict levels drawn on the chart" data-testid="verdict-overlay-chip">
                        Verdict overlay · {levels.map(l => l.label).join(' ')}
                    </span>
                )}
                {hiddenLowerTfCount > 0 && (
                    <button
                        type="button"
                        data-testid="lower-tf-hidden-pill"
                        onClick={() => setShowLowerTfDrawings(v => !v)}
                        title={showLowerTfDrawings
                            ? 'Hide the lower-timeframe drawings again'
                            : 'Temporarily show the drawings anchored on lower timeframes'}
                        className="absolute bottom-2 left-3 z-10 rounded-full border border-hairline bg-surface-panel/80 px-2 py-0.5 font-figure text-ui-2xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                    >
                        {hiddenLowerTfCount} lower-TF hidden{showLowerTfDrawings ? ' · showing' : ''}
                    </button>
                )}
                {railCollapsed && (
                    <button
                        type="button"
                        data-testid="rail-expand-toggle"
                        onClick={() => setRailCollapsed(false)}
                        title="Expand drawing rail (Ctrl+Alt+D)"
                        aria-label="Expand drawing rail"
                        className="absolute bottom-2 left-1.5 z-20 flex h-6 w-6 items-center justify-center rounded-control border border-hairline bg-surface-page text-zinc-400 transition-colors hover:bg-surface-panel hover:text-zinc-100"
                    >
                        <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                )}
                <div ref={hostRef} className="absolute inset-0" />
                <canvas
                    ref={overlayRef}
                    data-testid="draw-overlay"
                    className={`absolute inset-0 z-10 h-full w-full ${toolActive ? (tool === 'erase' ? 'cursor-pointer' : 'cursor-crosshair') : 'pointer-events-none'}`}
                    style={{ touchAction: 'none' }}
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerUp}
                />
                {draft && toolActive && (
                    <DraftReadout
                        points={draft.points} tool={tool} interval={interval} toData={toData}
                        hostWidth={hostRef.current?.clientWidth ?? 600}
                    />
                )}
                {selectedDrawingId && !draft && !textEdit && (() => {
                    const sel = filterInteractiveDrawings({
                        userDrawings: drawings,
                        modelDrawings: modelDrawings ?? [],
                        visibilityScope,
                        activeTf: interval,
                    }).find(d => d.id === selectedDrawingId);
                    if (!sel || !sel.points[0]) return null;
                    const anchor = toScreen(sel.points[0]);
                    if (!anchor) return null;
                    return (
                        <DrawingSelectionToolbar
                            drawing={sel}
                            anchor={anchor}
                            hostWidth={hostRef.current?.clientWidth ?? 600}
                            symbol={symbol}
                            interval={interval}
                            sizing={harnessSizing}
                            planMode={planMode}
                            paperEnabled={paperEnabled}
                            inspectorOpen={inspector?.drawingId === sel.id}
                            onPatch={fields => patchDrawing(sel.id, d => ({ ...d, ...fields }))}
                            onArmWatch={handleArmWatchAtPrice}
                            onAskAugust={handleAskAugust}
                            onStagePaper={box => { void handleStagePaperFromPositionBox(box); }}
                            onToggleInspector={() => setInspector(inspector?.drawingId === sel.id ? null : { drawingId: sel.id, x: anchor.x, y: anchor.y })}
                            onDelete={deleteDrawingById}
                        />
                    );
                })()}
                {inspector && (() => {
                    const targetDrawing = [...drawings, ...(modelDrawings ?? [])].find(d => d.id === inspector.drawingId);
                    if (!targetDrawing) return null;
                    return (
                        <DrawingInspectorPopover
                            key={`${targetDrawing.id}:${targetDrawing.version ?? 1}`}
                            drawing={targetDrawing}
                            anchorX={inspector.x}
                            anchorY={inspector.y}
                            containerWidth={hostRef.current?.clientWidth ?? 640}
                            containerHeight={hostRef.current?.clientHeight ?? 420}
                            onApply={applyInspectorUpdate}
                            onDelete={deleteDrawingById}
                            onClose={() => setInspector(null)}
                        />
                    );
                })()}
                {textEdit && (
                    <input
                        autoFocus
                        data-testid="text-note-editor"
                        defaultValue={drawingsRef.current.find(d => d.id === textEdit.id)?.label ?? ''}
                        onChange={ev => renameTextDrawing(textEdit.id, ev.target.value)}
                        onKeyDown={ev => {
                            if (ev.key === 'Enter') finishTextEdit(false);
                            if (ev.key === 'Escape') finishTextEdit(true);
                        }}
                        onBlur={() => finishTextEdit(false)}
                        placeholder="Type a note…"
                        className="absolute z-20 w-40 rounded-control border border-line bg-surface-panel px-1.5 py-0.5 text-ui-dense text-zinc-100 focus:outline-none"
                        style={{
                            left: Math.min(textEdit.x + 6, Math.max(8, (hostRef.current?.clientWidth ?? 400) - 170)),
                            top: Math.max(4, textEdit.y - 24),
                        }}
                    />
                )}
                </div>
            </ChartFrame>
        </div>
    );
};

export default React.memo(TradingChart);
