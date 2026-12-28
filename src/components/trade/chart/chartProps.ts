import type React from 'react';
import type { ChartDrawing } from '../../../services/trade/chartDrawings';
import type { LiveKline } from '../../../services/trade/futuresStreams';
import type { MessageLevelLines } from '../../../services/trade/keyLevels';
import type { TradeAnalysis } from '../../../types';
import type { ChartInterval } from '../../../utils/chartIntervals';
import type { DayStats } from './ChartReadouts';
import type { ChartHandle, ChartScaleMode } from './chartTypes';
import type { PlanOverlayOptions } from './committedDrawings';

export interface TradingChartProps {
    symbol: string;
    interval: ChartInterval;
    onIntervalChange: (interval: ChartInterval) => void;
    /**
     * Where the drawings are saved. Required, so two charts of a coin never keep separate sets unnoticed. A chat's id,
     * or a fixed name such as 'analyze'.
     */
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
    chartHandle?: React.RefObject<ChartHandle | null>;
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
    onResetViewRef?: React.RefObject<(() => void) | null>;
    /** The header's Plan and Guide switches. */
    planOverlay?: PlanOverlayOptions;
    /** Whose paper trades to draw. */
    paperUser?: string;
}
