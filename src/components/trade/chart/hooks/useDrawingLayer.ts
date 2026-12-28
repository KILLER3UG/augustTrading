import { useCallback, useEffect, useState } from 'react';
import type React from 'react';
import type { ChartDrawing } from '../../../../services/trade/chartDrawings';
import type { EvalCandle, PriceScaleMode } from '../../../../services/trade/chartGeometry';
import { filterInteractiveDrawings, type DrawingVisibilityScope } from '../../../../services/trade/chartDeckCore';
import {
    findPlanLevelDrawingId, type PlanSpotlightLevel, type PositionBoxSizing,
} from '../../../../services/trade/positionHandleCore';
import { intervalSeconds, type ChartInterval } from '../../../../utils/chartIntervals';
import type { PlanOverlayOptions } from '../committedDrawings';
import type { ChartRefs } from './useChartRefs';

export type SyncPrimitive = (overrides?: {
    userDrawings?: ReadonlyArray<ChartDrawing>;
    modelDrawings?: ReadonlyArray<ChartDrawing>;
    paperDrawings?: ReadonlyArray<ChartDrawing>;
    selectedId?: string | null;
    hoveredId?: string | null;
}) => void;

/** Everything the saved drawings are painted from. */
interface LayerState {
    drawings: ChartDrawing[];
    modelDrawings: ChartDrawing[];
    paperDrawings: ReadonlyArray<ChartDrawing>;
    selectedId: string | null;
    visibilityScope: DrawingVisibilityScope;
    showLowerTf: boolean;
    interval: ChartInterval;
    scaleMode: PriceScaleMode;
    sizing: PositionBoxSizing;
    planOverlay: PlanOverlayOptions | undefined;
}
type LatestLayerState = { [K in keyof LayerState]: React.RefObject<LayerState[K]> };

/** Hands the current state to the layer that paints the saved drawings. */
export const useSyncPrimitive = (refs: ChartRefs, latest: LatestLayerState): SyncPrimitive =>
    useCallback(overrides => {
        const interval = latest.interval.current;
        refs.primitive.current?.setState({
            userDrawings: overrides?.userDrawings ?? latest.drawings.current,
            modelDrawings: overrides?.modelDrawings ?? latest.modelDrawings.current,
            paperDrawings: overrides?.paperDrawings ?? latest.paperDrawings.current,
            selectedId: overrides?.selectedId !== undefined ? overrides.selectedId : latest.selectedId.current,
            hoveredId: overrides?.hoveredId !== undefined ? overrides.hoveredId : refs.hoveredDrawingId.current,
            spotlightId: refs.spotlightId.current,
            planOverlay: latest.planOverlay.current,
            hidden: latest.visibilityScope.current === 'hide_all',
            visibilityScope: latest.visibilityScope.current,
            includeLowerTf: latest.showLowerTf.current,
            activeTf: interval,
            barSeconds: intervalSeconds(interval),
            priceScaleMode: latest.scaleMode.current,
            candles: refs.rows.current.length > 0
                ? refs.rows.current
                : ((refs.candles.current?.data?.() ?? []) as readonly EvalCandle[]),
            sizing: latest.sizing.current,
        });
    }, [refs, latest]);

/** Brightens a drawing while the pointer is on its name or level in the chat. Returns the name, such as `#D1`. */
export const useDrawingSpotlight = (
    refs: ChartRefs, latest: LatestLayerState, symbol: string, syncPrimitive: SyncPrimitive,
): string | null => {
    const [shortId, setShortId] = useState<string | null>(null);
    useEffect(() => {
        const onSpotlight = (ev: Event): void => {
            const next = (ev as CustomEvent<{ shortId?: string | null }>).detail?.shortId ?? null;
            setShortId(next);
            const wanted = next?.trim().toUpperCase();
            const found = wanted
                ? [...latest.drawings.current, ...latest.modelDrawings.current].find(d => d.shortId?.toUpperCase() === wanted)
                : undefined;
            refs.spotlightId.current = found?.id ?? null;
            syncPrimitive();
        };
        window.addEventListener('august:chart-spotlight', onSpotlight);
        return () => window.removeEventListener('august:chart-spotlight', onSpotlight);
    }, [refs, latest, syncPrimitive]);

    // A level of a plan. This one needs no render.
    useEffect(() => {
        const onPlanSpotlight = (ev: Event): void => {
            const detail = (ev as CustomEvent<{ symbol?: string; level?: PlanSpotlightLevel | null }>).detail;
            const sameCoin = !detail?.symbol || detail.symbol.toUpperCase() === symbol.toUpperCase();
            refs.spotlightId.current = sameCoin
                ? findPlanLevelDrawingId(latest.modelDrawings.current, detail?.level ?? null)
                : null;
            syncPrimitive();
        };
        window.addEventListener('august:chart-plan-spotlight', onPlanSpotlight);
        return () => window.removeEventListener('august:chart-plan-spotlight', onPlanSpotlight);
    }, [refs, latest, syncPrimitive, symbol]);
    return shortId;
};

/** Paints again when something it paints from has changed, and drops the selection when its drawing is hidden. */
export const useDrawingLayer = (
    state: LayerState, syncPrimitive: SyncPrimitive, scheduleRepaint: () => void, deselect: () => void,
): void => {
    const {
        drawings, modelDrawings, paperDrawings, selectedId, visibilityScope, showLowerTf, interval, scaleMode, sizing, planOverlay,
    } = state;
    useEffect(() => syncPrimitive(), [planOverlay?.guide, planOverlay?.bands, syncPrimitive]);

    useEffect(() => {
        syncPrimitive();
        scheduleRepaint();
    }, [
        drawings, modelDrawings, paperDrawings, selectedId, visibilityScope, showLowerTf, interval, scaleMode, sizing,
        syncPrimitive, scheduleRepaint,
    ]);

    useEffect(() => {
        if (!selectedId) return;
        const shown = filterInteractiveDrawings({
            userDrawings: drawings, modelDrawings, visibilityScope, activeTf: interval,
        });
        if (!shown.some(d => d.id === selectedId)) deselect();
    }, [drawings, modelDrawings, visibilityScope, interval, selectedId, deselect]);
};
