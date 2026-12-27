/**
 * TradingChart — a LOCAL canvas candlestick chart (lightweight-charts,
 * TradingView's MIT library) fed by the app's own Binance kline fetchers.
 * Deliberately NOT the embed widget: an iframe from s.tradingview.com is
 * blocked inside embedded webviews (and any strict CSP), which made the trade
 * surface look dead. Canvas + same-origin data works everywhere, refreshes on
 * a timer, and lets August draw its OWN verdict levels (Entry/SL/TP) on top
 * of the candles — the chart becomes part of the harness, not a guest.
 *
 * Three surfaces live here:
 *  · The candles: websocket-driven last-bar patching plus a freshness
 *    watchdog — while the feed claims 'live' but no kline arrives within a
 *    few bars' worth of quiet, history is re-synced so a stalled socket can
 *    never freeze the chart silently.
 *  · User drawings (TradingView-style): trendline / horizontal / ray /
 *    rectangle / freehand, drawn on a transparent overlay canvas anchored in
 *    DATA space (bar-time + price), so shapes survive zoom, pan, interval
 *    reloads and restarts (persisted per symbol via chartDrawings). An
 *    eraser, undo and clear complete the toolbar.
 *  · An imperative handle (chartHandle) the parent passes down: capturePng()
 *    composites the chart + the drawing overlay into one PNG (the Chart AI
 *    screenshot button), getSnapshot() returns everything currently on
 *    screen in plain data.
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
import {
    BellIcon,
    Camera,
    ChevronRight,
    Layers,
    Lock,
    Maximize2,
    MessageSquare,
    Minimize2,
    Redo2,
    RotateCcw,
    Settings,
    Target,
    Trash2,
    Undo2,
    Unlock,
} from '../shared/Icons';
import type { LevelRow } from '../../services/market/levelsCore';
import type { StructureRead } from '../../services/market/swingStructureCore';
import { phtAxisTick } from '../../utils/timezone';
import { toCandles, toVolumes, verdictLevels, VOLUME_UP, VOLUME_DOWN, type ChartLevel } from '../../services/trade/chartData';
import {
    loadSessionDrawingsWithLegacy, createDrawingId, pointsForKind,
    drawWidthOf, nextDrawWidth, DRAW_WIDTH_DEFAULT,
    CLICK_CLICK_KINDS, CLICK_COMMIT_THRESHOLD_PX,
    type ChartDrawing, type DrawKind, type DrawPoint, type DrawTool, DRAW_COLORS,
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
import { isPositionBoxKind, seedPositionBoxPoints } from '../../services/trade/positionBoxMath';
import {
    buildPositionBoxAuditPrompt,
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
import { fmtUsd as fmtUsdForChart } from '../../utils/formatters';
import { chartPaperLimit, placeChartPaperLimit } from './chartPaperLimit';
import { axisPriceFormat, fmtChartPrice as fmtPriceForChart } from '../../utils/axisPriceFormat';
import { toneClass, TONE } from '../../utils/runStatus';
import { TradeAnalysis } from '../../types';
import { ChartToolRail, CHART_RAIL_WIDTH } from './ChartToolRail';
import { ChartFavoritesBar } from './ChartFavoritesBar';
import { ChartContextMenu } from './ChartContextMenu';
import ChartFrame from '../shared/ChartFrame';
import { ChartObjectTreePopover } from './ChartObjectTreePopover';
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
import {
    hitTestDrawings,
    projectTimestampToX,
    screenXToTimestamp,
    snapToOhlcMagnet,
    type MagnetSnapResult,
    type ScreenXY,
} from './drawingHitTest';
import { installCursorArbitration } from './chartCursorArbitration';
import { drawShape } from './chartShapePainter';
import { CANDLE_DOWN, CANDLE_UP } from './chart/candleColors';
import { captureChart, readChartSnapshot } from './chart/chartSnapshot';
import type { CandleDisplayStyle, ChartHandle, ChartRow, ChartScaleMode, ChartSnapshot } from './chart/chartTypes';
import {
    paintBand, paintHoveredCandles, paintMagnetReticle, paintMeasureBox, paintRangeTags, paintSessionLevels,
    paintSessionProfile, paintSwings, paintVisibleRangeProfile, paintVwapAnchor, type BandPoints, type PlotView,
} from './chart/plotPainters';
import {
    addMainStudies, addSubPaneStudies, readSessionLevels, readSwings, studyPoints, type BandCalc, type StudyDef,
} from './chart/studies';
import { studyLegendRows } from './chart/StudyLegend';
import { openOnRecentBars, takesLiveBar } from './chartRecentView';
import { useCandleHoverFocus } from './useCandleHoverFocus';
import { useLastPriceTag } from './useLastPriceTag';
import ChartBarCountdown from './ChartBarCountdown';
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
    CHART_INDICATOR_LABELS,
    readChartIndicatorSettings,
    subscribeChartIndicatorSettings,
    writeChartIndicatorSettings,
    type ChartIndicatorId,
    type ChartIndicatorSettings,
} from '../../services/trade/chartIndicatorSettings';
import { CHART_INDICATOR_REGISTRY, offerableIndicatorIds } from '../../services/trade/chartIndicatorRegistry';
import { rovingKeyDown, focusFirstMenuItem } from '../shared/rovingKeys';

const REFRESH_MS = 15_000;
/** While the feed claims live but no kline tick lands within this window,
 *  re-sync history — a silently stalled socket must never freeze the chart. */
const LIVE_STALL_MS = 12_000;
/** Bars the chart loads (and fitContent shows on first paint) — the user
 *  asked for at least 500 candles of visible history; 1000 is the Binance
 *  klines maximum, so the deepest chart stays one round-trip. */
const HISTORY_BARS = 1000;

interface TradingChartProps {
    symbol: string;
    interval: ChartInterval;
    onIntervalChange: (interval: ChartInterval) => void;
    /** The drawing scope, REQUIRED. Every chart draws into a session-shaped
     *  bucket (`trade_session_drawings_v1_<user>_<scope>`), so two charts of
     *  one instrument can never silently keep two stores — the bug class
     *  where a shape drawn in the dock went nowhere visible. A chart with no
     *  conversation passes a STABLE scope id ('analyze', 'market', 'dock');
     *  only a real conversation id gives that conversation its own canvas. */
    sessionId: string;
    /** The current verdict (optional): its Entry/SL/TP lines are drawn on the
     *  candles when it belongs to this symbol. */
    verdict?: TradeAnalysis | null;
    /** Optional moving average overlay (SMA20) — cheap context, one line. */
    showSma?: boolean;
    /** Websocket kline stream is up: the initial history load still happens,
     *  but the 15s refresh stops — liveKline drives the last bar instead. */
    live?: boolean;
    liveKline?: LiveKline | null;
    /** Live trade/mark price from the ticker stream — drawn as a dedicated
     *  dashed price line ("mark") that ticks every second, faster than the
     *  built-in last-close line can move while a bar is still open. */
    lastPrice?: number | null;
    /** Futures mark price (markPrice@1s). The dashed line is LABELED 'mark',
     *  so it should BE the mark price: on a quiet perp the last-trade ticker
     *  sits unchanged for minutes while mark keeps streaming, and the line
     *  reads as frozen/not-realtime. Falls back to lastPrice when absent. */
    markPrice?: number | null;
    /** Imperative handle filled in on mount (screenshot + snapshot). */
    chartHandle?: React.MutableRefObject<ChartHandle | null>;
    /** Notifies the parent (→ Chart AI context/desk tools) of drawing edits. */
    onDrawingsChange?: (drawings: ChartDrawing[]) => void;
    /** Shapes the MODEL drew via desk tools (draw_on_chart /
     *  mark_trade_levels) — rendered over the candles like the user's own;
     *  persisted per session+coin by the parent (TradeView), NOT the user's
     *  drawing file, so the two stores never clobber each other. */
    modelDrawings?: ChartDrawing[];
    /** Erasing a MODEL-drawn shape routes removal to the parent's model store
     *  (the eraser deletes whichever kind it lands on). */
    onRemoveModelShape?: (id: string) => void;
    /** Replaces the parent's model-drawn shapes list (used by Clear AI Drawings,
     *  dragging/editing AI shapes, and undo/redo restoration). */
    onReplaceModelDrawings?: (next: ChartDrawing[]) => void;
    /** Key levels the Chart AI dock is currently SHOWING on the chart (from a
     *  message's levels card + its chart toggle). A transient render layer,
     *  NOT a persisted drawing: the dock owns the show/pin/hover state and
     *  pushes the resolved line set here; the chart just paints it (dashed
     *  line + right-gutter tag, dim by default, full when pinned/hovered).
     *  Stamped with the symbol it was drawn for, so a BTC card never paints
     *  on an ETH chart. */
    chatLevels?: MessageLevelLines | null;
    /** Chart-head OHLC/V/OI row data — the fields the removed metrics band
     *  carried (24h high/low/volume/OI/oracle), rendered as the readout row. */
    ohlcvRow?: {
        high24h?: number | null;
        low24h?: number | null;
        volume24h?: number | null;
        oiValue?: number | null;
        oracle?: number | null;
        changePct?: number | null;
    } | null;
    /** Full-Chart Focus mode (`Ctrl+\`) controlled by parent Desk view. */
    chartFocus?: boolean;
    onToggleChartFocus?: () => void;
    /** Price scale mode (`normal` | `logarithmic` | `percentage`) synced with bottom footer. */
    scaleMode?: ChartScaleMode;
    onScaleModeChange?: (mode: ChartScaleMode) => void;
    /** Auto-scale toggle synced with bottom footer. */
    autoScale?: boolean;
    onAutoScaleChange?: (auto: boolean) => void;
    /** Imperative reset-view callback ref for bottom footer Reset button. */
    onResetViewRef?: React.MutableRefObject<(() => void) | null>;
    /** The header's Plan / Guide toggles: shaded plan bands and plain-English
     *  plan-line names, painted by the drawings primitive (no React layer). */
    planOverlay?: PlanOverlayOptions;
    /** Whose paper trades to draw; a profile switch re-reads them. */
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
    // The 24h fields are a CROSSHAIR readout (v3): they appear while the
    // pointer is over the plot and leave with it, so the resting chart is the
    // tape and nothing else.
    /** Mirror of `overPlot`, so the per-tick refresh (which runs outside any
     *  hover handler) can tell whether the legend belongs to the crosshair or
     *  to the last bar. Written SYNCHRONOUSLY by the crosshair handler, so a
     *  tick that lands between the pointer event and the next render cannot
     *  steal a legend the pointer is holding. */
    const overPlotRef = useRef(false);
    const [overPlot, setOverPlot] = useState(false);
    overPlotRef.current = overPlot;
    /** The two hot readouts live in their own store + leaves
     *  (`ChartHoverReadouts`): the crosshair fires on every pointer pixel, and
     *  routing those numbers through this component's state re-rendered the
     *  entire chart — every study row, tag, rail and toolbar — per crossing.
     *  The leaves subscribe to one slice each, so a sweep renders two small
     *  components and never this one. */
    const hoverReadout = useMemo<HoverReadout>(() => createHoverReadout(), []);
    useEffect(() => () => hoverReadout.dispose(), [hoverReadout]);
    /** The chart's root `<div>`: `data-hovered-candle` is a data attribute the
     *  snapshot/e2e surface reads, so it is written imperatively (one string
     *  per bar crossed) instead of carrying a legend bar through React. */
    const rootRef = useRef<HTMLDivElement | null>(null);
    const setHoveredCandleAttr = useCallback((time: number | null): void => {
        const el = rootRef.current;
        if (!el) return;
        const next = time === null ? '' : String(time);
        if (el.getAttribute('data-hovered-candle') !== next) el.setAttribute('data-hovered-candle', next);
    }, []);
    /** The study readouts sit behind the legend's expand toggle (owner 1.4.1):
     *  one compact OHLCV line at rest, the wall only when asked for. Session
     *  state — a chart preference re-chosen per session, not persisted data. */
    const [legendExpanded, setLegendExpanded] = useState(false);
    const legendTimeRef = useRef<number | null>(null);
    const liveKlineRef = useRef(liveKline);
    liveKlineRef.current = liveKline;
    const staleKlineRef = useRef<typeof liveKline>(null);
    const candlesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
    /** The measured price-axis gutter, for the canvas; the DOM tags read `axisW`. */
    const axisWRef = useRef(58);
    const { lastTag, axisW, measureAxis, syncLastTag, clearLastTag, lastTagWatcher } = useLastPriceTag(chartRef, candlesRef, axisWRef);
    const volumeRef = useRef<ISeriesApi<'Histogram'> | null>(null);
    /** The main-pane indicator overlays, so the mount cleanup can drop them. */
    const indicatorSeriesRef = useRef<ISeriesApi<'Line'>[]>([]);
    /** The Bollinger band, for the shaded fill the overlay canvas paints.
     *  `lightweight-charts` has no band series, so the fill is a polygon
     *  between the upper and lower lines drawn on the same canvas as the
     *  trader's own shapes — which keeps it clipped to the plot and makes it
     *  survive zoom and pan for free. */
    const bandRef = useRef<BandPoints | null>(null);
    /** How to recompute the band from a candle array — REFRESH re-runs it so
     *  the shaded fill tracks the live tape with the lines. */
    const bandCalcRef = useRef<BandCalc | null>(null);
    /** The candle rows WITH their weight fields (volume, taker-buy) — see the
     *  ChartRow type. The history load fills it, every live tick extends it,
     *  and the indicator BUILD/REFRESH read it instead of `series.data()`. */
    const chartRowsRef = useRef<ChartRow[]>([]);
    /** The anchored-VWAP anchor: the bar TIME the trader Alt+clicked. View
     *  state, not settings — an anchor is a question about THIS chart read,
     *  not a preference. Toggling the study off clears it. */
    const [avwapAnchor, setAvwapAnchor] = useState<number | null>(null);
    const avwapAnchorRef = useRef<number | null>(null);
    /** Every series living on a SUB-pane (RSI / MACD / TSI), so the mount
     *  cleanup can drop them and the rebuild can start from pane 1. */
    const subPaneSeriesRef = useRef<ISeriesApi<SeriesType>[]>([]);
    /** Session levels and the swing read, painted by `repaint` from the DESK's
     *  cores. Recomputed on every refresh so a tick moves them too. */
    const sessionLevelsRef = useRef<LevelRow[]>([]);
    const swingsRef = useRef<StructureRead | null>(null);
    /** One descriptor per drawn study: its chart series, how to recompute its
     *  values from a candle array (`calc`), and its legend key. The BUILD
     *  effect creates the series once; REFRESH re-runs every `calc` against
     *  the CURRENT candles and pushes the new values into the SAME series —
     *  so the studies track the live tape without the teardown/flicker of a
     *  rebuild per tick. */
    const indicatorDefsRef = useRef<StudyDef[]>([]);
    /** Re-run every study compute and push the results into the live series.
     *  `full` (a bar closed, or a settings change) rewrites whole series;
     *  otherwise only each series' LAST point moves, which is exact for every
     *  recursive study — past values cannot change from a forming bar. */
    const refreshIndicatorsRef = useRef<(full: boolean) => void>(() => {});
    /** The bars and the computed studies, so the legend under the crosshair
     *  reads the SAME series the lines are drawn from. */
    const legendRef = useRef<{
        times: number[];
        bars: { open: number; high: number; low: number; close: number }[];
        volumes: Map<number, number>;
        series: Record<string, Series>;
    } | null>(null);
    const levelLinesRef = useRef<ISeriesApi<'Line'>[]>([]);
    /** The chart's own dotted last-price line (the library's is replaced). */
    const lastLineRef = useRef<IPriceLine | null>(null);
    /** Key-level lines the DOCK pushed (message card + chart toggle) — id →
     *  price line, diffed on every push. Transient view state, never saved. */
    const chatLevelLinesRef = useRef<Map<string, IPriceLine>>(new Map());
    const [status, setStatus] = useState<'loading' | 'live' | 'unavailable'>('loading');
    /** Bumped when a coin or timeframe's candles land. BUILD keys on it: cached
     *  candles land in the same batch as the switch, so `status` never changes. */
    const [loadSeq, setLoadSeq] = useState(0);
    /** The load effect's manual-retry handle: the error overlay's Retry tap
     *  re-runs the SAME guarded load (inFlight dedupes a tap mid-fetch), so
     *  the trader never waits out the 4s auto-retry to ask again. */
    const retryLoadRef = useRef<(() => void) | null>(null);
    const [levels, setLevels] = useState<ChartLevel[]>([]);
    /** Which studies are drawn, per user. The SERIES come from
     *  `chartIndicators.ts` — the one series module (the desk tools migrate
     *  onto it per O-150) — so a line on the screen and the desk's numbers
     *  share one computation. This state only says which of them are
     *  visible; it cannot change a value. */
    const [indicatorSettings, setIndicatorSettings] = useState<ChartIndicatorSettings>(
        () => readChartIndicatorSettings(getActiveUsername() || 'default'),
    );
    /** What is visible, readable from non-React callbacks (the canvas repaint
     *  runs on subscriptions, not renders — a state read there goes stale).
     *  The BUILD effect refreshes it on every settings change. */
    const visibleRef = useRef(indicatorSettings.visible);
    /** Back-compat with the old single `ƒSMA` toggle: on when ANY study is on,
     *  so a caller forcing `showSma` still lights the button. */
    const indicatorsOn = Object.values(indicatorSettings.visible).some(Boolean) || showSma;
    const [indicatorMenuOpen, setIndicatorMenuOpen] = useState(false);
    const toggleIndicator = (id: ChartIndicatorId) => {
        // The updater MUST be pure: the store's write notifies subscribers
        // synchronously, so a write/notify inside this function re-ran the
        // queued functional update against state it had already advanced and
        // the second run computed the INVERSE value — one click, two writes,
        // a study toggle that read as dead. Compute only here; the write and
        // the anchor reset live in the effect below.
        setIndicatorSettings(prev => ({
            visible: { ...prev.visible, [id]: !prev.visible[id] },
        }));
    };
    // Persist exactly once per settings change. The writer notifies its
    // subscribers synchronously, and our own subscriber (below) echoes the
    // SAME object back into state; `lastWrittenRef` is the loop guard that
    // makes that echo a no-op. The first run is skipped — mounting reads the
    // stored settings, it does not write them back.
    const lastWrittenRef = useRef<ChartIndicatorSettings | null>(null);
    const firstSettingsEffectRef = useRef(true);
    useEffect(() => {
        if (firstSettingsEffectRef.current) { firstSettingsEffectRef.current = false; return; }
        if (lastWrittenRef.current === indicatorSettings) return;
        lastWrittenRef.current = indicatorSettings;
        writeChartIndicatorSettings(getActiveUsername() || 'default', indicatorSettings);
        // Turning the anchored VWAP off also drops its anchor: re-toggling
        // starts a fresh read, not a silent revival of an old one.
        if (!indicatorSettings.visible.avwap) {
            avwapAnchorRef.current = null;
            setAvwapAnchor(null);
        }
    }, [indicatorSettings]);
    // A study toggled from the DESK writes the same store this state came from.
    // Without the subscription the write lands in localStorage and nothing
    // repaints, which is a control that cannot fire — the exact defect
    // chartIndicatorRegistry was written to stop, in a new place. The chart owns
    // the canvas, so hearing about the write is the chart's job; the tool only
    // writes the row.
    useEffect(() => subscribeChartIndicatorSettings(next => {
        setIndicatorSettings(next);
    }), []);

    // ─── Drawings state & zero-lag primitive ────────────────────────────────
    const overlayRef = useRef<HTMLCanvasElement | null>(null);
    const primitiveRef = useRef<ChartDrawingsPrimitive | null>(null);
    const [drawings, setDrawings] = useState<ChartDrawing[]>([]);
    const [tool, setTool] = useState<DrawTool>('cursor');
    const toolRef = useRef<DrawTool>(tool);
    toolRef.current = tool;
    const [color] = useState<string>(DRAW_COLORS[0]);
    /** Right-axis price scale mode ('normal' | 'logarithmic' | 'percentage'). */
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
    const [objectTreeOpen, setObjectTreeOpen] = useState(false);
    const [chartSettingsOpen, setChartSettingsOpen] = useState(false);
    const [showGrid, setShowGrid] = useState(true);
    /** Currently selected & hovered drawing ids (selection handles render on `zOrder: 'top'`). */
    const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
    const selectedDrawingIdRef = useRef<string | null>(null);
    selectedDrawingIdRef.current = selectedDrawingId;
    const hoveredDrawingIdRef = useRef<string | null>(null);
    /** Double-click inspector popover state. */
    const [inspector, setInspector] = useState<{ drawingId: string; x: number; y: number } | null>(null);
    /** Immutable undo/redo history stack (covers both user + AI drawings, e.g., undoable Clear AI). */
    const historyRef = useRef<DrawingCommandHistory>(createDrawingHistory({ userDrawings: [], modelDrawings: [] }));
    const [historyMeta, setHistoryMeta] = useState<{ canUndo: boolean; canRedo: boolean }>({
        canUndo: false,
        canRedo: false,
    });
    const syncHistoryMeta = useCallback((h: DrawingCommandHistory): void => {
        historyRef.current = h;
        setHistoryMeta({ canUndo: canUndoDrawing(h), canRedo: canRedoDrawing(h) });
    }, []);
    /** Active 12px OHLC magnet reticle during drawing or dragging. */
    const magnetSnapRef = useRef<MagnetSnapResult | null>(null);
    /** In-progress shape in SCREEN space while the user is clicking/dragging. */
    const [draft, setDraft] = useState<{ points: { x: number; y: number }[] } | null>(null);
    // Where the ACTIVE placement press began — the click-vs-drag discriminator:
    // a release within CLICK_COMMIT_THRESHOLD_PX of the press is a CLICK (arms
    // click-click placement, the draft stays live under the pointer), anything
    // further is a drag (commits on release, the old one-shot gesture).
    const draftStartRef = useRef<{ x: number; y: number } | null>(null);
    // Clear the press anchor whenever the draft dies (commit, Escape, tool switch).
    useEffect(() => {
        if (!draft) draftStartRef.current = null;
    }, [draft]);
    /** Visibility scope across user + AI drawing layers (`all` | `hide_all` | `hide_ai` | `hide_user`). */
    const [visibilityScope, setVisibilityScope] = useState<DrawingVisibilityScope>('all');
    const visibilityScopeRef = useRef<DrawingVisibilityScope>(visibilityScope);
    visibilityScopeRef.current = visibilityScope;
    const drawingsHidden = visibilityScope === 'hide_all';
    // Paper fills, results and live profit; it reads the paper account itself.
    const [paperTrades] = useState(() => new PaperTradesPrimitive());
    useEffect(() => { paperTrades.show(symbol, drawingsHidden, paperUser); }, [paperTrades, symbol, drawingsHidden, paperUser]);
    /** The "N lower-TF hidden" pill's temporary reveal: when true, drawings the
     *  active timeframe would hide render anyway until the trader closes the
     *  pill. Plan levels (persistAcrossTf) are never hidden, so they never
     *  count toward the pill. */
    const [showLowerTfDrawings, setShowLowerTfDrawings] = useState(false);
    /** Magnet snap mode (`off` | `weak` 12px | `strong` 36px; holding Ctrl flips). */
    const [magnetMode, setMagnetMode] = useState<MagnetMode>('off');
    const magnetModeRef = useRef<MagnetMode>(magnetMode);
    magnetModeRef.current = magnetMode;
    /** Keep the active drawing tool selected after placing a shape. */
    const [stayInDrawingMode, setStayInDrawingMode] = useState(false);
    const stayInDrawingModeRef = useRef(stayInDrawingMode);
    stayInDrawingModeRef.current = stayInDrawingMode;
    /** Starred drawing tools for the draggable Favorites micro-bar (per user). */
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
    /** Ephemeral Shift+Drag / Ruler measurement state (never saved as a drawing). */
    const measureDragRef = useRef<{ start: ScreenXY; end: ScreenXY; metrics: MeasureMetrics | null } | null>(null);
    const [measureReadout, setMeasureReadout] = useState<{ x: number; y: number; metrics: MeasureMetrics } | null>(null);
    /** Stroke weight for NEW shapes; the rail cycles the ladder. Committed
     *  shapes keep the width they were drawn at, so changing the control does
     *  not restyle the trader's existing work. */
    const [lineWidth] = useState<number>(DRAW_WIDTH_DEFAULT);
    const drawingsHiddenRef = useRef(drawingsHidden);
    const planOverlayRef = useRef<PlanOverlayOptions | undefined>(planOverlay);
    drawingsHiddenRef.current = drawingsHidden;
    const showLowerTfRef = useRef(showLowerTfDrawings);
    showLowerTfRef.current = showLowerTfDrawings;
    /** Live-editing a text note: which drawing id + where its input renders. */
    const [textEdit, setTextEdit] = useState<{ id: string; x: number; y: number } | null>(null);
    const lastTickRef = useRef<number>(Date.now());
    const drawingsRef = useRef<ChartDrawing[]>([]);
    drawingsRef.current = drawings;
    const modelDrawingsRef = useRef<ChartDrawing[]>([]);
    modelDrawingsRef.current = modelDrawings ?? [];
    /** Committed shapes the ACTIVE timeframe hides (micro-structure anchored on
     *  a lower timeframe). Plan levels (persistAcrossTf) never count — they
     *  always render. Drives the quiet "N lower-TF hidden" pill. */
    const hiddenLowerTfCount = useMemo(
        () => countHiddenLowerTf([...drawings, ...(modelDrawings ?? [])], interval),
        [drawings, modelDrawings, interval],
    );
    // Paper levels are a THIRD, ephemeral list: never merged into `drawings`
    // or `modelDrawings`, so no paper fill can be undone or saved as a user
    // drawing. Only the primitive reads them.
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
    /** Drawing spotlighted by hovering a `#Dn` chip inside Chat messages. */
    const [spotlightShortId, setSpotlightShortId] = useState<string | null>(null);
    const spotlightIdRef = useRef<string | null>(null);
    const onReplaceModelDrawingsRef = useRef(onReplaceModelDrawings);
    onReplaceModelDrawingsRef.current = onReplaceModelDrawings;
    /** The latest onDrawingsChange, readable from the load effect without
     *  re-running it (a new callback identity must not re-load the store). */
    const onDrawingsChangeRef = useRef(onDrawingsChange);
    onDrawingsChangeRef.current = onDrawingsChange;
    const intervalRef = useRef<ChartInterval>(interval);
    intervalRef.current = interval;
    // Stable handle to the latest repaint() so the data-lifecycle effect (which
    // runs before repaint is defined) can force a repaint the instant a coin's
    // candles (re)load — otherwise a switch BACK reloads the shapes into state
    // but, with status already 'live', nothing repaints them (invisible until a
    // manual pan). Synced below once repaint exists.
    const repaintRef = useRef<() => void>(() => {});
    /** Repaint at most once per FRAME. Pan/zoom fires the visible-range
     *  subscription many times per frame, and each repaint walks the visible
     *  bars through coordinate conversions — uncoalesced, a fast pan paid for
     *  two or three full repaints per frame and the chart lagged with a lot
     *  of data loaded. Everything schedules; the last schedule in a frame
     *  wins. The ResizeObserver rides the same lane. */
    const repaintFrameRef = useRef<number | null>(null);
    const scheduleRepaint = useCallback((): void => {
        if (repaintFrameRef.current !== null) return;
        repaintFrameRef.current = window.requestAnimationFrame(() => {
            repaintFrameRef.current = null;
            repaintRef.current();
        });
    }, []);

    // ─── Candle hover focus animation (scale + brightness) ──────────────────
    const {
        hoveredCandleTimeRef,
        hoverAnimsRef,
        stopHoverAnimation,
        setHoveredCandle,
    } = useCandleHoverFocus({ symbol, interval, tool, scheduleRepaint, repaintRef });

    // Load the persisted shapes whenever the chart (scope + symbol) changes.
    // ONE store: the session bucket for this scope — there is no legacy
    // fallback chart-side any more, because a fallback IS the two-bucket bug
    // (779cb746). The one-time legacy import lives in the store module; the
    // async load means the cancelled guard is what makes a rapid scope/coin
    // switch settle on the LAST switch's shapes — a slower stale read must
    // never land after a newer one and paint the wrong scope's shapes.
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
                // Publish the LOADED shapes to the parent/model at once: the
                // chart view and emit_signal read that state, and until the
                // trader's next edit it used to be the previous scope's list.
                // Deliberately not publishDrawings(): that writes the bytes we
                // just read back to storage on every mount (a write-back loop).
                onDrawingsChangeRef.current?.(normalized);
                syncHistoryMeta(createDrawingHistory({ userDrawings: normalized, modelDrawings: modelDrawingsRef.current }));
            }
        };
        void load();
        return () => { cancelled = true; };
    }, [symbol, sessionId, syncHistoryMeta]);

    // Keep history present synced when modelDrawings updates externally (e.g. AI desk tool).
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

    // The paper overlay re-reads the one authoritative account on every fill
    // or config write. It never calls a mutator and never touches the two
    // persisted drawing buckets.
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

    // Sync the native lightweight-charts ISeriesPrimitive with current drawings/selection/scale.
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

    // PLAN SPOTLIGHT — a Trade Plan Card tile names a level; the matching AI
    // plan line brightens. A ref write plus a primitive repaint: hovering three
    // tiles never re-renders this component.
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

    // Auto-clear selection if the selected drawing is hidden individually or scoped off.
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

    // Apply Normal / Logarithmic / Percentage mode + AutoScale directly to lightweight-charts' right price scale.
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

    // Apply grid visibility toggle without recreating the chart.
    useEffect(() => {
        try {
            const c = showGrid ? 'rgba(255,255,255,0.025)' : 'transparent';
            chartRef.current?.applyOptions({
                grid: { vertLines: { color: c }, horzLines: { color: c } },
            });
        } catch { /* chart tearing down */ }
    }, [showGrid]);

    // Apply Candle style (Candles / Hollow / Line) without recreating the chart.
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

    /** Commit a drawing mutation onto the immutable undo/redo command stack. */
    const commitDrawingChange = useCallback((nextUser: ChartDrawing[], nextModel?: ChartDrawing[]): void => {
        const resolvedModel = nextModel ?? modelDrawingsRef.current;
        const nextHistory = pushDrawingSnapshot(historyRef.current, { userDrawings: nextUser, modelDrawings: resolvedModel });
        syncHistoryMeta(nextHistory);
        publishDrawings(nextUser);
        if (nextModel !== undefined) publishModelDrawings(nextModel);
    }, [publishDrawings, publishModelDrawings, syncHistoryMeta]);

    /** The one shape of a USER-created drawing: the price-line menu action, the
     *  rail's hline/hray/vline and text tools, and both placement gestures all
     *  fill the same fields in the same order. */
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
        // Locked is locked: the selection toolbar's unlock is the only door.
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

    // Global keyboard shortcuts: Escape, Delete/Backspace, Ctrl+Z, Ctrl+Y / Ctrl+Shift+Z.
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

    // ─── Chart lifecycle ────────────────────────────────────────────────────
    // Create the chart once per mount; theme tokens match the app's dark surface.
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
                // Fainter than v2 (mock v3): the tape is the drawing, the grid
                // is the paper it is drawn on.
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
                // Philippine-time axis labels (lightweight-charts defaults to UTC).
                tickMarkFormatter: (time: number | { year: number; month: number; day: number }, tickMarkType: unknown) => {
                    if (typeof time !== 'number') return `${time.year}-${String(time.month).padStart(2, '0')}-${String(time.day).padStart(2, '0')}`;
                    // TimeMarkType: 0/1 are clock ticks; MonthDay(2)+ are date ticks.
                    return phtAxisTick(time, Number(tickMarkType) >= 2 ? 'day' : 'time');
                },
            },
            localization: {
                // Crosshair + any default time tooltip render in PHT, not UTC.
                timeFormatter: (time: number | { year: number; month: number; day: number }) =>
                    typeof time === 'number' ? phtAxisTick(time, 'full') : `${phtAxisTick(Date.UTC(time.year, time.month - 1, time.day) / 1000, 'day')}`,
            },
            crosshair: { mode: 0 },
        });
        const candles = chart.addSeries(CandlestickSeries, {
            upColor: CANDLE_UP(), downColor: CANDLE_DOWN(),
            borderUpColor: CANDLE_UP(), borderDownColor: CANDLE_DOWN(),
            wickUpColor: CANDLE_UP(), wickDownColor: CANDLE_DOWN(),
            // The last-price line and its axis tag are drawn by the chart
            // itself instead: OKX's line is DOTTED and coloured by the last
            // candle's direction, and the tag carries a countdown the library
            // cannot render. The library's solid fixed-colour line is replaced.
            priceLineVisible: false,
            lastValueVisible: false,
        });
        const volume = chart.addSeries(HistogramSeries, {
            priceFormat: { type: 'volume' },
            priceScaleId: 'volume',
            // The tag would otherwise print on the divider between the main
            // pane and the first sub-pane once a study is open.
            lastValueVisible: false,
        });
        chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
        // Attach the native ISeriesPrimitive for zero-lag committed drawings + selection handles.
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
        // ── Crosshair readouts: coalesced to one frame ─────────────────────
        // The library fires this handler per pointer event. The two readouts
        // are committed at most once per frame, and the legend only rebuilds
        // when the BAR under the pointer changes — sweeps inside one bar cost
        // nothing at all.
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
            // The price under the crosshair, with its % from the last price —
            // OKX's crosshair label. Main pane only; a sub-pane has its own
            // scale (and its own readout).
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
            // Entering/leaving the plot is the ONLY thing that re-renders this
            // component on hover (the 24h row mounts with the pointer). The
            // numbers themselves go to the readout leaves on the next frame.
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
            // The chat-level lines died with the chart — forget them so the
            // next mount's diff recreates instead of applyOptions-ing ghosts.
            chatLevelLinesRef.current = new Map();
        };
    }, [measureAxis, setHoveredCandle, stopHoverAnimation, hoverReadout, setHoveredCandleAttr, lastTagWatcher, paperTrades]);

    // Data lifecycle: the history load always runs (the stream only pushes
    // the CURRENT bar). Refresh cadence after that: while live the websocket
    // drives updates and no fast timer is armed — but a stall watchdog
    // re-syncs if the socket goes quiet; otherwise 15s (4s while empty).
    // Tracks symbol flips inside the data-lifecycle effect below (it also
    // re-runs on `live` toggles, which must NOT blank the chart).
    const dataSymbolRef = useRef(symbol);
    const fittedViewRef = useRef(''); // the coin and timeframe whose history the chart holds: a feed drop keeps the trader's zoom

    useEffect(() => {
        // The feed clears its kline AFTER this child's effects, so the one in
        // hand still belongs to the coin or timeframe being left.
        staleKlineRef.current = liveKlineRef.current;
        // Symbol switch: drop the PREVIOUS coin's artifacts immediately —
        // candles, volume and the price lines — so no stale price prints on
        // the new chart during the history fetch (the "BTC mark on a ZEN
        // chart" data-discrepancy flag).
        if (dataSymbolRef.current !== symbol) {
            dataSymbolRef.current = symbol;
            // The custom last-price line is a price line too — without this,
            // the previous coin's dotted line persisted onto the new chart
            // until a prop ticked (the last-price line was added later and
            // missed this cleanup).
            if (lastLineRef.current) {
                try { candlesRef.current?.removePriceLine(lastLineRef.current); } catch { /* series gone */ }
                lastLineRef.current = null;
            }
            clearLastTag();
            // The coin menu sits over the plot, so the pointer is still "on" the
            // old coin's bar: let go of it, or its O/H/L/C prints under the new name.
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
        // In-flight flag: the stall watchdog fires every 5 s while a fetch is
        // still pending — without this guard the stalled loads pile up.
        let inFlight = false;
        const view = `${symbol}|${interval}`;
        const load = async (mayUseCache: boolean): Promise<void> => {
            if (cancelled || inFlight) return;
            window.clearTimeout(timer); // one retry pending at a time, whoever asked
            inFlight = true;
            try {
                // Refreshes (non-initial) bypass the 30 s kline cache — with it
                // the 15 s poll and the live-stall watchdog re-fetch the same
                // snapshot and the chart advances at ~30 s, half its cadence.
                // The initial (mount/coin-switch) load still rides the cache.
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
                // Asked here, not by the caller: when the first download fails, a retry is the one that opens the view.
                if (fittedViewRef.current !== view) { fittedViewRef.current = view; setLoadSeq(n => n + 1); } else refreshIndicatorsRef.current(true);
                lastTickRef.current = Date.now();
                // The primitive projects the drawings through THIS row array —
                // the load replaces it, so re-publish before the repaint below.
                syncPrimitive();
                // Repaint the (already-reloaded) drawings against the fresh
                // bars NOW — a switch back sets `status` to 'live' when it is
                // already 'live', so the state-change repaint effect won't fire
                // and the shapes would stay unpainted until the next pan/zoom.
                repaintRef.current();
                if (!live) timer = window.setTimeout(() => void load(false), REFRESH_MS);
            } catch {
                // EVERYTHING post-failure stays inside the cancellation guard:
                // arming the retry outside it kept dead-symbol effects retrying
                // a fetch every 4 s forever after a symbol switch.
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
            // Stall watchdog: any gap in the push stream gets healed by a
            // history re-sync instead of leaving a frozen last bar.
            watchdog = window.setInterval(() => {
                if (Date.now() - lastTickRef.current > LIVE_STALL_MS) void load(false);
            }, 5000);
        }
        return () => { cancelled = true; retryLoadRef.current = null; window.clearTimeout(timer); window.clearInterval(watchdog); };
    }, [symbol, interval, live, syncPrimitive]);

    // Live kline stream: patch the last bar in place (sub-second ticks).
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
        // The weight mirror rides the same tick: the forming bar's VWAP/CVD
        // move with its volume, and a new bar opens a fresh row.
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
        // A closed bar means the next tick opens a NEW bar — keep history
        // honest without waiting for the watchdog. Bypass the cache: the whole
        // point is the just-finalized OHLC, which a 30 s-old cached page of
        // 3 would still report at its pre-close value.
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
                // The finalized OHLC can differ from the tick's last print, so
                // the just-closed bar's study values move too — full rewrite.
                refreshIndicatorsRef.current(true);
            }).catch(() => { /* the next tick or the watchdog covers it */ });
            // And a full rewrite now, for the bar close THIS tick carried.
            refreshIndicatorsRef.current(true);
        }
    }, [liveKline, symbol, interval]);

    // The last-price line: DOTTED and coloured by the last candle's direction,
    // which is what OKX draws. Re-created rather than restyled because the
    // colour changes with every tick.
    useEffect(() => {
        const cs = candlesRef.current;
        if (!cs) return;
        // First, not last: an existing line is restyled and RETURNS below, and
        // a tag placed after that return never followed a single tick.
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
            // No axis label: the chart draws its own tag with a countdown.
            lastLineRef.current = cs.createPriceLine({ ...opts, axisLabelVisible: false }) ?? null;
        } catch { /* series without price-line support (test mock) */ }
    }, [symbol, lastPrice, status, interval, liveKline, syncLastTag]);

    // Indicator overlays. Every series comes from `chartIndicators`, the ONE
    // series module: the chart's lines, this legend, and — as the desk tools
    // migrate onto it (O-150) — the prompt's numbers share one computation.
    // The hand-rolled `sma()` is retired with it.
    //
    // Two phases, deliberately split:
    // · BUILD (this effect) tears down and re-creates the series, wired to
    //   the pane layout — only when the symbol, the interval, the visible
    //   studies or the chart's readiness change (removePane shifts every pane
    //   above it, so a stale index would put the wrong study in the wrong
    //   pane; hence the whole-set rebuild here and nowhere else);
    // · REFRESH (`refreshIndicatorsRef`) recomputes every study against the
    //   CURRENT candles and pushes values into the SAME series, so the lines
    //   track the live tape instead of freezing at load — a live 1m chart
    //   used to leave the EMA20 ending about an hour back while OKX keeps
    //   recomputing. Recursive studies only ever move their LAST point on a
    //   forming bar, so a forming tick is one `update` per series and a
    //   closed bar is one full `setData` per series.
    useEffect(() => {
        const chart = chartRef.current;
        if (!chart) return;
        for (const s of indicatorSeriesRef.current) { try { chart.removeSeries(s); } catch { /* already gone */ } }
        indicatorSeriesRef.current = [];
        indicatorDefsRef.current = [];
        const candles = chartRowsRef.current.length > 0
            ? chartRowsRef.current
            : (candlesRef.current?.data?.() ?? []) as readonly ChartRow[];
        // The visibility mirror is refreshed BEFORE the empty-candles return:
        // `repaint` reads it from a non-React callback, and leaving it on the
        // previous set made a toggle that landed during a load paint the OLD
        // studies until the next tick.
        const visible = indicatorSettings.visible;
        visibleRef.current = visible;
        bandRef.current = null;
        bandCalcRef.current = null;
        if (candles.length === 0) { refreshIndicatorsRef.current = () => {}; scheduleRepaint(); return; }
        const main = addMainStudies(chart, visible, () => avwapAnchorRef.current);
        indicatorSeriesRef.current = main.series;
        bandCalcRef.current = main.band;
        // Sub-panes, in a FIXED order so the indices are deterministic.
        for (const s of subPaneSeriesRef.current) { try { chart.removeSeries(s); } catch { /* already gone */ } }
        subPaneSeriesRef.current = [];
        while (chart.panes().length > 1) {
            try { chart.removePane(chart.panes().length - 1); } catch { break; }
        }
        const sub = addSubPaneStudies(chart, visible);
        subPaneSeriesRef.current = sub.series;
        indicatorDefsRef.current = [...main.defs, ...sub.defs];
        // REFRESH: recompute every registered study from the current candles
        // and push into the SAME series — no teardown, no flicker. `full`
        // rewrites whole series (a bar closed, so past points moved too);
        // otherwise only each series' last point moves.
        refreshIndicatorsRef.current = (full: boolean): void => {
            const cs = chartRowsRef.current.length > 0
                ? chartRowsRef.current
                : (candlesRef.current?.data?.() ?? []) as readonly ChartRow[];
            if (cs.length === 0) return;
            const times = cs.map(c => c.time as UTCTimestamp);
            const legendSeries: Record<string, Series> = {};
            // SESSION LEVELS and SWINGS are not series — levels are horizontal
            // lines and swings are point markers — so they are computed here and
            // painted by `repaint` from these refs. Both read the DESK's cores
            // (levelsCore, swingStructureCore), never a reimplementation: the
            // same levels the `session_levels` tool reports.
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
                    // `update()` refuses a timestamp older than the series'
                    // last one. That is reachable: CVD's forming bar has no
                    // taker-buy field, so the last non-null point can lag the
                    // series and `points[points.length - 1]` is an OLDER bar.
                    // A full setData is the correct recovery; swallowing the
                    // error left the study frozen with no signal. The second
                    // catch is only for a series torn down mid-frame.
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
            // The legend mirror: a forming tick changes exactly ONE row — the
            // last — so on `full === false` only that row (and its volume) is
            // patched instead of rebuilding a 1000-entry array triple plus a
            // Map on every tick. A full refresh (bar closed, settings change,
            // reload) rebuilds wholesale, because past rows legitimately move.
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
            // SCHEDULED, not synchronous. A toggle goes through BUILD, which
            // has just removed and re-added series; the price scale and the
            // pane heights are invalidated but NOT re-laid-out until
            // lightweight-charts' next frame. Painting here converted prices
            // through the stale space, so the canvas studies (swings, session
            // levels, volume profile, the Bollinger fill) drew at yesterday's
            // coordinates or not at all — the "some indicators don't update
            // visually" report. Deferring to the next frame paints against the
            // space the trader is about to see.
            scheduleRepaint();
            // too. Without this the legend froze at the last effect run: the
            // refresh mutated the mirror but never told anyone, and no dep of
            // the at-rest effect changes on a tick. The readout store drops a
            // write that would not change a character, so a tick that did not
            // move the bar costs nothing — and the crosshair always wins while
            // the pointer is over the plot.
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

    // After the studies above, so no series still holds the timeframe being left.
    useEffect(() => {
        if (loadSeq > 0) return openOnRecentBars(chartRef.current?.timeScale(), () => chartRowsRef.current.length);
    }, [loadSeq]);

    // The live tape drives REFRESH: every tick re-places the studies' last
    // point, and a closed bar rewrites them whole (the Bollinger window
    // slides, so past points legitimately move on a close).
    useEffect(() => {
        if (!liveKline || liveKline === staleKlineRef.current) return;
        refreshIndicatorsRef.current(liveKline.closed === true);
    }, [liveKline]);

    /** At rest the legend describes the LAST bar, as OKX's does. While the
     *  pointer is over the plot the crosshair handler owns it. */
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
        // Re-arm the "same bar" gate on the bar the legend now shows: leaving a
        // bar and hovering it again must update, not be mistaken for a repeat.
        legendTimeRef.current = data.times[idx];
        setHoveredCandleAttr(null);
    }, [overPlot, indicatorSettings, symbol, interval, status, hoverReadout, setHoveredCandleAttr]);

    /** The legend's volume column: contracts at the bar, from the chart's own
     *  mirror (the same rows the study values come from). */
    const volumeFor = useCallback((time: number): number | null => {
        const v = legendRef.current?.volumes.get(time);
        return typeof v === 'number' && Number.isFinite(v) ? v : null;
    }, []);

    // ─── Chat key-level lines (the message card's chart toggle) ────────────
    // The dock owns the whole interaction model (master show-all switch,
    // per-row pins, hover previews) and pushes the RESOLVED line set here.
    // This effect diffs it against the live lines: ids that vanished (or went
    // hidden / another coin's payload) come off; new ones are created; the
    // rest get applyOptions — dim dashed while merely "shown", full color for
    // pinned, solid 2px while hovered ("preview"), exactly the prototype's
    // opacity semantics (50% default, 100% on .pin/.on).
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
                // 8-digit hex alpha dims a merely-SHOWN line; pinned/preview
                // print at full strength so the table↔chart link is legible.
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

    // Verdict levels: horizontal lines per Entry/SL/TP with labels.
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
                // A verdict's levels can sit far from the current price — a
                // plan logged hours ago, a stale signal. fitContent() fits
                // EVERY series, so leaving these in the autoscale zooms the
                // chart out until the candles are a strip at the bottom.
                // Returning null opts the line out: it still draws, but the
                // price scale stays anchored to the candles.
                autoscaleInfoProvider: () => null,
            });
            const data = (cs.data?.() ?? []) as readonly { time: number }[];
            if (data.length > 0) line.setData([{ time: data[0].time as UTCTimestamp, value: level.price }, { time: data[data.length - 1].time as UTCTimestamp, value: level.price }]);
            return line;
        });
    }, [verdict, symbol, status]);

    // ─── Drawing overlay: data↔screen conversion ────────────────────────────
    // x converts through the time scale's LOGICAL space (bar index), y through
    // the series' price space. Logical indexes anchor to the loaded bars —
    // NOT to whatever is visible — so a shape stays glued to the SAME bar
    // through pan, zoom and new-bar appends, and drawing WORKS while the
    // early candles are scrolled far off-screen (the previous anchor-time
    // conversion asked timeToCoordinate for a possibly hidden bar, got null,
    // and silently killed every tool: clicks drew a preview that never
    // committed, existing shapes vanished on pan).

    const toScreen = useCallback((p: DrawPoint): { x: number; y: number } | null => {
        const chart = chartRef.current;
        const cs = candlesRef.current;
        if (!chart || !cs) return null;
        const ts = chart.timeScale();
        // Test mocks (and mid-teardown windows) may lack the logical API —
        if (typeof ts.logicalToCoordinate !== 'function' || typeof cs.priceToCoordinate !== 'function') return null;
        const bars = chartRowsRef.current.length > 0
            ? chartRowsRef.current
            : ((cs.data?.() ?? []) as readonly { time: number }[]);
        if (bars.length === 0) return null;
        const x = projectTimestampToX(p.t, bars, intervalSeconds(interval), {
            logicalToCoordinate: l => {
                const c = ts.logicalToCoordinate(l as never);
                return c === null || c === undefined ? null : Number(c);
            },
            coordinateToLogical: cx => {
                const l = ts.coordinateToLogical(cx);
                return l === null || l === undefined ? null : Number(l);
            },
        });
        if (x === null) return null;
        const y = cs.priceToCoordinate(p.p as never);
        if (y === null || y === undefined || !Number.isFinite(Number(y))) return null;
        return { x, y: Number(y) };
    }, [interval]);

    const toData = useCallback((x: number, y: number): DrawPoint | null => {
        const chart = chartRef.current;
        const cs = candlesRef.current;
        if (!chart || !cs) return null;
        const ts = chart.timeScale();
        if (typeof ts.coordinateToLogical !== 'function' || typeof cs.coordinateToPrice !== 'function') return null;
        const p = cs.coordinateToPrice(y);
        if (p === null || p === undefined || !Number.isFinite(Number(p))) return null;
        const bars = chartRowsRef.current.length > 0
            ? chartRowsRef.current
            : ((cs.data?.() ?? []) as readonly { time: number }[]);
        if (bars.length === 0) return null;
        const t = screenXToTimestamp(x, bars, intervalSeconds(interval), {
            logicalToCoordinate: l => {
                const c = ts.logicalToCoordinate(l as never);
                return c === null || c === undefined ? null : Number(c);
            },
            coordinateToLogical: cx => {
                const l = ts.coordinateToLogical(cx);
                return l === null || l === undefined ? null : Number(l);
            },
        });
        if (t === null) return null;
        return { t, p: Number(p) };
    }, [interval]);

    /** Pull a screen point onto the nearest candle's OHLC using effective magnet mode (Weak 12px / Strong 36px, Ctrl flips). */
    const magnetPoint = useCallback((pt: ScreenXY, ctrlPressed = false): MagnetSnapResult => {
        const effective = resolveEffectiveMagnetMode(magnetModeRef.current, ctrlPressed);
        const thresholdPx = resolveMagnetThresholdPx(effective);
        if (thresholdPx <= 0) return { snapped: false, x: pt.x, y: pt.y };
        const chart = chartRef.current;
        const cs = candlesRef.current;
        if (!chart || !cs || typeof cs.priceToCoordinate !== 'function') {
            return { snapped: false, x: pt.x, y: pt.y };
        }
        const ts = chart.timeScale();
        if (typeof ts.logicalToCoordinate !== 'function' || typeof ts.coordinateToLogical !== 'function') {
            return { snapped: false, x: pt.x, y: pt.y };
        }
        const bars: ReadonlyArray<EvalCandle> = chartRowsRef.current.length > 0
            ? chartRowsRef.current
            : ((cs.data?.() ?? []) as readonly EvalCandle[]);
        if (bars.length === 0) return { snapped: false, x: pt.x, y: pt.y };
        const scaleAdapter = {
            logicalToCoordinate: (l: number) => {
                const c = ts.logicalToCoordinate(l as never);
                return c === null || c === undefined ? null : Number(c);
            },
            coordinateToLogical: (cx: number) => {
                const l = ts.coordinateToLogical(cx);
                return l === null || l === undefined ? null : Number(l);
            },
        };
        const step = intervalSeconds(interval);
        return snapToOhlcMagnet(
            pt,
            bars,
            time => projectTimestampToX(time, bars, step, scaleAdapter),
            price => {
                const y = cs.priceToCoordinate(price as never);
                return y === null || y === undefined ? null : Number(y);
            },
            thresholdPx,
        );
    }, [interval]);

    // Paint committed drawings + the in-progress draft onto the overlay.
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
        // Never paint over the price-axis gutter (MEASURED — it is
        // content-sized and moves when a label widens) or the time axis.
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

        // The committed drawings are painted by the native primitive on its own
        // schedule. Do NOT re-publish its state here: `repaint()` runs on every
        // hover-animation frame, and `setState` → `requestUpdate()` is a FULL
        // chart invalidation — syncing from this loop re-rasterised every pane
        // 60 times a second while the pointer swept the candles (measured: 333
        // pane repaints across a 2.3s sweep vs 3 at rest), which is the flicker.
        // The primitive is synced where its INPUTS change instead: drawing
        // lists, selection/hover, scale mode, and the candle window (history
        // load / symbol switch / live bar).

        paintRangeTags(plot);

        // Committed user + AI drawings now render inside the zero-lag native
        // `ChartDrawingsPrimitive` (`ISeriesPrimitive`). The overlay canvas
        // renders ONLY the transient creation draft and active magnet reticle
        // so `takeScreenshot(false, false)` never double-renders shapes.
        if (!drawingsHiddenRef.current && draft && draft.points.length > 0 && tool !== 'measure') {
            const draftKind: DrawKind =
                tool === 'hline' ? 'hline'
                    : tool === 'hray' ? 'hray'
                        : tool === 'vline' ? 'vline'
                            : tool === 'rect' ? 'rect'
                                : tool === 'price_range' ? 'price_range'
                                    : tool === 'ray' ? 'ray'
                                        : tool === 'channel' ? 'channel'
                                            : tool === 'arrow' ? 'arrow'
                                                : tool === 'brush' ? 'brush'
                                                    : tool === 'fib' ? 'fib'
                                                        : tool === 'long_position' ? 'long_position'
                                                            : tool === 'short_position' ? 'short_position'
                                                                : 'trend';
            const previewPts = draftKind === 'channel' && draft.points.length === 2
                ? [draft.points[0], draft.points[1], { x: draft.points[0].x, y: draft.points[0].y - 36 }]
                : draft.points;
            const paint = {
                ctx,
                plotW,
                plotH,
                priceAt: (y: number): number => {
                    const cs = candlesRef.current;
                    return cs ? Number(cs.coordinateToPrice(y as never)) : NaN;
                },
            };
            drawShape(paint, draftKind, previewPts, color, `${color}22`, undefined, lineWidth);
        }

        // Ephemeral Shift+Drag / Ruler measurement overlay (never persisted).
        if (measureDragRef.current) paintMeasureBox(ctx, measureDragRef.current);

        // 12px OHLC magnet snap reticle (visible when snapping during create/drag).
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

    // ─── Cursor-mode pointer arbitration: select, drag handles, log-safe body drag, dblclick inspector ───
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

    // ─── Pointer capture on the overlay (only while a drawing tool is active) ───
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
            // The eraser refuses locked shapes — unlock in the selection
            // toolbar first, so a stray click cannot delete a kept level.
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
                // Second click of click-click placement: commit at THIS point
                // (the pressed anchor, not the hovering preview point).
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
        // Brush is a pure drag gesture; everything else two-anchor already
        // routed above.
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

    /** The one commit tail both placement gestures share: a drag that releases
     *  past the click threshold, and the second click of click-click placement.
     *  Position boxes seed ATR defaults from a single anchor or size from the
     *  second anchor; two-anchor kinds run `pointsForKind` (channel seeds its
     *  parallel 3rd anchor). */
    const commitPlacement = (kind: DrawKind, pts: { x: number; y: number }[]): void => {
        // Long / Short Position box: click-to-seed OR drag-to-size, always producing 3 valid anchors.
        if (isPositionBoxKind(kind)) {
            const entryDp = toData(pts[0].x, pts[0].y);
            if (!entryDp) return;
            const evalBars = chartRowsRef.current.slice(-200);
            const atr = computeAtr14(evalBars);
            const barSec = intervalSeconds(interval);
            const riskDist = atr && atr > 0 ? atr : Math.max(Math.abs(entryDp.p) * 0.008, 1e-6);
            let finalPts = seedPositionBoxPoints(kind, entryDp, entryDp.t + barSec * 16, riskDist);
            if (pts.length >= 2 && Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) > 8) {
                const dragDp = toData(pts[1].x, pts[1].y);
                if (dragDp) {
                    const rightT = Math.max(dragDp.t, entryDp.t + barSec * 4);
                    const rawDelta = Math.abs(dragDp.p - entryDp.p);
                    const tpDist = rawDelta > 0 ? rawDelta : (atr && atr > 0 ? atr * 2 : entryDp.p * 0.012);
                    const slDist = tpDist * 0.5;
                    const isLong = kind === 'long_position';
                    finalPts = [
                        entryDp,
                        { t: rightT, p: isLong ? Math.max(1e-8, entryDp.p - slDist) : entryDp.p + slDist },
                        { t: rightT, p: isLong ? entryDp.p + tpDist : Math.max(1e-8, entryDp.p - tpDist) },
                    ];
                }
            }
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
        // Channel: seed parallel 3rd anchor offset by 1.5*ATR (or 1% of price) so user can drag handle 2 cleanly.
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

        // Click-click placement: a release in place (a CLICK, not a drag) arms
        // the pending second anchor — the draft stays live under the pointer
        // until the second click commits or Escape cancels. A release that
        // travelled commits immediately, the classic drag-to-place gesture.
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
        const bumped = bumpDrawingVersion(updated);
        const isModel = modelDrawingsRef.current.some(d => d.id === bumped.id);
        if (isModel) {
            const nextModel = modelDrawingsRef.current.map(d => (d.id === bumped.id ? bumped : d));
            commitDrawingChange(drawingsRef.current, nextModel);
        } else {
            const nextUser = drawingsRef.current.map(d => (d.id === bumped.id ? bumped : d));
            commitDrawingChange(nextUser);
        }
        setInspector(null);
    };

    // ─── Imperative handle (screenshot + snapshot) ──────────────────────────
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
        const inModel = modelDrawingsRef.current.some(d => d.id === id);
        if (inModel) {
            const nextModel = modelDrawingsRef.current.map(d => (d.id === id ? bumpDrawingVersion({ ...d, hidden: !d.hidden }) : d));
            commitDrawingChange(drawingsRef.current, nextModel);
        } else {
            const nextUser = drawingsRef.current.map(d => (d.id === id ? bumpDrawingVersion({ ...d, hidden: !d.hidden }) : d));
            commitDrawingChange(nextUser);
        }
    }, [commitDrawingChange]);

    const handleToggleDrawingLock = useCallback((id: string): void => {
        const inModel = modelDrawingsRef.current.some(d => d.id === id);
        if (inModel) {
            const nextModel = modelDrawingsRef.current.map(d => (d.id === id ? bumpDrawingVersion({ ...d, locked: !d.locked }) : d));
            commitDrawingChange(drawingsRef.current, nextModel);
        } else {
            const nextUser = drawingsRef.current.map(d => (d.id === id ? bumpDrawingVersion({ ...d, locked: !d.locked }) : d));
            commitDrawingChange(nextUser);
        }
    }, [commitDrawingChange]);

    const handleSnapshotToChat = useCallback((): void => {
        const png = chartHandle?.current?.capturePng?.();
        if (!png) return;
        window.dispatchEvent(new CustomEvent('august:composer-attach-png', {
            detail: { dataUrl: png, name: `${symbol}-${interval}.png` },
        }));
    }, [chartHandle, symbol, interval]);

    const activeStudyIds = useMemo(
        () => offerableIndicatorIds.filter(id => indicatorSettings.visible[id]),
        [offerableIndicatorIds, indicatorSettings.visible],
    );

    const toolActive = tool !== 'cursor';
    const toolbarPinned = indicatorMenuOpen || objectTreeOpen || chartSettingsOpen;

    return (
        <div
            ref={rootRef}
            className="group/chart relative flex h-full min-h-0 flex-col bg-surface-page"
            data-testid="trading-chart"
            data-symbol={symbol}
            data-hovered-candle=""
            data-spotlight-drawing={spotlightShortId ?? ''}
        >
            {/* The plot's top overlay line: the OHLC legend on the left, the
                floating tool pill on the right, in ONE wrapping flex row. When
                both fit, the pill sits beside the legend; when the column is
                too narrow (the usual case with the dock open) or the legend is
                expanded, the pill wraps under it. Either way the pill can never
                cover the figures the trader reads on hover, and no width is
                measured in JS. It lives in the chart root, not the
                overflow-hidden canvas wrapper, so the pill's menus are never
                clipped; `left` starts it at the plot's edge past the rail. */}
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
            {/* The tool pill reclaims the old 36px header row. It reveals on
                chart hover, keyboard focus, or while one of its menus is open,
                with GPU opacity only (no transform, so the menus' fixed
                backdrops still cover the whole viewport). The right margin
                keeps it off the price axis and the last-price tag. */}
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
                                    const on = indicatorSettings.visible[id];
                                    return (
                                        <button key={id} type="button" role="menuitemcheckbox" aria-checked={on}
                                            onClick={() => toggleIndicator(id)}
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
                    onClick={() => setCandleStyle(s => (s === 'candles' ? 'hollow' : s === 'hollow' ? 'line' : 'candles'))}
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
                        disabled={!historyMeta.canUndo}
                        onClick={handleUndoDrawing}
                        className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-white/[0.05] hover:text-zinc-200 disabled:opacity-30 disabled:hover:bg-transparent"
                    >
                        <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                        type="button"
                        data-testid="rail-redo"
                        title="Redo drawing (Ctrl+Y)"
                        aria-label="Redo drawing (Ctrl+Y)"
                        disabled={!historyMeta.canRedo}
                        onClick={handleRedoDrawing}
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
                        onClick={handleSnapshotToChat}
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
                        userDrawings={drawings}
                        modelDrawings={modelDrawings ?? []}
                        activeStudies={activeStudyIds}
                        selectedId={selectedDrawingId}
                        onSelectDrawing={id => setSelectedDrawingId(id)}
                        onToggleVisibility={handleToggleDrawingVisibility}
                        onToggleLock={handleToggleDrawingLock}
                        onRenameDrawing={renameTextDrawing}
                        onDeleteDrawing={deleteDrawingById}
                        onToggleStudy={toggleIndicator}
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
                                    onClick={() => setShowGrid(v => !v)}
                                    className="flex w-full items-center justify-between rounded-control px-2 py-1.5 text-ui-dense text-zinc-300 hover:bg-white/[0.05]"
                                >
                                    <span>Grid lines</span>
                                    <span className="font-figure text-ui-2xs text-zinc-500">{showGrid ? 'On' : 'Off'}</span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => { setRailCollapsed(v => !v); setChartSettingsOpen(false); }}
                                    className="flex w-full items-center justify-between rounded-control px-2 py-1.5 text-ui-dense text-zinc-300 hover:bg-white/[0.05]"
                                >
                                    <span>{railCollapsed ? 'Show drawing rail' : 'Hide drawing rail'}</span>
                                    <span className="font-figure text-ui-2xs text-zinc-500">Ctrl+Alt+D</span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => { handleResetView(); setChartSettingsOpen(false); }}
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
            {/* Its own line under the legend and the pill, in the same flow, so no
                width can put it under either. A field that does not fit wraps
                out of the fixed height whole: half a number is never shown. */}
            {ohlcvRow && overPlot && (
                <div className="basis-full">
                    <div
                        data-testid="ohlcv-row"
                        className="pointer-events-none flex h-6 w-fit max-w-full flex-wrap content-start gap-x-3 overflow-hidden whitespace-nowrap rounded-control bg-surface-page/80 px-2 text-ui-dense leading-6 tabular-nums text-zinc-500"
                    >
                        <span className="font-figure tabular-nums">H <span className="text-zinc-300">{ohlcvRow.high24h ? fmtPriceForChart(ohlcvRow.high24h) : '—'}</span></span>
                        <span className="font-figure tabular-nums">L <span className="text-zinc-300">{ohlcvRow.low24h ? fmtPriceForChart(ohlcvRow.low24h) : '—'}</span></span>
                        <span className="font-figure tabular-nums">Vol <span className="text-zinc-300">{ohlcvRow.volume24h ? fmtUsdForChart(ohlcvRow.volume24h) : '—'}</span></span>
                        <span className="font-figure tabular-nums">OI <span className="text-zinc-300">{ohlcvRow.oiValue ? fmtUsdForChart(ohlcvRow.oiValue) : '—'}</span></span>
                        <span className="font-figure tabular-nums">Oracle <span className="text-zinc-300">{ohlcvRow.oracle ? fmtPriceForChart(ohlcvRow.oracle) : '—'}</span></span>
                    </div>
                </div>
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
                {/* Dedicated 38px flex drawing rail strictly OUTSIDE the canvas wrapper */}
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
                {/* Canvas wrapper — owns plot, overlays, hover readouts, and toolbars with zero rail overlap */}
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
                {lastTag && (
                    <div
                        data-testid="last-price-tag"
                        className="pointer-events-none absolute right-0.5 top-0 z-10 flex flex-col items-stretch gap-0.5 [will-change:transform]"
                        style={{ transform: `translate3d(0, ${Math.max(6, lastTag.y - 10)}px, 0)` }}
                    >
                        <span
                            data-testid="last-price-pill"
                            style={{ minWidth: Math.max(48, axisW - 4) }}
                            className={`rounded-badge px-1.5 py-0.5 text-right font-figure text-[11px] font-medium leading-none tabular-nums ${lastTag.up ? `${TONE.positive.solid} text-zinc-50` : `${TONE.negative.solid} text-zinc-50`}`}
                        >
                            {fmtPriceForChart(lastTag.price)}
                        </span>
                        <ChartBarCountdown barTime={lastTag.barTime} interval={interval} />
                    </div>
                )}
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
                    /* bottom-[19%]: the volume series occupies the plot's
                       bottom 18% (scaleMargins top 0.82) — a bottom-anchored
                       chip sat ON the bottom-right volume bars. This anchor
                       keeps the pill fully above that pane, and the LEVELS
                       badge (TradeView) stacks above it by the same rule. */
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
                {draft && toolActive && (() => {
                    const a = draft.points[0];
                    const b = draft.points[draft.points.length - 1];
                    const da = toData(a.x, a.y);
                    const db = draft.points.length >= 2 ? toData(b.x, b.y) : null;
                    const isPosBox = tool === 'long_position' || tool === 'short_position';
                    let text = 'Click to place · Esc cancels';
                    if (da && db && Math.abs(da.p) > 0) {
                        const pct = ((db.p - da.p) / da.p) * 100;
                        const bars = Math.round(Math.abs(db.t - da.t) / Math.max(1, intervalSeconds(interval)));
                        text = isPosBox
                            ? `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% · ${bars} bars · R:R 2.0 · click commits`
                            : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% · ${bars} bars`;
                    } else if (da && db) {
                        text = `${b.x >= a.x ? '+' : ''}${Math.round(b.x - a.x)}px · click commits`;
                    }
                    const hostW = hostRef.current?.clientWidth ?? 600;
                    return (
                        <div
                            data-testid="draft-readout"
                            className="pointer-events-none absolute z-20 whitespace-nowrap rounded-control bg-surface-page/90 px-2 py-0.5 font-figure text-ui-dense text-zinc-300"
                            style={{
                                left: Math.min(Math.max(8, b.x + 14), Math.max(8, hostW - 170)),
                                top: Math.max(4, b.y - 26),
                            }}
                        >
                            {text}
                        </div>
                    );
                })()}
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
                    const locked = sel.locked === true;
                    const isModelShape = (modelDrawings ?? []).some(d => d.id === sel.id);
                    const patch = (fields: Partial<ChartDrawing>): void => {
                        const bumped = bumpDrawingVersion({ ...sel, ...fields });
                        if (isModelShape) {
                            commitDrawingChange(drawingsRef.current, modelDrawingsRef.current.map(d => (d.id === bumped.id ? bumped : d)));
                        } else {
                            commitDrawingChange(drawingsRef.current.map(d => (d.id === bumped.id ? bumped : d)));
                        }
                    };
                    const hostW = hostRef.current?.clientWidth ?? 600;
                    const left = Math.min(Math.max(8, anchor.x + 10), Math.max(8, hostW - (isPositionBoxKind(sel.kind) ? 520 : 420)));
                    const top = Math.max(6, anchor.y - 40);
                    const allTfs = sel.persistAcrossTf === true;
                    return (
                        <div
                            data-testid="drawing-selection-toolbar"
                            className="motion-popover-in absolute z-20 flex flex-nowrap items-center gap-0.5 whitespace-nowrap rounded-card border border-hairline bg-surface-panel px-1.5 py-1 shadow-elevated"
                            style={{ left, top }}
                        >
                            {DRAW_COLORS.map(c => (
                                <button
                                    key={c}
                                    type="button"
                                    disabled={locked}
                                    title={locked ? 'Unlock to restyle' : `Set color ${c}`}
                                    aria-label={`Set drawing color ${c}`}
                                    onClick={() => patch({ color: c })}
                                    className={`h-3.5 w-3.5 rounded-full border transition-transform disabled:opacity-40 ${sel.color === c ? 'scale-110 border-zinc-100' : 'border-transparent hover:scale-105'}`}
                                    style={{ backgroundColor: c }}
                                />
                            ))}
                            <span className="mx-1 h-3.5 w-px bg-white/[0.10]" aria-hidden />
                            <button
                                type="button"
                                disabled={locked}
                                title={locked ? 'Unlock to restyle' : `Line width ${drawWidthOf(sel)}px — next weight`}
                                aria-label={`Line width ${drawWidthOf(sel)} pixels`}
                                onClick={() => patch({ width: nextDrawWidth(drawWidthOf(sel)) })}
                                className="flex h-6 min-w-8 items-center justify-center rounded-control px-1 font-figure text-ui-dense text-zinc-300 hover:bg-white/[0.06] disabled:opacity-40"
                            >{`${drawWidthOf(sel)}px`}</button>
                            <button
                                type="button"
                                disabled={locked}
                                title={locked ? 'Unlock to restyle' : sel.dash ? 'Solid line' : 'Dashed line'}
                                aria-label={sel.dash ? 'Line style dashed' : 'Line style solid'}
                                aria-pressed={sel.dash === true}
                                onClick={() => patch({ dash: !sel.dash })}
                                className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200 disabled:opacity-40"
                            >
                                <span aria-hidden className={`block w-4 ${sel.dash ? 'border-t-2 border-dashed border-current' : 'border-t-2 border-current'}`} />
                            </button>
                            <button
                                type="button"
                                disabled={locked}
                                data-testid="selection-tf-toggle"
                                title={allTfs ? 'Visible on All TFs — click to scope to <= created TF' : 'Visible on <= created TF — click to show on All TFs'}
                                aria-label="Toggle timeframe visibility"
                                aria-pressed={allTfs}
                                onClick={() => patch({ persistAcrossTf: !allTfs })}
                                className={`flex h-6 shrink-0 items-center justify-center whitespace-nowrap rounded-control px-1.5 font-figure text-ui-2xs transition-colors hover:bg-white/[0.06] disabled:opacity-40 ${
                                    allTfs ? 'bg-white/[0.08] text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
                                }`}
                            >
                                {allTfs ? 'All TFs' : `≤ ${sel.createdOnTf ?? interval}`}
                            </button>
                            <span className="mx-1 h-3.5 w-px bg-white/[0.10]" aria-hidden />
                            <button
                                type="button"
                                data-testid="selection-arm-watch-btn"
                                title={`Arm price watch @ $${fmtPriceForChart(sel.points[0].p)}`}
                                aria-label="Arm price watch on selected drawing"
                                onClick={() => handleArmWatchAtPrice(sel.points[0].p, sel.shortId ?? sel.label ?? sel.kind)}
                                className="flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
                            >
                                <BellIcon className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                            <button
                                type="button"
                                data-testid="selection-ask-august-btn"
                                title={`Ask August about ${sel.shortId ?? sel.kind}`}
                                aria-label="Ask August about selected drawing"
                                onClick={() => handleAskAugust(sel.shortId ?? `${sel.kind} @ $${fmtPriceForChart(sel.points[0].p)}`)}
                                className="flex h-6 items-center gap-1 rounded-control px-1.5 font-figure text-ui-2xs text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-zinc-50"
                            >
                                <MessageSquare className="h-3 w-3" aria-hidden="true" />
                                <span>Ask</span>
                            </button>
                            {isPositionBoxKind(sel.kind) && (() => {
                                const boxReadout = computePositionBoxReadout(sel.kind, sel.points, harnessSizing);
                                if (!boxReadout) return null;
                                const stageDisabled = planMode || !paperEnabled || boxReadout.inverted;
                                const stageTitle = planMode
                                    ? 'Disabled in Plan Mode (read-only)'
                                    : !paperEnabled
                                        ? 'Enable Paper Mode in Settings'
                                        : boxReadout.inverted
                                            ? 'Position geometry is inverted'
                                            : `Stage Paper ${boxReadout.direction} @ $${fmtPriceForChart(boxReadout.entry)}`;
                                return (
                                    <>
                                        <span className="mx-1 h-3.5 w-px bg-white/[0.10]" aria-hidden />
                                        <button
                                            type="button"
                                            data-testid="position-box-audit-btn"
                                            title="Audit this position box with August"
                                            onClick={() => handleAskAugust(buildPositionBoxAuditPrompt(symbol, boxReadout, sel.shortId))}
                                            className="flex h-6 shrink-0 items-center whitespace-nowrap rounded-control px-1.5 font-figure text-ui-2xs text-zinc-200 transition-colors hover:bg-white/[0.06] hover:text-zinc-50"
                                        >
                                            Audit
                                        </button>
                                        <button
                                            type="button"
                                            data-testid="position-box-stage-paper-btn"
                                            disabled={stageDisabled}
                                            title={stageTitle}
                                            onClick={() => { void handleStagePaperFromPositionBox(sel); }}
                                            className={`flex h-6 shrink-0 items-center whitespace-nowrap rounded-control border border-hairline px-1.5 font-figure text-ui-2xs transition-colors hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:opacity-40 ${
                                                boxReadout.direction === 'Long' ? toneClass('positive') : toneClass('negative')
                                            }`}
                                        >
                                            Stage Paper
                                        </button>
                                    </>
                                );
                            })()}
                            <span className="mx-1 h-3.5 w-px bg-white/[0.10]" aria-hidden />
                            <button
                                type="button"
                                title={locked ? 'Unlock drawing' : 'Lock drawing'}
                                aria-label={locked ? 'Unlock drawing' : 'Lock drawing'}
                                aria-pressed={locked}
                                onClick={() => patch({ locked: !locked })}
                                className={`flex h-6 w-6 items-center justify-center rounded-control transition-colors hover:bg-white/[0.06] ${locked ? 'text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'}`}
                            >
                                {locked ? <Lock className="h-3.5 w-3.5" aria-hidden /> : <Unlock className="h-3.5 w-3.5" aria-hidden />}
                            </button>
                            <button
                                type="button"
                                title={inspector?.drawingId === sel.id ? 'Close exact-price inspector' : 'Exact-price inspector'}
                                aria-label="Exact price inspector"
                                aria-pressed={inspector?.drawingId === sel.id}
                                onClick={() => setInspector(inspector?.drawingId === sel.id ? null : { drawingId: sel.id, x: anchor.x, y: anchor.y })}
                                className={`flex h-6 w-6 items-center justify-center rounded-control transition-colors hover:bg-white/[0.06] ${inspector?.drawingId === sel.id ? 'bg-white/[0.10] text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'}`}
                            >
                                <Target className="h-3.5 w-3.5" aria-hidden />
                            </button>
                            <button
                                type="button"
                                disabled={locked}
                                title={locked ? 'Unlock to delete' : 'Delete drawing'}
                                aria-label="Delete drawing"
                                onClick={() => deleteDrawingById(sel.id)}
                                className={`flex h-6 w-6 items-center justify-center rounded-control text-zinc-400 transition-colors ${TONE.negative.hoverSurface} ${TONE.negative.hoverText} disabled:opacity-40`}
                            >
                                <Trash2 className="h-3.5 w-3.5" aria-hidden />
                            </button>
                        </div>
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
