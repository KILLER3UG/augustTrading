import { useRef, useState } from 'react';
import type React from 'react';
import { computeMeasureMetrics, filterInteractiveDrawings, type DrawingVisibilityScope, type MagnetMode, type MeasureMetrics } from '../../../../services/trade/chartDeckCore';
import {
    CLICK_CLICK_KINDS, CLICK_COMMIT_THRESHOLD_PX, pointsForKind,
    type ChartDrawing, type DrawKind, type DrawPoint, type DrawTool,
} from '../../../../services/trade/chartDrawings';
import { computeAtr14 } from '../../../../services/trade/chartGeometry';
import { isPositionBoxKind } from '../../../../services/trade/positionBoxMath';
import { intervalSeconds, type ChartInterval } from '../../../../utils/chartIntervals';
import { hitTestDrawings, type ScreenXY } from '../../drawingHitTest';
import { positionBoxPoints } from '../positionBoxPlacement';
import type { ChartCoordinates } from './useChartCoordinates';
import type { ChartRefs } from './useChartRefs';

export interface MeasureReadout { x: number; y: number; metrics: MeasureMetrics }

interface PlacementInput {
    refs: ChartRefs;
    coordinates: ChartCoordinates;
    interval: ChartInterval;
    tool: DrawTool;
    setTool: (tool: DrawTool) => void;
    magnetMode: MagnetMode;
    /** Keep the tool after placing a drawing. */
    keepTool: boolean;
    color: string;
    drawings: ChartDrawing[];
    modelDrawings: ChartDrawing[];
    visibilityScope: DrawingVisibilityScope;
    addDrawing: (shape: Pick<ChartDrawing, 'kind' | 'points' | 'color' | 'label'>) => ChartDrawing;
    removeDrawing: (id: string) => void;
    select: (id: string) => void;
    /** Opens the field for the text of a note. */
    editText: (id: string, at: ScreenXY) => void;
    scheduleRepaint: () => void;
}

const distance = (a: ScreenXY, b: ScreenXY): number => Math.hypot(a.x - b.x, a.y - b.y);

const capturePointer = (ev: React.PointerEvent): void => (ev.currentTarget as HTMLElement).setPointerCapture?.(ev.pointerId);
const releasePointer = (ev: React.PointerEvent): void => (ev.currentTarget as HTMLElement).releasePointerCapture?.(ev.pointerId);

/**
 * Placing drawings, the eraser and the ruler. Shapes with two points take two clicks or one drag, and a brush stroke is
 * always a drag.
 */
export const useDrawingPlacement = ({
    refs, coordinates, interval, tool, setTool, magnetMode, keepTool, color, drawings, modelDrawings, visibilityScope,
    addDrawing, removeDrawing, select, editText, scheduleRepaint,
}: PlacementInput) => {
    const { toScreen, toData, magnetPoint, plotSize } = coordinates;
    /** The drawing being placed, in screen points. */
    const [draft, setDraft] = useState<{ points: ScreenXY[] } | null>(null);
    const [measureReadout, setMeasureReadout] = useState<MeasureReadout | null>(null);
    /** Where the press of the draft began. A release close to it is a click. */
    const pressRef = useRef<ScreenXY | null>(null);
    if (!draft) pressRef.current = null;

    const backToCursor = (): void => { if (!keepTool) setTool('cursor'); };

    const pointOf = (ev: React.PointerEvent): ScreenXY => {
        const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
        const raw = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
        const snap = magnetPoint(raw, ev.ctrlKey);
        refs.magnetSnap.current = snap.snapped ? snap : null;
        return snap.snapped ? { x: snap.x, y: snap.y } : raw;
    };

    const startDraft = (ev: React.PointerEvent, pt: ScreenXY): void => {
        pressRef.current = pt;
        setDraft({ points: [pt] });
        capturePointer(ev);
    };

    const eraseAt = (pt: ScreenXY): void => {
        const { plotW, plotH } = plotSize();
        const shown = visibilityScope === 'hide_all'
            ? []
            : filterInteractiveDrawings({ userDrawings: drawings, modelDrawings, visibilityScope, activeTf: interval });
        const hit = hitTestDrawings(pt.x, pt.y, shown, null, toScreen, plotW, plotH);
        if (hit) removeDrawing(hit.drawing.id);
    };

    const placeOnePoint = (kind: 'hline' | 'hray' | 'vline' | 'text', pt: ScreenXY): void => {
        refs.magnetSnap.current = null;
        const at = toData(pt.x, pt.y);
        if (!at) return;
        const isText = kind === 'text';
        const created = addDrawing({ kind, points: [at], color, ...(isText ? { label: 'Note' } : {}) });
        if (isText) editText(created.id, pt);
        else select(created.id);
        backToCursor();
    };

    const placePositionBox = (kind: 'long_position' | 'short_position', points: ScreenXY[]): void => {
        const [from, to] = points;
        const entry = toData(from.x, from.y);
        if (!entry) return;
        const created = addDrawing({
            kind,
            points: positionBoxPoints({
                kind, entry,
                dragTo: to && distance(from, to) > 8 ? toData(to.x, to.y) : null,
                atr: computeAtr14(refs.rows.current.slice(-200)),
                barSeconds: intervalSeconds(interval),
            }),
            color: kind === 'long_position' ? '#10b981' : '#f43f5e',
        });
        select(created.id);
        setTool('cursor');
    };

    /** Ends a placement, by drag or by second click. */
    const place = (kind: DrawKind, screenPoints: ScreenXY[]): void => {
        setDraft(null);
        refs.magnetSnap.current = null;
        if (isPositionBoxKind(kind)) { placePositionBox(kind, screenPoints); return; }
        if (screenPoints.length < 2) return;
        const points = screenPoints.map(p => toData(p.x, p.y)).filter((p): p is DrawPoint => p !== null);
        const kept = pointsForKind(kind, points);
        if (!kept || kept.length < 2) return;
        select(addDrawing({ kind, points: kept, color }).id);
        backToCursor();
    };

    const onPointerDown = (ev: React.PointerEvent): void => {
        if (tool === 'cursor') return;
        ev.preventDefault();
        const pt = pointOf(ev);
        switch (tool) {
            case 'measure':
                refs.measureDrag.current = { start: pt, end: pt, metrics: null };
                setMeasureReadout(null);
                setDraft({ points: [pt] });
                capturePointer(ev);
                scheduleRepaint();
                return;
            case 'erase':
                eraseAt(pt);
                return;
            case 'hline':
            case 'hray':
            case 'vline':
            case 'text':
                placeOnePoint(tool, pt);
                return;
            default:
                // The second click. It counts where it was pressed, not at the last point of the preview.
                if (draft && CLICK_CLICK_KINDS.has(tool)) place(tool, [draft.points[0], pt]);
                else startDraft(ev, pt);
        }
    };

    const moveRuler = (pt: ScreenXY): void => {
        const drag = refs.measureDrag.current;
        if (!drag) return;
        const from = toData(drag.start.x, drag.start.y);
        const to = toData(pt.x, pt.y);
        const metrics = from && to ? computeMeasureMetrics({
            startPrice: from.p, endPrice: to.p, startTimeSec: from.t, endTimeSec: to.t, barSeconds: intervalSeconds(interval),
        }) : null;
        refs.measureDrag.current = { start: drag.start, end: pt, metrics };
        if (metrics) {
            const hostW = refs.host.current?.clientWidth ?? 600;
            setMeasureReadout({
                x: Math.min(Math.max(8, pt.x + 12), Math.max(8, hostW - 240)),
                y: Math.max(8, pt.y - 34),
                metrics,
            });
        }
        scheduleRepaint();
    };

    const onPointerMove = (ev: React.PointerEvent): void => {
        if (tool === 'cursor' || tool === 'erase') return;
        const pt = pointOf(ev);
        if (tool === 'measure') { moveRuler(pt); return; }
        if (!draft) {
            // Shows where the magnet would put the point.
            if (magnetMode !== 'off' || ev.ctrlKey) scheduleRepaint();
            return;
        }
        if (tool !== 'brush') {
            setDraft({ points: [draft.points[0], pt] });
        } else if (distance(pt, draft.points[draft.points.length - 1]) >= 3) {
            setDraft({ points: [...draft.points, pt] });
        }
    };

    const onPointerUp = (ev: React.PointerEvent): void => {
        if (tool === 'measure') {
            releasePointer(ev);
            setDraft(null);
            refs.measureDrag.current = null;
            setMeasureReadout(null);
            scheduleRepaint();
            backToCursor();
            return;
        }
        if (!draft) return;
        releasePointer(ev);
        const kind = tool as DrawKind;
        const { points } = draft;
        const press = pressRef.current;
        const isClick = !press || (points.length === 1 && distance(points[0], press) < CLICK_COMMIT_THRESHOLD_PX);
        // The drawing waits for the second click.
        if (isClick && CLICK_CLICK_KINDS.has(kind)) return;
        place(kind, points);
    };

    return { draft, setDraft, measureReadout, setMeasureReadout, onPointerDown, onPointerMove, onPointerUp };
};
