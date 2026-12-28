/** The drawings on the chart, for the rest of the app. The parts are in `drawings/`. */

export {
    CLICK_CLICK_KINDS, CLICK_COMMIT_THRESHOLD_PX, MAX_DRAWINGS_PER_SYMBOL, MAX_POINTS_PER_DRAWING,
    MAX_COINS_PER_SESSION_DRAWINGS, FIB_RATIOS, DRAW_COLORS, DRAW_WIDTHS, DRAW_WIDTH_DEFAULT, nextDrawWidth,
    drawWidthOf, MODEL_COLOR_NAMES, pointsForKind, createDrawingId, filterDrawingsForSymbol, activeTfDrawingCount,
    type DrawKind, type DrawPoint, type ChartDrawing, type DrawTool,
} from './drawings/types';
export {
    loadDrawings, flushDrawings, readSessionDrawingsSync, loadSessionDrawings, loadSessionDrawingsWithLegacy,
    saveSessionDrawings, loadSessionModelDrawings, saveSessionModelDrawings, deleteSessionDrawings,
    resetDrawingsCache,
} from './drawings/store';
export {
    PRICE_ALREADY_PAST_PCT, drawingFromChartTool, drawingsFromLevelTool, drawingsFromDetectedPattern,
} from './drawings/fromModel';
export { DRAWING_STALE_DRIFT_PCT, DRAWING_STALE_AGE_MS, describeDrawingsForModel } from './drawings/describe';
