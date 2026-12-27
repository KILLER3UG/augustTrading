/** The model drawing on the live chart. */

import type { ChartSnapshot } from '../../../components/trade/chart/chartTypes';
import type { DeskToolResult } from '../../analysis/DeskToolsService';
import type { HybridDataPacket } from '../../analysis/HybridIntelligenceService';
import { intervalSeconds } from '../../../utils/chartIntervals';
import { describeDrawingsForModel, drawingFromChartTool, drawingsFromDetectedPattern, drawingsFromLevelTool } from '../chartDrawings';
import { drawToolLevelsFromCall } from '../drawToolLevels';
import { describeLevelAccuracyForModel, levelAccuracy, scoreDrawnShape } from '../tradePlanLevels';
import { fetchHybridData } from '../../analysis/HybridIntelligenceService';
import type { PanelToolRun } from './run';

/** How the levels the model drew earlier have held up, added to its receipt so it can learn from them.
 *  Silent until there are enough bars to judge. */
const drawnLevelStanding = (s: ChartSnapshot | null): string => {
    if (!s) return '';
    const shapes = (s.modelDrawings ?? []).filter(
        (x) => x.points.length > 0
            && (x.kind === 'hline' || x.kind === 'trend' || x.kind === 'ray'
                || x.kind === 'channel' || x.kind === 'rect' || x.kind === 'fib'
                || x.kind === 'long_position' || x.kind === 'short_position'),
    );
    if (shapes.length === 0) return '';
    const bars = (s.evalCandles && s.evalCandles.length >= 30 ? s.evalCandles : s.candles) as never;
    const scores = shapes.map((x) =>
        scoreDrawnShape(x, bars, {
            barSeconds: intervalSeconds(s.interval),
            priceScaleMode: s.priceScaleMode,
        }),
    );
    if (levelAccuracy(scores).judged === 0) return '';
    return ` ${describeLevelAccuracyForModel(scores)}`;
};

/** Run a drawing tool, or clear the drawings. */
export const runDrawTool = async (run: PanelToolRun): Promise<DeskToolResult> => {
    const { name, args, turn, receipt, snap, drawnPrice, canvasNote, deps } = run;
    const { symbol, allDrawings, addModelDrawings, clearModelDrawings, clearAllDrawings } = deps;
    if (name === 'clear_chart_drawings') {
        const scope = args.scope === 'all' ? 'all' : 'model';
        if (!clearModelDrawings && !clearAllDrawings) return receipt(false, 'clear_chart_drawings: no chart is attached to this session.');
        if (scope === 'all') clearAllDrawings?.(turn);
        else clearModelDrawings?.(turn);
        return receipt(true, scope === 'all'
            ? 'Cleared ALL drawings (the model\'s marks and the user\'s own shapes) from the chart.'
            : 'Cleared the model\'s own drawings from the chart (the user\'s shapes were kept).');
    }
    if (!addModelDrawings) return receipt(false, `${name}: no chart is attached to this session.`);
    // The chart hides anything outside its visible range, so the receipt must not say it can be seen.
    const vis = snap?.visibleRange ?? null;
    const inView = (p: number): boolean =>
        vis ? p >= vis.priceLow && p <= vis.priceHigh : true;
    /** Says nothing when the visible range is unknown. */
    const visibility = (drawings2: { points: { p: number }[] }[]): string => {
        if (!vis) return '';
        const off = drawings2.filter(d => !d.points.every(pt => inView(pt.p)));
        if (off.length === 0) return ' The user sees these now.';
        if (off.length === drawings2.length) {
            return ` WARNING: every price is OUTSIDE the visible range ${Math.round(vis.priceLow)}–${Math.round(vis.priceHigh)} — repaint() clips there, so the user will NOT see this until the chart is scrolled or zoomed out.`;
        }
        return ` WARNING: ${off.length} of ${drawings2.length} shapes fall outside the visible range ${Math.round(vis.priceLow)}–${Math.round(vis.priceHigh)} and will be clipped until the user scrolls or zooms out.`;
    };
    if (name === 'mark_trade_levels') {
        const { drawings, error } = drawingsFromLevelTool(args, {
            drawnPrice,
            symbol: turn.symbol,
            interval: turn.interval,
            existing: allDrawings,
        });
        if (error) return receipt(false, `mark_trade_levels rejected: ${error}`);
        addModelDrawings(drawings, turn);
        const listed = drawings.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label} ${d.points[0].p}`).join(', ');
        return receipt(true, `Marked on the chart: ${listed}.${visibility(drawings)}${canvasNote}`);
    }
    // The model names a detected pattern and the detector's own points place it, so no price is retyped.
    if (name === 'draw_detected') {
        const wanted = String(args.pattern ?? '').trim().toLowerCase();
        if (!wanted) return receipt(false, 'draw_detected rejected: "pattern" is required — name a structure from the packet geometry table.');
        let packet: HybridDataPacket | undefined;
        try {
            packet = await fetchHybridData(symbol);
        } catch (e) {
            return receipt(false, `draw_detected could not reach the detector: ${e instanceof Error ? e.message : 'fetch failed'}. Draw it by hand with draw_on_chart instead.`);
        }
        const perTf = packet?.chartPatterns ?? {};
        const available = Object.entries(perTf).flatMap(([tf, list]) =>
            (list ?? []).map(p => ({ tf, p }))
        );
        if (available.length === 0) {
            return receipt(false, 'draw_detected: the detector found no structures on this chart right now. Nothing to draw.');
        }
        const hit = available.find(({ p }) => p.name.toLowerCase() === wanted)
            ?? available.find(({ p }) => p.name.toLowerCase().includes(wanted));
        if (!hit) {
            const names = [...new Set(available.map(({ p }) => p.name))].join(', ');
            return receipt(false, `draw_detected: no structure named "${args.pattern}". The detector currently sees: ${names}.`);
        }
        const { drawings, error } = drawingsFromDetectedPattern(hit.p, {
            drawnPrice,
            symbol: turn.symbol,
            interval: hit.tf || turn.interval,
            existing: allDrawings,
        });
        if (error) return receipt(false, `draw_detected rejected: ${error}`);
        addModelDrawings(drawings, turn);
        const confirmed = hit.p.touches >= 3;
        return receipt(
            true,
            `Drew the detected ${hit.p.name} (${hit.tf}) at the measured anchors: ${drawings.map(x => x.points.map(pt => pt.p).join('→')).join(', ')}. `
            + `The market reached that line ${hit.p.touches} time${hit.p.touches === 1 ? '' : 's'} — ${confirmed ? 'confirmed' : 'NOT confirmed; treat it as an assumption, not a setup'}.`
            + `${visibility(drawings)}${canvasNote}`
        );
    }
    // The same idea for market tools: run the tool again and draw at the prices it returns.
    if (name === 'draw_tool_levels') {
        const { drawings: drawings2, error, tool: wantedTool } = await drawToolLevelsFromCall(args, {
            symbol: turn.symbol,
            interval: turn.interval,
            existing: allDrawings,
            visibleRange: snap?.visibleRange ?? null,
            lastBarTime: snap && snap.candles.length > 0 ? snap.candles[snap.candles.length - 1].time : undefined,
            drawnPrice,
        });
        if (error) return receipt(false, `draw_tool_levels rejected: ${error}`);
        addModelDrawings(drawings2, turn);
        const listed = drawings2.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label}${d.kind === 'rect' ? ' (zone)' : ''} @ ${d.points[0].p}`).join(', ');
        return receipt(true, `Drew ${wantedTool}'s computed levels at the tool's own prices: ${listed}.${visibility(drawings2)}${canvasNote}`);
    }
    // `draw_on_chart` counts bars back from the newest candle.
    const lastBarTime = snap && snap.candles.length > 0
        ? snap.candles[snap.candles.length - 1].time
        : Math.floor(Date.now() / 1000);
    const { drawings, error, note } = drawingFromChartTool(args, {
        lastBarTime,
        barSeconds: intervalSeconds(turn.interval as never),
        drawnPrice,
        klines: snap?.candles,
        symbol: turn.symbol,
        interval: turn.interval,
        existing: allDrawings,
    });
    if (error) return receipt(false, `draw_on_chart rejected: ${error}`);
    addModelDrawings(drawings, turn);
    const d = drawings[0];
    const described = describeDrawingsForModel([d]).split('\n').slice(1).join(' ').trim();
    return receipt(true, `Drew on the chart: ${described || d.kind}.${note || ''}${visibility([d])}${drawnLevelStanding(snap)}${canvasNote}`);
};
