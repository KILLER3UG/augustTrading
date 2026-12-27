import * as chatStore from '../../../services/trade/chatStore';
import type { ChartDrawing, DrawPoint } from '../../../services/trade/chartDrawings';
import { bumpDrawingVersion } from '../../../services/trade/drawingCommandStack';
import { isPositionBoxKind, updatePositionBoxHandle } from '../../../services/trade/positionBoxMath';
import { applyAiLevelDragToProposal, classifyAiPlanLevelLabel } from '../../../services/trade/positionHandleCore';
import { intervalSeconds } from '../../../utils/chartIntervals';
import { fmtPrice } from '../../../utils/formatters';
import { screenXToTimestamp, type ScreenXY } from '../drawingHitTest';
import { claimEvent, type CursorContext, type CursorSurface, type PointerGesture } from './cursorSurface';

interface DrawingDrag {
    isModel: boolean;
    target: 'handle' | 'body';
    handleIndex: number;
    startX: number;
    startY: number;
    origDrawing: ChartDrawing;
    origScreenPts: ScreenXY[];
    moved: boolean;
    latestDrawing: ChartDrawing;
}

/** Every point moved by `dx`, `dy` on screen. Converted point by point, so the shape looks the same on a log
 *  scale too. Null when the chart cannot place them. */
const movedOnScreen = (
    { candlesRef, chartRef, chartRowsRef, intervalRef }: CursorContext,
    orig: ChartDrawing,
    screenPts: readonly ScreenXY[],
    dx: number,
    dy: number,
): DrawPoint[] | null => {
    const cs = candlesRef.current;
    const ts = chartRef.current?.timeScale();
    const bars = chartRowsRef.current.length > 0
        ? chartRowsRef.current
        : ((cs?.data?.() ?? []) as readonly { time: number }[]);
    if (!cs || !ts || bars.length === 0 || typeof cs.coordinateToPrice !== 'function') return null;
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
    const step = intervalSeconds(intervalRef.current);
    const moved: DrawPoint[] = [];
    for (let i = 0; i < orig.points.length; i += 1) {
        const sp = screenPts[i];
        const t = orig.kind === 'hline'
            ? orig.points[i].t
            : screenXToTimestamp(sp.x + dx, bars, step, scaleAdapter);
        const raw = cs.coordinateToPrice((sp.y + dy) as never);
        const p = raw === null || raw === undefined ? NaN : Number(raw);
        if (t === null || !Number.isFinite(p)) return null;
        moved.push({ t, p });
    }
    return moved;
};

/** Dragging one of the model's plan lines also changes the plan card, while it is not approved. Returns why
 *  the new price does not fit the plan, or null. */
const syncPlanCard = ({ sessionId, symbol, harnessSizingRef, showChartNotice }: CursorContext, line: ChartDrawing): string | null => {
    const level = line.kind === 'hline' ? classifyAiPlanLevelLabel(line.label) : null;
    const price = line.points[0]?.p;
    if (!level || price === undefined) return null;
    let refused: string | null = null;
    let synced = false;
    chatStore.updateLatestSymbolProposal(sessionId, symbol, proposal => {
        const res = applyAiLevelDragToProposal(proposal, level, price, harnessSizingRef.current);
        if (!res.ok || !res.proposal) {
            refused = res.reason ?? 'Invalid plan geometry';
            return null;
        }
        synced = true;
        return res.proposal;
    });
    if (!refused && synced) showChartNotice(`Synced AI ${line.label ?? level.toUpperCase()} @ $${fmtPrice(price)}`);
    return refused;
};

/** Moves a drawing, or one of its handles. */
export const createDrawingDrag = (
    ctx: CursorContext,
    { grab, release }: CursorSurface,
): PointerGesture & { start: (ev: PointerEvent, pt: ScreenXY, hit: NonNullable<ReturnType<CursorSurface['drawingAt']>>) => void } => {
    const {
        drawingsRef, modelDrawingsRef, magnetSnapRef, syncPrimitive, toScreen, toData, magnetPoint, commitDrawingChange,
        scheduleRepaint, showChartNotice,
    } = ctx;
    let drag: DrawingDrag | null = null;

    // Shown at once, saved when the drag ends.
    const applyLiveDrawing = (isModel: boolean, updated: ChartDrawing): void => {
        if (isModel) {
            const next = modelDrawingsRef.current.map(d => (d.id === updated.id ? updated : d));
            modelDrawingsRef.current = next;
            syncPrimitive({ modelDrawings: next });
        } else {
            const next = drawingsRef.current.map(d => (d.id === updated.id ? updated : d));
            drawingsRef.current = next;
            syncPrimitive({ userDrawings: next });
        }
    };

    return {
        active: () => drag !== null,
        start: (ev, pt, hit) => {
            // A locked drawing can be selected, which is how it is unlocked, but not moved.
            const origScreenPts = hit.drawing.locked === true ? [] : hit.drawing.points
                .map(p => toScreen(p))
                .filter((s): s is ScreenXY => s !== null);
            if (hit.drawing.locked !== true && origScreenPts.length === hit.drawing.points.length) {
                drag = {
                    isModel: modelDrawingsRef.current.some(d => d.id === hit.drawing.id),
                    target: hit.target,
                    handleIndex: hit.handleIndex ?? 0,
                    startX: pt.x,
                    startY: pt.y,
                    origDrawing: hit.drawing,
                    origScreenPts,
                    moved: false,
                    latestDrawing: hit.drawing,
                };
                grab(ev, hit.target === 'handle' ? 'grabbing' : 'move');
            }
            syncPrimitive({ selectedId: hit.drawing.id });
        },
        move: (ev, rawPt) => {
            if (!drag) return;
            claimEvent(ev);
            const snap = magnetPoint(rawPt, ev.ctrlKey);
            magnetSnapRef.current = snap.snapped ? snap : null;
            const dx = snap.x - drag.startX;
            const dy = snap.y - drag.startY;
            if (!drag.moved && Math.hypot(dx, dy) < 2) return;
            drag.moved = true;

            const { origDrawing: orig, handleIndex } = drag;
            let points: DrawPoint[] = orig.points;
            if (drag.target === 'body') {
                points = movedOnScreen(ctx, orig, drag.origScreenPts, dx, dy) ?? points;
            } else {
                const to = toData(snap.x, snap.y);
                if (to && isPositionBoxKind(orig.kind)) points = updatePositionBoxHandle(orig.points, handleIndex, to);
                else if (to && orig.kind === 'hline') points = [{ t: orig.points[0].t, p: to.p }];
                else if (to) points = orig.points.map((p, idx) => (idx === handleIndex ? to : p));
            }

            const updated: ChartDrawing = { ...orig, points };
            drag.latestDrawing = updated;
            applyLiveDrawing(drag.isModel, updated);
            if (magnetSnapRef.current) scheduleRepaint();
        },
        finish: commit => {
            const done = drag;
            drag = null;
            magnetSnapRef.current = null;
            release();
            scheduleRepaint();
            if (!done?.moved) return;
            if (!commit) {
                applyLiveDrawing(done.isModel, done.origDrawing);
                return;
            }
            const moved = bumpDrawingVersion(done.latestDrawing);
            const swap = (list: ChartDrawing[]): ChartDrawing[] => list.map(d => (d.id === moved.id ? moved : d));
            if (!done.isModel) {
                commitDrawingChange(swap(drawingsRef.current));
                return;
            }
            const refused = syncPlanCard(ctx, moved);
            if (refused) {
                applyLiveDrawing(true, done.origDrawing);
                showChartNotice(`Reverted — ${refused}`);
                return;
            }
            commitDrawingChange(drawingsRef.current, swap(modelDrawingsRef.current));
        },
    };
};
