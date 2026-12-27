/**
 * Paints the saved drawings as part of the chart itself, so they move with it frame by frame and keep their
 * place when their points are off screen or past the last candle.
 */

import type {
    IPrimitivePaneView,
    ISeriesPrimitive,
    ISeriesPrimitiveAxisView,
    SeriesAttachedParameter,
    SeriesType,
    Time,
} from 'lightweight-charts';
import type { DrawingVisibilityScope } from '../../services/trade/chartDeckCore';
import type { ChartDrawing, DrawPoint } from '../../services/trade/chartDrawings';
import { isDrawingVisibleOnTf, type EvalCandle, type PriceScaleMode } from '../../services/trade/chartGeometry';
import { isPositionBoxKind } from '../../services/trade/positionBoxMath';
import type { PositionBoxSizing } from '../../services/trade/positionHandleCore';
import { CommittedDrawingsView, EMPTY_SCENE, type PlanOverlayOptions } from './chart/committedDrawings';
import { fmtPriceCompact, type ProjectedShape } from './chart/projectedShape';
import { SelectionHandlesView } from './chart/selectionHandles';
import { projectTimestampToX, type ScreenXY } from './drawingHitTest';

interface DrawingsPrimitiveState {
    userDrawings: ReadonlyArray<ChartDrawing>;
    modelDrawings: ReadonlyArray<ChartDrawing>;
    /** Lines for the open paper trades. Never saved with the drawings. */
    paperDrawings: ReadonlyArray<ChartDrawing>;
    selectedId: string | null;
    hoveredId: string | null;
    /** The drawing whose #D number is under the pointer in the chat. */
    spotlightId?: string | null;
    planOverlay?: PlanOverlayOptions;
    hidden: boolean;
    visibilityScope?: DrawingVisibilityScope;
    activeTf: string;
    barSeconds: number;
    priceScaleMode: PriceScaleMode;
    candles: ReadonlyArray<EvalCandle>;
    /** Also show the drawings made on lower timeframes. */
    includeLowerTf?: boolean;
    /** The trader's risk settings, for the size shown on a position box. */
    sizing?: PositionBoxSizing | null;
}

/** Entry, stop and target of a position box, in the order of its points. */
const BOX_TAG_COLORS = [
    { text: '#e4e4e7', back: 'rgba(39, 39, 42, 0.92)' },
    { text: '#fda4af', back: 'rgba(136, 19, 55, 0.85)' },
    { text: '#6ee7b7', back: 'rgba(6, 78, 59, 0.85)' },
];

/** Price tags on the axis: all three levels of a position box, or the first point of anything else. */
const priceTagsFor = (
    drawing: ChartDrawing,
    series: SeriesAttachedParameter<Time, SeriesType>['series'],
): ISeriesPrimitiveAxisView[] => {
    const plain = { text: drawing.origin === 'agent' ? '#d4d4d8' : '#fafafa', back: 'rgba(24, 24, 27, 0.92)' };
    const colors = isPositionBoxKind(drawing.kind) ? BOX_TAG_COLORS : [plain];
    return colors.flatMap((color, idx) => {
        const pt = drawing.points[idx];
        if (!pt || !Number.isFinite(pt.p)) return [];
        return [{
            coordinate: () => {
                const y = series.priceToCoordinate(pt.p as never);
                return y === null || y === undefined || !Number.isFinite(Number(y)) ? -1 : Number(y);
            },
            // Only the price. A name would widen the axis and make the whole chart jump on every hover.
            text: () => fmtPriceCompact(pt.p),
            textColor: () => color.text,
            backColor: () => color.back,
            tickVisible: () => false,
        }];
    });
};

export class ChartDrawingsPrimitive implements ISeriesPrimitive<Time> {
    private attachedParam: SeriesAttachedParameter<Time, SeriesType> | null = null;
    private readonly committedView = new CommittedDrawingsView();
    private readonly selectionView = new SelectionHandlesView();
    private readonly views: readonly IPrimitivePaneView[] = [this.committedView, this.selectionView];
    /** The chart caches these by array, so replace the array only when the drawing in focus changes. */
    private axisViewsCache: ISeriesPrimitiveAxisView[] = [];

    private state: DrawingsPrimitiveState = {
        userDrawings: [],
        modelDrawings: [],
        paperDrawings: [],
        selectedId: null,
        hoveredId: null,
        hidden: false,
        activeTf: '15m',
        barSeconds: 900,
        priceScaleMode: 'normal',
        candles: [],
    };

    attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
        this.attachedParam = param;
        this.updateAllViews();
    }

    detached(): void {
        this.attachedParam = null;
    }

    paneViews(): readonly IPrimitivePaneView[] {
        return this.views;
    }

    /** The price of the selected or hovered drawing, on the price axis. */
    priceAxisViews(): readonly ISeriesPrimitiveAxisView[] {
        return this.axisViewsCache;
    }

    private rebuildAxisViews(): void {
        const { userDrawings, modelDrawings, selectedId, hoveredId, hidden, activeTf } = this.state;
        const param = this.attachedParam;
        const focus = selectedId ?? hoveredId;
        const drawing = param && !hidden && focus
            ? [...userDrawings, ...modelDrawings].find(d => d.id === focus)
            : undefined;
        this.axisViewsCache = param && drawing && drawing.hidden !== true && isDrawingVisibleOnTf(drawing, activeTf)
            ? priceTagsFor(drawing, param.series)
            : [];
    }

    /** `requestUpdate` repaints the whole chart, so publishing the same state again must do nothing. */
    private sameState(next: DrawingsPrimitiveState): boolean {
        const prev = this.state;
        return prev === next
            || (prev.userDrawings === next.userDrawings
                && prev.modelDrawings === next.modelDrawings
                && prev.paperDrawings === next.paperDrawings
                && prev.selectedId === next.selectedId
                && prev.hoveredId === next.hoveredId
                && prev.spotlightId === next.spotlightId
                && prev.planOverlay?.guide === next.planOverlay?.guide
                && prev.planOverlay?.bands === next.planOverlay?.bands
                && prev.hidden === next.hidden
                && prev.visibilityScope === next.visibilityScope
                && prev.includeLowerTf === next.includeLowerTf
                && prev.activeTf === next.activeTf
                && prev.barSeconds === next.barSeconds
                && prev.priceScaleMode === next.priceScaleMode
                && prev.candles === next.candles
                && prev.sizing?.equityUsd === next.sizing?.equityUsd
                && prev.sizing?.riskPercent === next.sizing?.riskPercent
                && prev.sizing?.leverage === next.sizing?.leverage);
    }

    setState(next: DrawingsPrimitiveState): void {
        if (this.sameState(next)) return;
        this.state = next;
        this.updateAllViews();
        this.rebuildAxisViews();
        this.attachedParam?.requestUpdate();
    }

    private projectPoint(pt: DrawPoint): ScreenXY | null {
        const param = this.attachedParam;
        if (!param) return null;
        const ts = param.chart.timeScale();
        const x = projectTimestampToX(pt.t, this.state.candles, this.state.barSeconds, {
            logicalToCoordinate: l => {
                const c = ts.logicalToCoordinate(l as never);
                return c === null || c === undefined ? null : Number(c);
            },
            coordinateToLogical: px => {
                const l = ts.coordinateToLogical(px as never);
                return l === null || l === undefined ? null : Number(l);
            },
        });
        const yRaw = param.series.priceToCoordinate(pt.p as never);
        if (x === null || yRaw === null || yRaw === undefined) return null;
        const y = Number(yRaw);
        if (!Number.isFinite(y)) return null;
        return { x, y };
    }

    updateAllViews(): void {
        const param = this.attachedParam;
        const scope = this.state.visibilityScope ?? (this.state.hidden ? 'hide_all' : 'all');
        if (!param || this.state.hidden || scope === 'hide_all') {
            this.committedView.scene = EMPTY_SCENE;
            this.selectionView.selected = null;
            this.selectionView.hovered = null;
            this.rebuildAxisViews();
            return;
        }

        const projected: ProjectedShape[] = [];
        let selectedShape: ProjectedShape | null = null;
        let hoveredShape: ProjectedShape | null = null;

        const appendList = (list: ReadonlyArray<ChartDrawing>, defaultOrigin: 'user' | 'agent'): void => {
            for (const drawing of list) {
                if (drawing.hidden === true) continue;
                const origin = drawing.origin === 'agent' || drawing.origin === 'user' ? drawing.origin : defaultOrigin;
                if (scope === 'hide_ai' && origin === 'agent') continue;
                if (scope === 'hide_user' && origin === 'user') continue;
                if (!this.state.includeLowerTf && !isDrawingVisibleOnTf(drawing, this.state.activeTf)) continue;
                const pts = drawing.points
                    .map(p => this.projectPoint(p))
                    .filter((p): p is ScreenXY => p !== null);
                if (pts.length === 0) continue;
                const item: ProjectedShape = {
                    drawing,
                    origin,
                    pts,
                    isSelected: drawing.id === this.state.selectedId,
                    isHovered: drawing.id === this.state.hoveredId,
                };
                projected.push(item);
                if (item.isSelected) selectedShape = item;
                if (item.isHovered) hoveredShape = item;
            }
        };

        appendList(this.state.userDrawings, 'user');
        appendList(this.state.modelDrawings, 'agent');
        // Solid, and without the model's badge.
        appendList(this.state.paperDrawings, 'user');

        const priceAtCoord = (y: number): number | null => {
            const p = param.series.coordinateToPrice(y as never);
            return p === null || p === undefined || !Number.isFinite(Number(p)) ? null : Number(p);
        };
        const priceToCoord = (p: number): number | null => {
            const y = param.series.priceToCoordinate(p as never);
            return y === null || y === undefined || !Number.isFinite(Number(y)) ? null : Number(y);
        };

        this.committedView.scene = {
            shapes: projected,
            priceScaleMode: this.state.priceScaleMode,
            priceAtCoord,
            priceToCoord,
            spotlightId: this.state.spotlightId ?? null,
            sizing: this.state.sizing ?? null,
            planOverlay: this.state.planOverlay ?? EMPTY_SCENE.planOverlay,
        };
        this.selectionView.selected = selectedShape;
        this.selectionView.hovered = hoveredShape;
        this.rebuildAxisViews();
    }
}
