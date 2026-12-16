import React from 'react';
import { type IChartApi, type ISeriesApi } from 'lightweight-charts';
import { type ChartDrawing, type DrawPoint, type DrawTool } from '../../services/trade/chartDrawings';
import { bumpDrawingVersion } from '../../services/trade/drawingCommandStack';
import { isPositionBoxKind, updatePositionBoxHandle } from '../../services/trade/positionBoxMath';
import {
    applyAiLevelDragToProposal,
    classifyAiPlanLevelLabel,
    computePaperHandlePreview,
    parsePaperHandleId,
    type PaperHandlePreview,
    type PaperHandleTarget,
    type PositionBoxSizing,
} from '../../services/trade/positionHandleCore';
import type { PaperAccount } from '../../services/paper/paperCore';
import { intervalSeconds, type ChartInterval } from '../../utils/chartIntervals';
import { fmtPrice as fmtPriceForChart } from '../../utils/formatters';
import * as chatStore from '../../services/trade/chatStore';
import { submitPaperOrder } from '../../services/paper/PaperBrokerService';
import {
    computeMeasureMetrics,
    filterInteractiveDrawings,
    type DrawingVisibilityScope,
    type MeasureMetrics,
} from '../../services/trade/chartDeckCore';
import { hitTestDrawings, screenXToTimestamp, type MagnetSnapResult, type ScreenXY } from './drawingHitTest';
import { type ChartIndicatorSettings } from '../../services/trade/chartIndicatorSettings';

import type { ChartRow } from './TradingChart';

/**
 * chartCursorArbitration — the chart's cursor-mode pointer arbitration:
 * select, hover, drag handles, the log-safe body drag, measure, paper-order
 * handles, the AVWAP anchor and the double-click inspector.
 *
 * Moved out of `TradingChart` verbatim (it was one 640-line effect). The
 * component still owns the effect and its deps array; this module is the
 * effect's body, handed the 36 refs, setters and callbacks it closes over as
 * `CursorArbitrationCtx`. Refs are the component's own objects, so every
 * `.current` read sees the live value exactly as before.
 */
export interface CursorArbitrationCtx {
    hostRef: React.MutableRefObject<HTMLDivElement | null>;
    chartRef: React.MutableRefObject<IChartApi | null>;
    candlesRef: React.MutableRefObject<ISeriesApi<'Candlestick'> | null>;
    chartRowsRef: React.MutableRefObject<ChartRow[]>;
    axisWRef: React.MutableRefObject<number>;
    toolRef: React.MutableRefObject<DrawTool>;
    intervalRef: React.MutableRefObject<ChartInterval>;
    drawingsRef: React.MutableRefObject<ChartDrawing[]>;
    modelDrawingsRef: React.MutableRefObject<ChartDrawing[]>;
    paperDrawingsRef: React.MutableRefObject<ReadonlyArray<ChartDrawing>>;
    paperAccountRef: React.MutableRefObject<PaperAccount | null>;
    selectedDrawingIdRef: React.MutableRefObject<string | null>;
    hoveredDrawingIdRef: React.MutableRefObject<string | null>;
    measureDragRef: React.MutableRefObject<{ start: ScreenXY; end: ScreenXY; metrics: MeasureMetrics | null } | null>;
    magnetSnapRef: React.MutableRefObject<MagnetSnapResult | null>;
    drawingsHiddenRef: React.MutableRefObject<boolean>;
    visibilityScopeRef: React.MutableRefObject<DrawingVisibilityScope>;
    avwapAnchorRef: React.MutableRefObject<number | null>;
    refreshIndicatorsRef: React.MutableRefObject<(full: boolean) => void>;
    planModeRef: React.MutableRefObject<boolean>;
    harnessSizingRef: React.MutableRefObject<PositionBoxSizing>;
    setSelectedDrawingId: React.Dispatch<React.SetStateAction<string | null>>;
    setMeasureReadout: React.Dispatch<React.SetStateAction<{ x: number; y: number; metrics: MeasureMetrics } | null>>;
    setInspector: React.Dispatch<React.SetStateAction<{ drawingId: string; x: number; y: number } | null>>;
    setPaperDragPreview: React.Dispatch<React.SetStateAction<{ x: number; y: number; preview: PaperHandlePreview } | null>>;
    setAvwapAnchor: React.Dispatch<React.SetStateAction<number | null>>;
    syncPrimitive: (overrides?: {
        userDrawings?: ReadonlyArray<ChartDrawing>;
        modelDrawings?: ReadonlyArray<ChartDrawing>;
        paperDrawings?: ReadonlyArray<ChartDrawing>;
        selectedId?: string | null;
        hoveredId?: string | null;
    }) => void;
    toScreen: (p: DrawPoint) => { x: number; y: number } | null;
    toData: (x: number, y: number) => DrawPoint | null;
    magnetPoint: (pt: ScreenXY, ctrlPressed?: boolean) => MagnetSnapResult;
    commitDrawingChange: (nextUser: ChartDrawing[], nextModel?: ChartDrawing[]) => void;
    scheduleRepaint: () => void;
    showChartNotice: (msg: string) => void;
    indicatorSettings: ChartIndicatorSettings;
    symbol: string;
    sessionId: string;
}

export function installCursorArbitration(ctx: CursorArbitrationCtx): (() => void) | undefined {
    const {
        hostRef,
        chartRef,
        candlesRef,
        chartRowsRef,
        axisWRef,
        toolRef,
        intervalRef,
        drawingsRef,
        modelDrawingsRef,
        paperDrawingsRef,
        paperAccountRef,
        selectedDrawingIdRef,
        hoveredDrawingIdRef,
        measureDragRef,
        magnetSnapRef,
        drawingsHiddenRef,
        visibilityScopeRef,
        avwapAnchorRef,
        refreshIndicatorsRef,
        planModeRef,
        harnessSizingRef,
        setSelectedDrawingId,
        setMeasureReadout,
        setInspector,
        setPaperDragPreview,
        setAvwapAnchor,
        syncPrimitive,
        toScreen,
        toData,
        magnetPoint,
        commitDrawingChange,
        scheduleRepaint,
        showChartNotice,
        indicatorSettings,
        symbol,
        sessionId,
    } = ctx;
        const host = hostRef.current;
        if (!host) return;

        let chartLocked = false;
        const lockChart = (): void => {
            if (chartLocked) return;
            chartLocked = true;
            try {
                chartRef.current?.applyOptions({ handleScroll: false, handleScale: false });
            } catch { /* chart tearing down */ }
        };
        const unlockChart = (): void => {
            if (!chartLocked) return;
            chartLocked = false;
            try {
                chartRef.current?.applyOptions({ handleScroll: true, handleScale: true });
            } catch { /* chart tearing down */ }
        };

        interface ActiveDrag {
            pointerId: number;
            drawingId: string;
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
        let activeDrag: ActiveDrag | null = null;
        interface ActivePaperDrag {
            pointerId: number;
            drawing: ChartDrawing;
            target: PaperHandleTarget;
            startY: number;
            moved: boolean;
            candidatePrice: number;
            preview: PaperHandlePreview | null;
        }
        let activePaperDrag: ActivePaperDrag | null = null;
        let shiftMeasureActive: { pointerId: number; start: ScreenXY; startData: DrawPoint } | null = null;
        /** Pending passive-hover frame + where the pointer actually is. */
        let hoverFrame: number | null = null;
        let hoverPoint: ScreenXY | null = null;

        const hostLocal = (ev: MouseEvent | PointerEvent): ScreenXY => {
            const rect = host.getBoundingClientRect();
            return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
        };

        const plotBounds = (): { plotW: number; plotH: number } => ({
            plotW: Math.max(0, host.clientWidth - axisWRef.current),
            plotH: Math.max(0, host.clientHeight - 28),
        });

        const getAllDrawings = (): ChartDrawing[] =>
            drawingsHiddenRef.current
                ? []
                : filterInteractiveDrawings({
                    userDrawings: drawingsRef.current,
                    modelDrawings: modelDrawingsRef.current,
                    visibilityScope: visibilityScopeRef.current,
                    activeTf: intervalRef.current,
                });

        const getDraggablePaperDrawings = (): ChartDrawing[] =>
            drawingsHiddenRef.current
                ? []
                : paperDrawingsRef.current.filter(d => parsePaperHandleId(d.id) !== null);

        const finishPaperDrag = (commit: boolean): void => {
            const pDrag = activePaperDrag;
            activePaperDrag = null;
            setPaperDragPreview(null);
            unlockChart();
            host.style.cursor = '';
            if (!pDrag) return;
            const revert = (): void => {
                syncPrimitive({ paperDrawings: paperDrawingsRef.current });
            };
            if (!commit || !pDrag.moved) {
                revert();
                return;
            }
            if (planModeRef.current) {
                revert();
                showChartNotice('Blocked in Plan Mode (read-only) — paper SL/TP unchanged');
                return;
            }
            if (!pDrag.preview || !pDrag.preview.valid) {
                revert();
                showChartNotice(pDrag.preview?.pillText ?? 'Invalid SL/TP price — reverted');
                return;
            }
            const account = paperAccountRef.current;
            const pos = account?.positions.find(p => p.id === pDrag.target.positionId);
            if (!pos) {
                revert();
                return;
            }
            const nextPrice = pDrag.candidatePrice;
            const orderInput = pDrag.target.kind === 'sl'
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
                    take_profits: pos.takeProfits.map((tp, idx) => (idx === (pDrag.target as { tpIndex: number }).tpIndex ? nextPrice : tp)),
                };
            void submitPaperOrder(orderInput).then(receipt => {
                if (receipt.ok) {
                    showChartNotice(`Updated paper ${pDrag.preview!.label} @ $${fmtPriceForChart(nextPrice)}`);
                } else {
                    revert();
                    showChartNotice(`Modify refused: ${receipt.reason ?? receipt.error ?? 'blocked'}`);
                }
            });
        };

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

        const finishDrag = (commit: boolean): void => {
            const drag = activeDrag;
            activeDrag = null;
            magnetSnapRef.current = null;
            unlockChart();
            host.style.cursor = '';
            scheduleRepaint();
            if (!drag) return;
            if (commit && drag.moved) {
                const bumped = bumpDrawingVersion(drag.latestDrawing);
                if (drag.isModel) {
                    // If this is an AI Plan horizontal line (Entry / SL / TP1..3),
                    // sync the updated price live to the unapproved TradeProposalCard
                    // and revert cleanly if the drag inverted Long/Short geometry.
                    const levelKind = bumped.kind === 'hline' ? classifyAiPlanLevelLabel(bumped.label) : null;
                    if (levelKind && bumped.points[0]) {
                        let invalidReason: string | null = null;
                        let synced = false;
                        chatStore.updateLatestSymbolProposal(sessionId, symbol, proposal => {
                            const res = applyAiLevelDragToProposal(
                                proposal,
                                levelKind,
                                bumped.points[0].p,
                                harnessSizingRef.current,
                            );
                            if (!res.ok || !res.proposal) {
                                invalidReason = res.reason ?? 'Invalid plan geometry';
                                return null;
                            }
                            synced = true;
                            return res.proposal;
                        });
                        if (invalidReason) {
                            applyLiveDrawing(true, drag.origDrawing);
                            showChartNotice(`Reverted — ${invalidReason}`);
                            return;
                        }
                        if (synced) {
                            showChartNotice(`Synced AI ${bumped.label ?? levelKind.toUpperCase()} @ $${fmtPriceForChart(bumped.points[0].p)}`);
                        }
                    }
                    const nextModel = modelDrawingsRef.current.map(d => (d.id === bumped.id ? bumped : d));
                    commitDrawingChange(drawingsRef.current, nextModel);
                } else {
                    const nextUser = drawingsRef.current.map(d => (d.id === bumped.id ? bumped : d));
                    commitDrawingChange(nextUser);
                }
            } else if (!commit && drag.moved) {
                // Restore original geometry on cancelled drag.
                applyLiveDrawing(drag.isModel, drag.origDrawing);
            }
        };

        const onCapturePointerDown = (ev: PointerEvent): void => {
            if (toolRef.current !== 'cursor' || ev.button !== 0) return;
            const pt = hostLocal(ev);
            // Ephemeral Shift+Drag measure/ruler anywhere on the plot (zero saved drawings).
            if (ev.shiftKey && !ev.altKey) {
                const { plotW, plotH } = plotBounds();
                if (pt.x <= plotW && pt.y <= plotH) {
                    const startData = toData(pt.x, pt.y);
                    if (startData) {
                        ev.stopPropagation();
                        ev.preventDefault();
                        shiftMeasureActive = { pointerId: ev.pointerId, start: pt, startData };
                        measureDragRef.current = { start: pt, end: pt, metrics: null };
                        setMeasureReadout(null);
                        lockChart();
                        host.style.cursor = 'crosshair';
                        try { host.setPointerCapture?.(ev.pointerId); } catch { /* synthetic events */ }
                        scheduleRepaint();
                        return;
                    }
                }
            }
            // Alt+Click on a `#Dn` drawing injects its handle straight into ChatComposer.
            if (ev.altKey) {
                const { plotW, plotH } = plotBounds();
                if (pt.x <= plotW && pt.y <= plotH) {
                    const altHit = hitTestDrawings(
                        pt.x,
                        pt.y,
                        getAllDrawings(),
                        selectedDrawingIdRef.current,
                        toScreen,
                        plotW,
                        plotH,
                    );
                    if (altHit?.drawing.shortId) {
                        ev.stopPropagation();
                        ev.preventDefault();
                        setSelectedDrawingId(altHit.drawing.id);
                        window.dispatchEvent(new CustomEvent('august:composer-inject', {
                            detail: { text: altHit.drawing.shortId, focus: true },
                        }));
                        return;
                    }
                }
            }
            if (ev.altKey && indicatorSettings.visible.avwap) {
                const ts = chartRef.current?.timeScale();
                const logical = typeof ts?.coordinateToLogical === 'function' ? ts.coordinateToLogical(pt.x) : null;
                const idx = logical === null || logical === undefined ? -1 : Math.round(Number(logical));
                const row = chartRowsRef.current[idx];
                if (row) {
                    const next = avwapAnchorRef.current === row.time ? null : row.time;
                    avwapAnchorRef.current = next;
                    setAvwapAnchor(next);
                    refreshIndicatorsRef.current(true);
                }
                return;
            }
            const { plotW, plotH } = plotBounds();
            if (pt.x > plotW || pt.y > plotH) return;
            // Check draggable paper SL/TP handles first when pointer sits on one.
            const paperLines = getDraggablePaperDrawings();
            if (paperLines.length > 0) {
                const paperHit = hitTestDrawings(pt.x, pt.y, paperLines, null, toScreen, plotW, plotH);
                const parsed = paperHit ? parsePaperHandleId(paperHit.drawing.id) : null;
                if (paperHit && parsed) {
                    ev.stopPropagation();
                    ev.preventDefault();
                    setInspector(null);
                    activePaperDrag = {
                        pointerId: ev.pointerId,
                        drawing: paperHit.drawing,
                        target: parsed,
                        startY: pt.y,
                        moved: false,
                        candidatePrice: paperHit.drawing.points[0]?.p ?? 0,
                        preview: null,
                    };
                    lockChart();
                    host.style.cursor = 'ns-resize';
                    try { host.setPointerCapture?.(ev.pointerId); } catch { /* synthetic events */ }
                    return;
                }
            }
            const hit = hitTestDrawings(
                pt.x,
                pt.y,
                getAllDrawings(),
                selectedDrawingIdRef.current,
                toScreen,
                plotW,
                plotH,
            );
            if (!hit) {
                if (selectedDrawingIdRef.current !== null) setSelectedDrawingId(null);
                setInspector(null);
                return;
            }
            ev.stopPropagation();
            ev.preventDefault();
            setInspector(null);
            setSelectedDrawingId(hit.drawing.id);
            selectedDrawingIdRef.current = hit.drawing.id;
            // A locked shape still selects (that is how the toolbar unlocks
            // it), but a drag is refused — the cursor already said not-allowed.
            if (hit.drawing.locked === true) {
                syncPrimitive({ selectedId: hit.drawing.id });
                return;
            }
            const origScreenPts = hit.drawing.points
                .map(p => toScreen(p))
                .filter((s): s is ScreenXY => s !== null);
            if (origScreenPts.length !== hit.drawing.points.length) {
                syncPrimitive({ selectedId: hit.drawing.id });
                return;
            }
            const isModel = modelDrawingsRef.current.some(d => d.id === hit.drawing.id);
            activeDrag = {
                pointerId: ev.pointerId,
                drawingId: hit.drawing.id,
                isModel,
                target: hit.target,
                handleIndex: hit.handleIndex ?? 0,
                startX: pt.x,
                startY: pt.y,
                origDrawing: hit.drawing,
                origScreenPts,
                moved: false,
                latestDrawing: hit.drawing,
            };
            lockChart();
            host.style.cursor = hit.target === 'handle' ? 'grabbing' : 'move';
            try { host.setPointerCapture?.(ev.pointerId); } catch { /* synthetic events */ }
            syncPrimitive({ selectedId: hit.drawing.id });
        };

        const onCapturePointerMove = (ev: PointerEvent): void => {
            if (toolRef.current !== 'cursor') return;
            const rawPt = hostLocal(ev);
            if (shiftMeasureActive) {
                ev.stopPropagation();
                ev.preventDefault();
                const endData = toData(rawPt.x, rawPt.y);
                const metrics = endData ? computeMeasureMetrics({
                    startPrice: shiftMeasureActive.startData.p,
                    endPrice: endData.p,
                    startTimeSec: shiftMeasureActive.startData.t,
                    endTimeSec: endData.t,
                    barSeconds: intervalSeconds(intervalRef.current),
                }) : null;
                measureDragRef.current = { start: shiftMeasureActive.start, end: rawPt, metrics };
                if (metrics) {
                    const hostW = host.clientWidth || 600;
                    setMeasureReadout({
                        x: Math.min(Math.max(8, rawPt.x + 12), Math.max(8, hostW - 240)),
                        y: Math.max(8, rawPt.y - 34),
                        metrics,
                    });
                }
                scheduleRepaint();
                return;
            }
            if (activePaperDrag) {
                ev.stopPropagation();
                ev.preventDefault();
                if (!activePaperDrag.moved && Math.abs(rawPt.y - activePaperDrag.startY) < 2) return;
                const dp = toData(rawPt.x, rawPt.y);
                if (!dp) return;
                activePaperDrag.moved = true;
                activePaperDrag.candidatePrice = dp.p;
                const movedPaper = paperDrawingsRef.current.map(d => (
                    d.id === activePaperDrag!.drawing.id
                        ? { ...d, points: [{ t: d.points[0].t, p: dp.p }] }
                        : d
                ));
                syncPrimitive({ paperDrawings: movedPaper });
                const pos = paperAccountRef.current?.positions.find(p => p.id === activePaperDrag!.target.positionId);
                if (pos) {
                    const preview = computePaperHandlePreview({
                        position: pos,
                        target: activePaperDrag.target,
                        candidatePrice: dp.p,
                    });
                    activePaperDrag.preview = preview;
                    const hostW = host.clientWidth || 600;
                    setPaperDragPreview({
                        x: Math.min(Math.max(8, rawPt.x + 14), Math.max(8, hostW - 220)),
                        y: Math.max(8, rawPt.y - 28),
                        preview,
                    });
                }
                return;
            }
            if (activeDrag) {
                ev.stopPropagation();
                ev.preventDefault();
                const snapRes = magnetPoint(rawPt, ev.ctrlKey);
                magnetSnapRef.current = snapRes.snapped ? snapRes : null;
                const curPt = { x: snapRes.x, y: snapRes.y };
                const dx = curPt.x - activeDrag.startX;
                const dy = curPt.y - activeDrag.startY;
                if (!activeDrag.moved && Math.hypot(dx, dy) < 2) return;
                activeDrag.moved = true;

                const orig = activeDrag.origDrawing;
                let nextPoints: DrawPoint[] = orig.points;

                if (activeDrag.target === 'handle') {
                    const dp = toData(curPt.x, curPt.y);
                    if (dp) {
                        if (isPositionBoxKind(orig.kind)) {
                            nextPoints = updatePositionBoxHandle(
                                orig.points,
                                activeDrag.handleIndex,
                                dp,
                            );
                        } else if (orig.kind === 'hline') {
                            nextPoints = [{ t: orig.points[0].t, p: dp.p }];
                        } else {
                            nextPoints = orig.points.map((p, idx) => (idx === activeDrag!.handleIndex ? dp : p));
                        }
                    }
                } else {
                    // Whole-body drag: convert EVERY anchor via screen Y -> coordinateToPrice(origY + dy)
                    // so vertical translation preserves visual height/slope 1:1 in BOTH Normal & Log scales.
                    const cs = candlesRef.current;
                    const chart = chartRef.current;
                    const ts = chart?.timeScale();
                    const bars = chartRowsRef.current.length > 0
                        ? chartRowsRef.current
                        : ((cs?.data?.() ?? []) as readonly { time: number }[]);
                    if (cs && ts && bars.length > 0 && typeof cs.coordinateToPrice === 'function') {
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
                        const translated: DrawPoint[] = [];
                        let valid = true;
                        for (let i = 0; i < orig.points.length; i += 1) {
                            const sp = activeDrag.origScreenPts[i];
                            const newT = orig.kind === 'hline'
                                ? orig.points[i].t
                                : screenXToTimestamp(sp.x + dx, bars, step, scaleAdapter);
                            const newPRaw = cs.coordinateToPrice((sp.y + dy) as never);
                            const newP = newPRaw === null || newPRaw === undefined ? NaN : Number(newPRaw);
                            if (newT === null || !Number.isFinite(newP)) { valid = false; break; }
                            translated.push({ t: newT, p: newP });
                        }
                        if (valid && translated.length === orig.points.length) {
                            nextPoints = translated;
                        }
                    }
                }

                const updated: ChartDrawing = { ...orig, points: nextPoints };
                activeDrag.latestDrawing = updated;
                applyLiveDrawing(activeDrag.isModel, updated);
                if (magnetSnapRef.current) scheduleRepaint();
                return;
            }

            // Passive hover hit-test in cursor mode for cursor feedback & highlight.
            // COALESCED to one test per frame: `pointermove` fires far faster
            // than the pointer can be drawn, and every pass projects every
            // drawing's anchors through two coordinate conversions. A sweep over
            // the candles used to run that work per device event (and repaint
            // via `syncPrimitive` whenever the hover changed), which competed
            // with the library's own crosshair frame.
            hoverPoint = rawPt;
            if (hoverFrame === null) {
                hoverFrame = window.requestAnimationFrame(() => {
                    hoverFrame = null;
                    const pt = hoverPoint;
                    hoverPoint = null;
                    if (!pt || activeDrag) return;
                    runPassiveHover(pt);
                });
            }
        };

        /** One passive hover pass: cursor affordance + the hovered shape's
         *  handles. Only a CHANGE of the hovered id repaints the primitive. */
        const runPassiveHover = (pt: ScreenXY): void => {
            const { plotW, plotH } = plotBounds();
            if (pt.x > plotW || pt.y > plotH) {
                clearHover();
                return;
            }
            const paperLines = getDraggablePaperDrawings();
            if (paperLines.length > 0) {
                const paperHit = hitTestDrawings(pt.x, pt.y, paperLines, null, toScreen, plotW, plotH);
                if (paperHit) {
                    if (host.style.cursor !== 'ns-resize') host.style.cursor = 'ns-resize';
                    if (hoveredDrawingIdRef.current !== null) {
                        hoveredDrawingIdRef.current = null;
                        syncPrimitive({ hoveredId: null });
                    }
                    return;
                }
            }
            const drawings = getAllDrawings();
            if (drawings.length === 0) {
                clearHover();
                return;
            }
            const hit = hitTestDrawings(
                pt.x,
                pt.y,
                drawings,
                selectedDrawingIdRef.current,
                toScreen,
                plotW,
                plotH,
            );
            const nextHover = hit ? hit.drawing.id : null;
            const cursor = hit ? hit.cursor : '';
            if (host.style.cursor !== cursor) host.style.cursor = cursor;
            if (nextHover !== hoveredDrawingIdRef.current) {
                hoveredDrawingIdRef.current = nextHover;
                syncPrimitive({ hoveredId: nextHover });
            }
        };

        const clearHover = (): void => {
            if (host.style.cursor) host.style.cursor = '';
            if (hoveredDrawingIdRef.current !== null) {
                hoveredDrawingIdRef.current = null;
                syncPrimitive({ hoveredId: null });
            }
        };

        const onCapturePointerUp = (ev: PointerEvent): void => {
            if (activePaperDrag) {
                ev.stopPropagation();
                try { host.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
                finishPaperDrag(true);
                return;
            }
            if (shiftMeasureActive) {
                ev.stopPropagation();
                try { host.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
                shiftMeasureActive = null;
                measureDragRef.current = null;
                setMeasureReadout(null);
                unlockChart();
                host.style.cursor = '';
                scheduleRepaint();
                return;
            }
            if (!activeDrag) return;
            ev.stopPropagation();
            try { host.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
            finishDrag(true);
        };

        const onCapturePointerCancel = (ev: PointerEvent): void => {
            if (activePaperDrag) {
                try { host.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
                finishPaperDrag(false);
                return;
            }
            if (shiftMeasureActive) {
                try { host.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
                shiftMeasureActive = null;
                measureDragRef.current = null;
                setMeasureReadout(null);
                unlockChart();
                host.style.cursor = '';
                scheduleRepaint();
                return;
            }
            if (!activeDrag) return;
            try { host.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
            finishDrag(false);
        };

        const onWindowBlur = (): void => {
            if (activePaperDrag) finishPaperDrag(false);
            if (activeDrag) finishDrag(false);
            else unlockChart();
        };

        // Pointer LEFT the chart: the hover state must die with it, or the
        // hovered shape's axis price tags and hover handles linger forever
        // after the cursor is gone — and ride into every capturePng snapshot.
        const onPointerLeave = (): void => {
            if (activeDrag) return;
            if (hoverFrame !== null) {
                window.cancelAnimationFrame(hoverFrame);
                hoverFrame = null;
            }
            hoverPoint = null;
            clearHover();
        };

        const onCaptureDblClick = (ev: MouseEvent): void => {
            if (toolRef.current !== 'cursor') return;
            const pt = hostLocal(ev);
            const { plotW, plotH } = plotBounds();
            const hit = hitTestDrawings(
                pt.x,
                pt.y,
                getAllDrawings(),
                selectedDrawingIdRef.current,
                toScreen,
                plotW,
                plotH,
            );
            if (!hit) return;
            ev.stopPropagation();
            ev.preventDefault();
            setSelectedDrawingId(hit.drawing.id);
            setInspector({ drawingId: hit.drawing.id, x: pt.x, y: pt.y });
        };

        host.addEventListener('pointerdown', onCapturePointerDown, true);
        host.addEventListener('pointermove', onCapturePointerMove, true);
        host.addEventListener('pointerup', onCapturePointerUp, true);
        host.addEventListener('pointercancel', onCapturePointerCancel, true);
        host.addEventListener('pointerleave', onPointerLeave);
        host.addEventListener('dblclick', onCaptureDblClick, true);
        window.addEventListener('blur', onWindowBlur);
        return () => {
            host.removeEventListener('pointerdown', onCapturePointerDown, true);
            host.removeEventListener('pointermove', onCapturePointerMove, true);
            host.removeEventListener('pointerup', onCapturePointerUp, true);
            host.removeEventListener('pointercancel', onCapturePointerCancel, true);
            host.removeEventListener('pointerleave', onPointerLeave);
            host.removeEventListener('dblclick', onCaptureDblClick, true);
            window.removeEventListener('blur', onWindowBlur);
            if (hoverFrame !== null) {
                window.cancelAnimationFrame(hoverFrame);
                hoverFrame = null;
            }
            unlockChart();
            host.style.cursor = '';
        };
}
