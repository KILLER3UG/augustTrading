/**
 * The Trade page: the ticker bar, the chart with the order book under it, and the chat panel beside it.
 *
 * Under 1024 px it shows one pane at a time. In the Chat layout the chart is hidden, not unmounted. Prices
 * come over a websocket, with polling when it drops. Nothing here places an order.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useFuturesLiveFeed } from '../../hooks/useFuturesLiveFeed';
import { useInstrumentStrip } from '../../hooks/useInstrumentStrip';
import { useRightPanel } from '../../hooks/useRightPanel';
import { useSymbolState } from '../../hooks/useSymbolState';
import { useSymbolUniverse } from '../../hooks/useSymbolUniverse';
import { fetchKlines } from '../../services/analysis/KlineService';
import { latestChartVerdict, verdictLevels } from '../../services/trade/chartData';
import { activeTfDrawingCount, filterDrawingsForSymbol, type ChartDrawing } from '../../services/trade/chartDrawings';
import { readChartIndicatorSettings, subscribeChartIndicatorSettings, writeChartIndicatorSettings } from '../../services/trade/chartIndicatorSettings';
import * as chatStore from '../../services/trade/chatStore';
import type { MessageLevelLines } from '../../services/trade/keyLevels';
import type { Kline } from '../../types';
import { getActiveUsername } from '../../utils/activeUser';
import { toKlineInterval, type ChartInterval } from '../../utils/chartIntervals';
import { getWorkspaceLayout, subscribeWorkspaceLayout } from '../../utils/workspaceLayout';
import ErrorBoundary from '../shared/ErrorBoundary';
import RightPanel from '../shell/RightPanel';
import type { ChartHandle, ChartScaleMode } from './chart/chartTypes';
import { ChartAiDockRail } from './chatPanel/ChartAiDockRail';
import FloatingChartComposer from './FloatingChartComposer';
import { LevelAccuracyBadge } from './LevelAccuracyBadge';
import { LiveOrderBook } from './LiveOrderBook';
import PaperPositionsPanel from './PaperPositionsPanel';
import ScreenerPanel from './ScreenerPanel';
import TradeChatPanel from './TradeChatPanel';
import TradingChart from './TradingChart';
import ChartFooter from './workspace/ChartFooter';
import TickerBar from './workspace/TickerBar';
import { useIsBelowLg, useTradeMode } from './workspace/tradeMode';
import TradeModeSwitcher from './workspace/TradeModeSwitcher';
import type { TradeViewProps } from './workspace/tradeViewProps';
import { useChartFocus } from './workspace/useChartFocus';
import { useModelDrawings } from './workspace/useModelDrawings';
import { usePriceWatches } from './workspace/usePriceWatches';

const ReplayPracticePanel = React.lazy(() => import('./ReplayPracticePanel'));
const RealPositionsBar = React.lazy(() => import('./RealPositionsBar'));

const NO_CANDLES: Kline[] = [];

/** The chat panel's width in px. Under 300 the message box no longer fits. */
const DOCK_WIDTH_KEY = 'trade_dock_width_v1';
const DOCK_MIN = 300;
const DOCK_MAX = 1000;
const DOCK_DEFAULT = 460;
/** The chat panel's id in the shared right panel. */
const DOCK_ID = 'chart-ai';

const TradeView: React.FC<TradeViewProps> = ({
    memoryEnabled, strategiesEnabled, providers, selectedChatModel, onSelectChatModel, onRefreshModels, verdict,
    bots = [], trades = [], onRunAnalysis, onAnalysisError, onStopRun, botThreadRows, onBotTurnCommit,
    onSoloTurnCommit, onSyncConversation, onParkConversationRows, conversationRows, activeConversationId,
    onNewChat, onNewGroup, getAnalysisMessage, decisionCards, renderGroupSurface, groups = [],
    registerScrollToMessage, modeRequest, activeUsername, onTradeModeChange, onToggleWatch, onOpenWatchList,
    watchOpenCount = 0, pinnedMessageIds, onToggleUtilityRail, utilityRailOpen, leadingChrome,
}) => {
    // Start on the chat's coin. Setting it in an effect would be too late: the chat panel's effects run first and
    // could save the wrong one.
    const [symbol, setSymbol] = useState(() => chatStore.getActiveSession()?.symbol ?? 'BTCUSDT');
    const [interval, setInterval_] = useState<ChartInterval>(
        () => (chatStore.getActiveSession()?.interval as ChartInterval) ?? '15m',
    );
    const symbols = useSymbolUniverse();
    const [chartDrawings, setChartDrawings] = useState<ChartDrawing[]>([]);
    /** For the level accuracy badge. Usually answered from the chart's own cached candles. */
    const [ownCandles, setLevelCandles] = useSymbolState<Kline[]>(symbol);
    const levelCandles = ownCandles ?? NO_CANDLES;
    const chartHandleRef = useRef<ChartHandle | null>(null);
    /* The old key is passed so a width saved by an earlier version is kept. */
    const rightPanel = useRightPanel({
        surface: 'trade',
        defaultWidth: DOCK_DEFAULT,
        minWidth: DOCK_MIN,
        maxWidth: DOCK_MAX,
        legacyWidthKey: DOCK_WIDTH_KEY,
    });
    const { width: dockWidth } = rightPanel;
    const [dockCollapsed, setDockCollapsed] = useState(false);
    const [dockExpanded, setDockExpanded] = useState(false);
    const [screenerOpen, setScreenerOpen] = useState(false);
    const workspaceLayout = useSyncExternalStore(subscribeWorkspaceLayout, getWorkspaceLayout, getWorkspaceLayout);
    const chatLayout = workspaceLayout === 'chat';
    const isBelowLg = useIsBelowLg();

    // Always registered, because collapsing hides the panel and does not close it.
    useEffect(() => {
        rightPanel.register({ id: DOCK_ID, label: 'Chart AI' });
    // Only `register` stays the same between renders. The object changes with every width.
    }, [rightPanel.register]);
    const { mode, pickMode } = useTradeMode(modeRequest, activeUsername, onTradeModeChange);
    const paperUser = activeUsername ?? getActiveUsername() ?? 'default';
    /** The levels a chat card is showing on the chart. Not saved. */
    const [chatLevels, setChatLevels] = useState<MessageLevelLines | null>(null);
    const handleChatLevels = useCallback((lines: MessageLevelLines | null): void => {
        setChatLevels(prev => {
            if (!lines || !prev) return lines;
            // Hovering sends the same lines again.
            if (lines.symbol === prev.symbol && JSON.stringify(lines.lines) === JSON.stringify(prev.lines)) return prev;
            return lines;
        });
    }, []);

    const feed = useFuturesLiveFeed(symbol, interval);
    const live = feed.status === 'live';
    const strip = useInstrumentStrip(symbol, live);

    // Each chat remembers its coin and timeframe. A change here is saved to the open chat.
    const chatSnap = useSyncExternalStore(chatStore.subscribe, chatStore.getSnapshot, chatStore.getSnapshot);
    const symbolRef = useRef(symbol);
    symbolRef.current = symbol;
    const intervalRef = useRef(interval);
    intervalRef.current = interval;
    // Follow the open chat's coin, also when the Chat page changes it. Picked the way the store picks it, so both
    // read the same row.
    const sharedSession = chatSnap.sessions.find(x => x.id === chatSnap.activeId) ?? chatSnap.sessions[0];
    useEffect(() => {
        if (!sharedSession) return;
        if (sharedSession.symbol && sharedSession.symbol !== symbolRef.current) setSymbol(sharedSession.symbol);
        if (sharedSession.interval && sharedSession.interval !== intervalRef.current) setInterval_(sharedSession.interval as ChartInterval);
    }, [sharedSession?.symbol, sharedSession?.interval]);
    const changeSymbol = useCallback((next: string): void => {
        setSymbol(next);
        // Also what the model's `switch_chart_symbol` tool calls.
        chatStore.setActiveSymbol(next);
    }, []);
    const changeInterval = useCallback((next: ChartInterval): void => {
        setInterval_(next);
        const sid = chatStore.getActiveSession()?.id;
        if (sid) chatStore.mutate(sid, sess => ({ ...sess, interval: next }));
    }, []);

    useEffect(() => { setChatLevels(null); }, [symbol]);

    const {
        modelDrawings, setModelDrawings, addModelDrawings, clearModelDrawings, clearAllDrawings, removeModelShape,
    } = useModelDrawings({ symbol, activeId: chatSnap.activeId, symbolRef, chartHandleRef });

    // `cancelled` stops a slow answer for the last coin from replacing this one's.
    useEffect(() => {
        let cancelled = false;
        void fetchKlines(symbol, toKlineInterval(interval), 200)
            .then(candles => { if (!cancelled) setLevelCandles(candles); })
            .catch(() => { if (!cancelled) setLevelCandles([]); });
        return () => { cancelled = true; };
    }, [symbol, interval]);

    // The websocket first, then the polled value.
    const markPrice = feed.markIndex?.markPrice ?? strip?.markPrice;
    const indexPrice = feed.markIndex?.indexPrice ?? strip?.indexPrice;
    const fundingRate = feed.markIndex?.fundingRate ?? strip?.lastFundingRate;
    const nextFundingTime = feed.markIndex?.nextFundingTime ?? strip?.nextFundingTime;
    const changePct = feed.ticker?.changePercent24h ?? strip?.changePercent24h;
    const lastPrice = feed.ticker?.lastPrice ?? markPrice;

    const [bookOpen, setBookOpen] = useState(false);
    const [planBands, setPlanBands] = useState(true);
    const [guideLabels, setGuideLabels] = useState(false);
    const [replayOpen, setReplayOpen] = useState(false);
    const planOverlay = useMemo(() => ({ guide: guideLabels, bands: planBands }), [guideLabels, planBands]);
    // The chart's own study setting, so this switch and the Studies menu agree.
    const [emaOn, setEmaOn] = useState(() => readChartIndicatorSettings(getActiveUsername() || 'default').visible.ema20);
    useEffect(() => subscribeChartIndicatorSettings(next => setEmaOn(next.visible.ema20)), []);
    const toggleEma = useCallback(() => {
        const user = getActiveUsername() || 'default';
        const current = readChartIndicatorSettings(user);
        writeChartIndicatorSettings(user, { visible: { ...current.visible, ema20: !current.visible.ema20 } });
    }, []);
    const { chartFocus, toggleChartFocus, exitChartFocus } = useChartFocus(chatLayout);
    const [chartScaleMode, setChartScaleMode] = useState<ChartScaleMode>('normal');
    const [chartAutoScale, setChartAutoScale] = useState(true);
    const resetChartViewRef = useRef<(() => void) | null>(null);
    const handleFloatingSend = useCallback((text: string): void => {
        window.dispatchEvent(new CustomEvent('august:floating-send', { detail: { text } }));
    }, []);
    const ohlcvRow = useMemo(() => ({
        high24h: strip && strip.high24h > 0 ? strip.high24h : null,
        low24h: strip && strip.low24h > 0 ? strip.low24h : null,
        volume24h: strip?.volume24h ?? null,
        oiValue: strip?.oiValue ?? null,
        oracle: indexPrice ?? null,
        changePct: changePct ?? null,
    }), [strip, indexPrice, changePct]);
    // Only a verdict for this coin. A newer one for another coin must not hide it.
    const chartVerdict = useMemo(
        () => (conversationRows ? latestChartVerdict(conversationRows, symbol) : verdict ?? null),
        [conversationRows, symbol, verdict],
    );
    const chartLevels = useMemo(() => verdictLevels(chartVerdict, symbol), [chartVerdict, symbol]);

    const handlePlanPresented = usePriceWatches({ symbol, interval, activeId: chatSnap.activeId, markPrice, feed, strip, chartHandleRef });

    const lastCandleClose = levelCandles.length > 0 ? levelCandles[levelCandles.length - 1]?.close : undefined;
    const displayMarkPrice = typeof markPrice === 'number' && Number.isFinite(markPrice) && markPrice > 0
        ? markPrice
        : (typeof lastCandleClose === 'number' && Number.isFinite(lastCandleClose) && lastCandleClose > 0 ? lastCandleClose : null);

    // An expanded panel takes its width from the layout. Dragging returns it to a fixed width, starting from the
    // size on screen.
    const startDrag = useCallback((ev: React.PointerEvent): void => {
        if (dockExpanded) setDockExpanded(false);
        // The handle is inside the panel, so the panel is its parent.
        const dockEl = (ev.currentTarget as HTMLElement).parentElement;
        const live = dockEl?.getBoundingClientRect().width;
        if (live && Number.isFinite(live) && live >= DOCK_MIN && live <= DOCK_MAX) {
            rightPanel.setWidth(live);
        }
        rightPanel.startResize(ev);
    }, [dockExpanded, rightPanel]);

    const captureChart = useCallback((): string | null => chartHandleRef.current?.capturePng() ?? null, []);
    const getChartSnapshot = useCallback(() => chartHandleRef.current?.getSnapshot() ?? null, []);

    // Stable, because the chat panel would otherwise render again on every price tick.
    const collapseDock = useCallback(() => {
        setDockCollapsed(true);
        setDockExpanded(false);
    }, []);
    const expandDock = useCallback(() => setDockCollapsed(false), []);
    const toggleDockExpanded = useCallback(() => setDockExpanded(v => !v), []);

    const tfDrawingCount = useMemo(() => activeTfDrawingCount(chartDrawings, interval), [chartDrawings, interval]);
    const visibleModelDrawings = useMemo(
        () => filterDrawingsForSymbol(modelDrawings, symbol),
        [modelDrawings, symbol],
    );

    const dockProps = {
        symbol,
        symbols,
        onChangeSymbol: changeSymbol,
        interval,
        onChangeInterval: changeInterval,
        providers,
        selectedChatModel,
        onSelectChatModel,
        live,
        chartLevels,
        chartDrawings,
        modelDrawings: visibleModelDrawings,
        onCaptureChart: captureChart,
        getChartSnapshot,
        addModelDrawings,
        clearModelDrawings,
        clearAllDrawings,
        bots,
        trades,
        onRunAnalysis,
        onAnalysisError,
        onStopRun,
        getAnalysisMessage,
        ...decisionCards,
        onPlanPresented: handlePlanPresented,
        onChatLevelsChange: handleChatLevels,
        renderGroupSurface,
        groups,
        onToggleWatch,
        pinnedMessageIds,
        onToggleUtilityRail,
        utilityRailOpen,
        onRefreshModels,
        registerScrollToMessage,
    };

    /** In the ticker bar on a wide window, otherwise under its Details. */
    const chartToggles = [
        { id: 'plan', label: 'Plan', on: planBands, onClick: () => setPlanBands(v => !v), title: 'Shade the plan: entry→stop and entry→target' },
        { id: 'ema', label: 'EMA', on: emaOn, onClick: toggleEma, title: 'EMA 20 on the chart' },
        { id: 'guide', label: 'Guide', on: guideLabels, onClick: () => setGuideLabels(v => !v), title: 'Plain-English names on plan lines: Buy zone, Safety exit, Profit target' },
        { id: 'replay', label: 'Replay', on: replayOpen, onClick: () => setReplayOpen(v => !v), title: 'Bar-by-bar frozen replay practice (zero lookahead)' },
    ] as const;
    return (
        <div className="flex h-full min-h-0 flex-col bg-surface-page" data-testid="trade-view">
            <TickerBar
                symbol={symbol}
                symbols={symbols}
                onChangeSymbol={changeSymbol}
                interval={interval}
                onChangeInterval={changeInterval}
                chatLayout={chatLayout}
                leadingChrome={leadingChrome}
                onOpenScreener={() => setScreenerOpen(true)}
                onOpenWatchList={onOpenWatchList}
                watchOpenCount={watchOpenCount}
                feedStatus={feed.status}
                drawingCount={tfDrawingCount}
                toggles={chartToggles}
                price={displayMarkPrice}
                markPrice={markPrice}
                oraclePrice={indexPrice}
                changePct={changePct}
                fundingRate={fundingRate}
                nextFundingTime={nextFundingTime}
                volume24h={ohlcvRow.volume24h}
                openInterest={ohlcvRow.oiValue}
            />
            {isBelowLg && !chatLayout && <TradeModeSwitcher mode={mode} onPick={pickMode} />}
            <div data-testid="workspace-rows" className={isBelowLg
                ? 'flex min-h-0 flex-1 flex-col overflow-hidden'
                : 'flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-visible'}>
                {/* The chart with the order book under it. On a small window this wrapper disappears, so each pane fills
                    the row. */}
                <div data-testid="trade-chart-column" className={chatLayout
                    /* Hidden, not unmounted, so the chart and its feed keep running. */
                    ? 'hidden'
                    : (isBelowLg
                        ? 'contents'
                        : 'group/chart-col flex min-h-0 min-w-0 flex-1 flex-col')}>
                <div
                    data-testid="trade-chart-pane"
                    data-chart-focus={chartFocus ? 'true' : 'false'}
                    className={chatLayout
                        ? 'hidden'
                        : (isBelowLg
                            ? (mode === 'chart' ? 'relative min-h-0 flex-1' : 'hidden')
                            : 'relative min-h-[420px] flex-1 lg:min-h-0 lg:min-w-0')}
                >
                    <ErrorBoundary pane label="The chart" resetKey={`${symbol}:${interval}`}>
                    <TradingChart paperUser={paperUser} symbol={symbol} interval={interval} onIntervalChange={changeInterval} sessionId={chatSnap.activeId ?? 'analyze'} verdict={chartVerdict} live={live} liveKline={feed.kline}
                        lastPrice={Number.isFinite(lastPrice) ? lastPrice : null}
                        markPrice={Number.isFinite(markPrice) ? markPrice : null}
                        chatLevels={chatLevels}
                        chartHandle={chartHandleRef}
                        ohlcvRow={ohlcvRow}
                        onDrawingsChange={setChartDrawings}
                        modelDrawings={visibleModelDrawings}
                        onRemoveModelShape={removeModelShape}
                        onReplaceModelDrawings={setModelDrawings}
                        chartFocus={chartFocus}
                        onToggleChartFocus={toggleChartFocus}
                        scaleMode={chartScaleMode}
                        onScaleModeChange={setChartScaleMode}
                        autoScale={chartAutoScale}
                        onAutoScaleChange={setChartAutoScale}
                        onResetViewRef={resetChartViewRef}
                        planOverlay={planOverlay} />
                    </ErrorBoundary>
                    <LevelAccuracyBadge
                        drawings={visibleModelDrawings}
                        candles={levelCandles}
                        /* Clears the verdict chip, which sits 19% up from the bottom of the chart. */
                        className="absolute bottom-[calc(19%+2rem)] right-20 z-10 rounded-control border border-hairline bg-surface-panel/90 px-2 py-1" />
                    {chartFocus && !isBelowLg && !chatLayout && (
                        <FloatingChartComposer
                            symbol={symbol}
                            interval={interval}
                            onSend={handleFloatingSend}
                            onExitFocus={exitChartFocus}
                        />
                    )}
                </div>
                {replayOpen && !chatLayout && (!isBelowLg || mode === 'chart') && (
                    <React.Suspense fallback={null}>
                        <ReplayPracticePanel symbol={symbol} username={paperUser} onClose={() => setReplayOpen(false)} />
                    </React.Suspense>
                )}
                {!chatLayout && (!isBelowLg || mode === 'chart') && (
                    <>
                        <React.Suspense fallback={null}>
                            <RealPositionsBar onChangeSymbol={changeSymbol} />
                        </React.Suspense>
                        <PaperPositionsPanel username={paperUser} onChangeSymbol={changeSymbol} />
                    </>
                )}
                {!isBelowLg && !chatLayout && (
                    <ChartFooter
                        symbol={symbol}
                        depthFeed={feed.depthFeed}
                        bookOpen={bookOpen}
                        onToggleBook={() => setBookOpen(v => !v)}
                        scaleMode={chartScaleMode}
                        onScaleModeChange={setChartScaleMode}
                        autoScale={chartAutoScale}
                        onAutoScaleChange={setChartAutoScale}
                        onResetView={() => resetChartViewRef.current?.()}
                    />
                )}
                {isBelowLg && !chatLayout && (
                    <div
                        data-testid="trade-sidebar"
                        className={mode === 'book' ? 'min-h-0 w-full flex-1' : 'hidden'}
                    >
                        <LiveOrderBook symbol={symbol} feed={feed.depthFeed} />
                    </div>
                )}
                </div>
                {/* Collapsing hides the chat panel but keeps it mounted, so the draft, the scroll position and a
                    running answer stay. The chart always keeps 420 px. */}
                <RightPanel
                    presentation="push"
                    focusMode={chatLayout}
                    isResizing={rightPanel.isResizing}
                    width={dockWidth}
                    isActive={!dockCollapsed && !chartFocus}
                    isHidden={(dockCollapsed || chartFocus) && !isBelowLg}
                    docks={rightPanel.docks}
                    openIds={rightPanel.openIds}
                    activeId={rightPanel.activeId}
                    onSelectDock={rightPanel.setActive}
                    onCloseDock={rightPanel.close}
                    onResizeStart={startDrag}
                    onResizeReset={rightPanel.resetWidth}
                    label="Chart AI"
                    testId="trade-dock"
                    className={chatLayout
                        ? 'min-h-0 w-full flex-1 shrink mx-auto max-w-none min-w-0'
                        : (isBelowLg
                            ? (mode === 'ai' ? 'min-h-0 w-full flex-1' : 'hidden')
                            : `h-96 w-full shrink-0 lg:h-auto lg:w-[var(--panel-w)] lg:min-w-[300px] ${dockExpanded ? 'lg:!w-1/2 xl:!w-7/12 lg:!max-w-[calc(100%_-_420px)]' : 'lg:max-w-[calc(100%_-_420px)]'}`)}
                >
                    <TradeChatPanel
                        {...dockProps}
                        leadingChrome={chatLayout ? leadingChrome : undefined}
                        layoutMode={workspaceLayout}
                        paneVisible={chatLayout ? true : (isBelowLg ? mode === 'ai' : (!dockCollapsed && !chartFocus))}
                        memoryEnabled={memoryEnabled}
                        strategiesEnabled={strategiesEnabled}
                        onToggleCollapsed={isBelowLg || chatLayout ? undefined : collapseDock}
                        expanded={dockExpanded}
                        onToggleExpanded={toggleDockExpanded}
                        onNewGroup={onNewGroup}
                        botThreadRows={botThreadRows}
                        onBotTurnCommit={onBotTurnCommit}
                        onSoloTurnCommit={onSoloTurnCommit}
                        onSyncConversation={onSyncConversation}
                        onParkConversationRows={onParkConversationRows}
                        conversationRows={conversationRows}
                        activeConversationId={activeConversationId}
                        onNewChat={onNewChat}
                    />
                </RightPanel>
                {dockCollapsed && !chartFocus && !isBelowLg && (
                    <div className="hidden shrink-0 lg:block" data-testid="trade-dock-rail">
                        <ChartAiDockRail onExpand={expandDock} live={live} />
                    </div>
                )}
            </div>
            <ScreenerPanel open={screenerOpen} onClose={() => setScreenerOpen(false)} onChangeSymbol={changeSymbol} trades={trades} />
        </div>
    );
};

export default TradeView;
