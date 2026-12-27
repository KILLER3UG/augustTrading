import { submitPaperOrder } from '../../../services/paper/PaperBrokerService';
import type { ChartDrawing } from '../../../services/trade/chartDrawings';
import {
    computePaperHandlePreview,
    parsePaperHandleId,
    type PaperHandlePreview,
    type PaperHandleTarget,
} from '../../../services/trade/positionHandleCore';
import { fmtPrice } from '../../../utils/formatters';
import type { ScreenXY } from '../drawingHitTest';
import { claimEvent, type CursorContext, type CursorSurface, type PointerGesture } from './cursorSurface';

interface PaperDrag {
    drawing: ChartDrawing;
    target: PaperHandleTarget;
    startY: number;
    moved: boolean;
    candidatePrice: number;
    preview: PaperHandlePreview | null;
}

/** Drags the stop or a target of an open paper position. Paper money only. */
export const createPaperLineDrag = (
    {
        paperDrawingsRef, paperAccountRef, planModeRef, setInspector, setPaperDragPreview, syncPrimitive, toData, showChartNotice,
    }: CursorContext,
    { host, paperLineAt, grab, release }: CursorSurface,
): PointerGesture & { start: (ev: PointerEvent, pt: ScreenXY) => boolean } => {
    let drag: PaperDrag | null = null;
    return {
        active: () => drag !== null,
        start: (ev, pt) => {
            const hit = paperLineAt(pt);
            const target = hit ? parsePaperHandleId(hit.drawing.id) : null;
            if (!hit || !target) return false;
            claimEvent(ev);
            setInspector(null);
            drag = {
                drawing: hit.drawing,
                target,
                startY: pt.y,
                moved: false,
                candidatePrice: hit.drawing.points[0]?.p ?? 0,
                preview: null,
            };
            grab(ev, 'ns-resize');
            return true;
        },
        move: (ev, pt) => {
            if (!drag) return;
            claimEvent(ev);
            const { drawing, target } = drag;
            if (!drag.moved && Math.abs(pt.y - drag.startY) < 2) return;
            const dp = toData(pt.x, pt.y);
            if (!dp) return;
            drag.moved = true;
            drag.candidatePrice = dp.p;
            const movedPaper = paperDrawingsRef.current.map(d => (
                d.id === drawing.id
                    ? { ...d, points: [{ t: d.points[0].t, p: dp.p }] }
                    : d
            ));
            syncPrimitive({ paperDrawings: movedPaper });
            const pos = paperAccountRef.current?.positions.find(p => p.id === target.positionId);
            if (pos) {
                const preview = computePaperHandlePreview({
                    position: pos,
                    target: target,
                    candidatePrice: dp.p,
                });
                drag.preview = preview;
                const hostW = host.clientWidth || 600;
                setPaperDragPreview({
                    x: Math.min(Math.max(8, pt.x + 14), Math.max(8, hostW - 220)),
                    y: Math.max(8, pt.y - 28),
                    preview,
                });
            }
        },
        finish: commit => {
            const done = drag;
            drag = null;
            setPaperDragPreview(null);
            release();
            if (!done) return;
            const revert = (): void => {
                syncPrimitive({ paperDrawings: paperDrawingsRef.current });
            };
            if (!commit || !done.moved) {
                revert();
                return;
            }
            if (planModeRef.current) {
                revert();
                showChartNotice('Blocked in Plan Mode (read-only) — paper SL/TP unchanged');
                return;
            }
            if (!done.preview || !done.preview.valid) {
                revert();
                showChartNotice(done.preview?.pillText ?? 'Invalid SL/TP price — reverted');
                return;
            }
            const account = paperAccountRef.current;
            const pos = account?.positions.find(p => p.id === done.target.positionId);
            if (!pos) {
                revert();
                return;
            }
            const nextPrice = done.candidatePrice;
            const orderInput = done.target.kind === 'sl'
                ? {
                    action: 'modify_sl_tp' as const,
                    symbol: pos.symbol,
                    position_id: pos.id,
                    stop_loss: nextPrice,
                }
                : {
                    action: 'modify_sl_tp' as const,
                    symbol: pos.symbol,
                    position_id: pos.id,
                    take_profits: pos.takeProfits.map((tp, idx) => (idx === (done.target as { tpIndex: number }).tpIndex ? nextPrice : tp)),
                };
            void submitPaperOrder(orderInput).then(receipt => {
                if (receipt.ok) {
                    showChartNotice(`Updated paper ${done.preview!.label} @ $${fmtPrice(nextPrice)}`);
                } else {
                    revert();
                    showChartNotice(`Modify refused: ${receipt.reason ?? receipt.error ?? 'blocked'}`);
                }
            });
        },
    };
};
