/** One dock tool call and what it may act on. */

import type { ChartSnapshot } from '../../../components/trade/chart/chartTypes';
import type { DeskToolCall, DeskToolResult } from '../../analysis/DeskToolsService';
import type { PanelToolDeps, PanelTurnContext, PlanCapture } from '../panelToolExecutor';

export interface PanelToolRun {
    call: DeskToolCall;
    name: string;
    args: Record<string, unknown>;
    turn: PanelTurnContext;
    deps: PanelToolDeps;
    planCapture?: PlanCapture;
    receipt: (ok: boolean, content: string) => DeskToolResult;
    /** The chart on screen, which may show another coin than `turn`. */
    snap: ChartSnapshot | null;
    drawnPrice: number | null;
    canvasSymbol: string;
    crossCanvas: boolean;
    /** What a receipt adds when the chart shows another coin; '' otherwise. */
    canvasNote: string;
}
