import { useEffect } from 'react';
import type { ChartIndicatorSettings } from '../../../../services/trade/chartIndicatorSettings';
import { installCursorArbitration } from '../../chartCursorArbitration';
import type { CursorContext } from '../../cursor/cursorSurface';
import type { ChartCoordinates } from './useChartCoordinates';
import type { ChartRefs } from './useChartRefs';

interface CursorToolsInput {
    refs: ChartRefs;
    latest: {
        tool: CursorContext['toolRef'];
        interval: CursorContext['intervalRef'];
        drawings: CursorContext['drawingsRef'];
        modelDrawings: CursorContext['modelDrawingsRef'];
        paperDrawings: CursorContext['paperDrawingsRef'];
        selectedId: CursorContext['selectedDrawingIdRef'];
        drawingsHidden: CursorContext['drawingsHiddenRef'];
        visibilityScope: CursorContext['visibilityScopeRef'];
        planMode: CursorContext['planModeRef'];
        sizing: CursorContext['harnessSizingRef'];
    };
    coordinates: ChartCoordinates;
    accountRef: CursorContext['paperAccountRef'];
    symbol: string;
    sessionId: string;
    studySettings: ChartIndicatorSettings;
    commit: CursorContext['commitDrawingChange'];
    syncPrimitive: CursorContext['syncPrimitive'];
    scheduleRepaint: () => void;
    showNotice: (message: string) => void;
    setSelectedId: CursorContext['setSelectedDrawingId'];
    setInspector: CursorContext['setInspector'];
    setMeasureReadout: CursorContext['setMeasureReadout'];
    setPaperDrag: CursorContext['setPaperDragPreview'];
    setAvwapAnchor: CursorContext['setAvwapAnchor'];
}

/** Selecting and dragging with the plain cursor. */
export const useCursorTools = ({
    refs, latest, coordinates, accountRef, symbol, sessionId, studySettings, commit, syncPrimitive, scheduleRepaint,
    showNotice, setSelectedId, setInspector, setMeasureReadout, setPaperDrag, setAvwapAnchor,
}: CursorToolsInput): void => {
    useEffect(() => installCursorArbitration({
        hostRef: refs.host,
        chartRef: refs.chart,
        candlesRef: refs.candles,
        chartRowsRef: refs.rows,
        axisWRef: refs.axisW,
        hoveredDrawingIdRef: refs.hoveredDrawingId,
        measureDragRef: refs.measureDrag,
        magnetSnapRef: refs.magnetSnap,
        avwapAnchorRef: refs.avwapAnchor,
        refreshIndicatorsRef: refs.refreshStudies,
        toolRef: latest.tool,
        intervalRef: latest.interval,
        drawingsRef: latest.drawings,
        modelDrawingsRef: latest.modelDrawings,
        paperDrawingsRef: latest.paperDrawings,
        selectedDrawingIdRef: latest.selectedId,
        drawingsHiddenRef: latest.drawingsHidden,
        visibilityScopeRef: latest.visibilityScope,
        planModeRef: latest.planMode,
        harnessSizingRef: latest.sizing,
        paperAccountRef: accountRef,
        setSelectedDrawingId: setSelectedId,
        setMeasureReadout,
        setInspector,
        setPaperDragPreview: setPaperDrag,
        setAvwapAnchor,
        syncPrimitive,
        toScreen: coordinates.toScreen,
        toData: coordinates.toData,
        magnetPoint: coordinates.magnetPoint,
        commitDrawingChange: commit,
        scheduleRepaint,
        showChartNotice: showNotice,
        indicatorSettings: studySettings,
        symbol,
        sessionId,
    }), [
        refs, latest, coordinates, accountRef, symbol, sessionId, studySettings, commit, syncPrimitive, scheduleRepaint,
        showNotice, setSelectedId, setInspector, setMeasureReadout, setPaperDrag, setAvwapAnchor,
    ]);
};
