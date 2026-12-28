/** What the drawings mean for the price, for the rest of the app. The parts are in `drawings/`. */

export { allocateDrawingShortId, ensureStableShortIds, __resetShortIdCountersForTests } from './drawings/shortIds';
export { isDrawingVisibleOnTf, countHiddenLowerTf } from './drawings/visibility';
export {
    timeToLogicalIndex, interpolateScalePrice, projectDiagonalPrice, type PriceScaleMode, type EvalCandle,
} from './drawings/projection';
export {
    computeAtr14, touchToleranceFor, isDrawingStale, evaluateDrawingAtNow, evaluateChartDrawings,
    type DrawingEvaluatedAtNow, type ChartEvaluationContext,
} from './drawings/evaluate';
export {
    resolveHorizontalLabelOffsets, type HorizontalLabelRequest, type HorizontalLabelPlacement,
    type HorizontalLabelLayout,
} from './drawings/labelLayout';
export { computeChartRevision } from './drawings/revision';
export { formatTier0ChartManifest, type Tier0ManifestInput } from './drawings/manifest';
export { FIB_EXTENSION_RATIOS } from './drawings/types';
