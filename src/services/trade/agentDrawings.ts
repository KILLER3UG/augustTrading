/**
 * Clears away chart drawings that August made and no longer needs. The trader's own drawings are kept in a
 * separate list that this file never opens for writing. Every removal can be undone from the activity feed.
 */
import { appendAutonomyRecord } from './autonomyLedger';

/** Per coin. With more than this, the oldest go. */
const MAX_ACTIVE_AGENT_DRAWINGS = 8;
/** It is called on every price change, so it does its work at most this often per coin. */
const TIDY_INTERVAL_MS = 60_000;

const removeAgentDrawings = async (sessionId: string, symbol: string, ids: string[], summary: string): Promise<void> => {
    const { drawingsControl } = await import('./drawingsControl');
    const control = drawingsControl('model', sessionId, symbol);
    const before = control.list();
    control.remove(ids);
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('august:agent-drawings-changed', { detail: { sessionId, symbol } }));
    }
    appendAutonomyRecord({
        subsystem: 'chart',
        summary,
        undo: { kind: 'chart-restore', sessionId, symbol, drawings: before },
    });
};

const lastTidied = new Map<string, number>();

/** Removes August's drawings that are out of date, and the oldest ones over the limit. */
export const maintainAgentDrawings = async (
    sessionId: string,
    symbol: string,
    markPrice: number | null,
    now = Date.now(),
): Promise<void> => {
    if (now - (lastTidied.get(symbol) ?? 0) < TIDY_INTERVAL_MS) return;
    lastTidied.set(symbol, now);
    const [{ drawingsControl }, { isDrawingStale }] = await Promise.all([
        import('./drawingsControl'),
        import('./chartGeometry'),
    ]);
    const drawings = drawingsControl('model', sessionId, symbol).list().filter(d => d.origin === 'agent');
    const overLimit = new Set(drawings.slice(0, Math.max(0, drawings.length - MAX_ACTIVE_AGENT_DRAWINGS)));
    const stale = drawings.filter(d => isDrawingStale(d, markPrice, null, now));
    const extra = drawings.filter(d => overLimit.has(d) && !stale.includes(d));
    if (stale.length + extra.length === 0) return;
    const notes = [
        ...stale.map(d => `expired stale ${d.shortId ?? d.id} (${d.kind})`),
        ...extra.map(d => `expired ${d.shortId ?? d.id} (${d.kind}) over the ${MAX_ACTIVE_AGENT_DRAWINGS}-shape cap`),
    ];
    await removeAgentDrawings(
        sessionId,
        symbol,
        [...stale, ...extra].map(d => d.id),
        `Maintained AI drawings on ${symbol}: ${notes.join('; ')}.`,
    );
};

/** Removes one drawing by the name the model gave, for `reason`. False when August has no such drawing. */
export const removeAgentDrawing = async (
    sessionId: string,
    symbol: string,
    drawing: { id: string; name: string },
    reason: string,
): Promise<boolean> => {
    const { drawingsControl } = await import('./drawingsControl');
    const found = drawingsControl('model', sessionId, symbol).list()
        .find(d => d.id === drawing.id || d.shortId === drawing.name);
    if (!found) return false;
    await removeAgentDrawings(sessionId, symbol, [found.id],
        `Sentinel maintained chart on ${symbol}: removed ${found.shortId ?? found.id} (${found.kind}) — ${reason}`);
    return true;
};
