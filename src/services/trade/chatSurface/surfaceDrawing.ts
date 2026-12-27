/** Drawing on the chart from the Chat surface, which has no canvas of its own. */

import type { DeskToolCall, DeskToolResult } from '../../analysis/DeskToolsService';
import { drawingsControl } from '../drawingsControl';
import { drawingFromChartTool, drawingsFromLevelTool } from '../chartDrawings';
import { drawToolLevelsFromCall } from '../drawToolLevels';
import { intervalSeconds } from '../../../utils/chartIntervals';
import { fetchMarkIndex } from '../../analysis/MarketDataService';

/** Where a drawing lands. The dock's chart loads the same session and symbol. */
export interface ChatChartToolContext {
    sessionId?: string;
    symbol?: string | null;
    interval?: string;
}

/** Run a drawing tool from the Chat surface.
 *
 *  It writes to the store the dock's chart loads from and announces the change, so the drawing is there
 *  when the trader opens the chart. */
export const executeChatSurfaceChartTool = async (
    call: DeskToolCall,
    ctx: ChatChartToolContext,
): Promise<DeskToolResult> => {
    const sid = (ctx.sessionId ?? '').trim() || 'chat-surface';
    const symbol = String(ctx.symbol ?? 'BTCUSDT').trim().toUpperCase() || 'BTCUSDT';
    const interval = ctx.interval ?? '15m';
    const args = call.arguments ?? {};
    const receipt = (ok: boolean, content: string): DeskToolResult =>
        ({ toolCallId: call.id, name: call.name, ok, content });
    const bucket = drawingsControl('model', sid, symbol);
    const repaint = (): void => {
        // The Trade screen listens for this and reads the drawings again.
        if (typeof window !== 'undefined') window.dispatchEvent(new Event('august:agent-drawings-changed'));
    };
    if (call.name === 'clear_chart_drawings') {
        const scope = args.scope === 'all' ? 'all' : 'model';
        bucket.clear();
        if (scope === 'all') drawingsControl('user', sid, symbol).clear();
        repaint();
        return receipt(true, scope === 'all'
            ? `Cleared ALL stored drawings for ${symbol} in this session (the model's marks and the user's own shapes).`
            : `Cleared the model's own stored drawings for ${symbol} in this session (the user's shapes were kept).`);
    }
    const existing = bucket.list();
    // Without a live price the receipt says so. Never do percentages on zero.
    let drawnPrice: number | null = null;
    try {
        // Capped, so a slow price feed cannot stall the drawing.
        const mark = await Promise.race([
            fetchMarkIndex(symbol),
            new Promise<null>(resolve => { setTimeout(() => resolve(null), 1_500); }),
        ]);
        const p = Number((mark as unknown as { markPrice?: unknown } | null)?.markPrice);
        if (Number.isFinite(p) && p > 0) drawnPrice = p;
    } catch { /* offline: the receipt says the mark is unavailable */ }
    const lastBarTime = Math.floor(Date.now() / 1000);
    if (call.name === 'mark_trade_levels') {
        const { drawings, error } = drawingsFromLevelTool(args, { drawnPrice, symbol, interval, existing });
        if (error) return receipt(false, `mark_trade_levels rejected: ${error}`);
        bucket.add(drawings);
        repaint();
        const listed = drawings.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label} ${d.points[0].p}`).join(', ');
        return receipt(true, `Marked on the stored chart for ${symbol} (${interval}): ${listed}. The lines are on the chart as soon as you open it.`);
    }
    if (call.name === 'draw_tool_levels') {
        const { drawings, error, tool } = await drawToolLevelsFromCall(args, { symbol, interval, existing, lastBarTime, drawnPrice });
        if (error) return receipt(false, `draw_tool_levels rejected: ${error}`);
        bucket.add(drawings);
        repaint();
        const listed = drawings.map(d => `${d.shortId ? `${d.shortId} ` : ''}${d.label}${d.kind === 'rect' ? ' (zone)' : ''} @ ${d.points[0].p}`).join(', ');
        return receipt(true, `Drew ${tool}'s computed levels at the tool's own prices on the stored chart for ${symbol}: ${listed}.`);
    }
    // `draw_on_chart` counts bars back from now, because there are no candles here to count on.
    const { drawings, error, note } = drawingFromChartTool(args, {
        lastBarTime,
        barSeconds: intervalSeconds(interval as never),
        drawnPrice,
        symbol,
        interval,
        existing,
    });
    if (error) return receipt(false, `draw_on_chart rejected: ${error}`);
    bucket.add(drawings);
    repaint();
    const described = drawings
        .map(d => `${d.kind}${d.label ? ` "${d.label}"` : ''} @ ${d.points.map(p => p.p).join('→')}`)
        .join('; ');
    return receipt(true, `Drew on the stored chart for ${symbol} (${interval}): ${described}.${note ?? ''}`);
};
