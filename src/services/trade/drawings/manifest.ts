/** The short text about the chart that the model gets with each question. */

import { priceDecimals } from '../../../utils/formatters';
import { phtStamp } from '../../../utils/timezone';
import type { DrawingEvaluatedAtNow } from './evaluate';
import type { EvalCandle, PriceScaleMode } from './projection';

export interface Tier0ManifestInput {
    symbol: string;
    interval: string;
    priceScaleMode: PriceScaleMode;
    revision: string;
    capturedAtMs: number;
    liveMark: number | null;
    formingCandle: EvalCandle | null;
    lastClosedBar: EvalCandle | null;
    atr14: number | null;
    activeStudies: Record<string, number>;
    visibleRange?: {
        priceLow: number;
        priceHigh: number;
        timeLow: number;
        timeHigh: number;
        barsLoaded: number;
        barsVisible: number;
    } | null;
    levels?: ReadonlyArray<{ label: string; price: number }>;
    evaluatedDrawings: ReadonlyArray<DrawingEvaluatedAtNow>;
    plansDescription?: string;
    sessionPlanBlock?: string;
    activeRulesBlock?: string;
    postMortemBrief?: string;
    indexDeltaNote?: string;
    nowMs?: number;
}

const fmtPx = (v: number): string => {
    if (!Number.isFinite(v)) return '—';
    return v.toFixed(Math.abs(v) >= 1000 ? 1 : priceDecimals(v));
};

const formatEvalLine = (ev: DrawingEvaluatedAtNow): string => {
    const tfTag = ev.createdOnTf ? ` [${ev.createdOnTf}]` : '';
    const lbl = ev.label ? ` "${ev.label}"` : '';
    const proj = ev.bounds && (ev.kind === 'rect' || ev.kind === 'channel')
        ? `${fmtPx(ev.bounds.lower)}–${fmtPx(ev.bounds.upper)}`
        : (ev.projectedPrice !== null ? fmtPx(ev.projectedPrice) : '—');
    const dist = ev.distanceAtr !== null
        ? `${ev.distanceAtr.toFixed(2)} ATR`
        : (ev.distanceBps !== null ? `${ev.distanceBps > 0 ? '+' : ''}${ev.distanceBps.toFixed(0)} bps` : '');
    const parts = [
        `${ev.shortId} ${ev.kind}${tfTag}${lbl} @ now ${proj}`,
        ev.sideRelativeToMark !== 'unknown' ? `${ev.sideRelativeToMark} mark${dist ? ` (${dist})` : ''}` : '',
        ev.touchesCount > 0 ? `${ev.touchesCount} touch${ev.touchesCount === 1 ? '' : 'es'}` : '',
        ev.stale ? 'STALE' : '',
    ].filter(Boolean);
    if (ev.positionMetrics) {
        const pm = ev.positionMetrics;
        parts.push(`Entry ${fmtPx(pm.entry)} / SL ${fmtPx(pm.stopLoss)} / TP ${fmtPx(pm.takeProfit)} (${pm.formattedRR})`);
    }
    if (ev.fibLevels && ev.fibLevels.length > 0) {
        const keyFibs = ev.fibLevels
            .filter(f => f.ratio === 0.382 || f.ratio === 0.5 || f.ratio === 0.618 || f.ratio === 0.705 || f.ratio === 0.786)
            .map(f => `${(f.ratio * 100).toFixed(1)}%=${fmtPx(f.price)}`)
            .join(', ');
        if (keyFibs) parts.push(`fibs(${keyFibs})`);
    }
    return `- ${parts.join(' · ')}`;
};

/**
 * The text goes with the newest question and never into the system prompt, because it changes all the time and would
 * spoil the provider's cache.
 */
export const formatTier0ChartManifest = (input: Tier0ManifestInput): string => {
    const nowMs = input.nowMs ?? Date.now();
    const ageSec = Math.max(0, Math.floor((nowMs - input.capturedAtMs) / 1000));
    const ageLabel = ageSec < 60
        ? `${ageSec}s old`
        : `${Math.floor(ageSec / 60)}m ${ageSec % 60}s old`;

    const lines: string[] = [
        `[CHART MANIFEST — ${input.symbol} · ${input.interval} · scale ${input.priceScaleMode} · ${input.revision} · ${phtStamp(input.capturedAtMs)} PHT (${ageLabel})]`,
    ];

    const markBits: string[] = [];
    markBits.push(`Live mark: ${input.liveMark !== null ? fmtPx(input.liveMark) : 'unavailable'}`);
    if (input.atr14 !== null && input.atr14 > 0) markBits.push(`ATR(14): ${fmtPx(input.atr14)}`);
    if (input.visibleRange) {
        markBits.push(`Visible: ${fmtPx(input.visibleRange.priceLow)}–${fmtPx(input.visibleRange.priceHigh)} (${input.visibleRange.barsVisible}/${input.visibleRange.barsLoaded} bars)`);
    }
    lines.push(markBits.join(' · '));

    if (input.formingCandle) {
        const c = input.formingCandle;
        lines.push(`Forming ${input.interval} bar (${phtStamp(c.time * 1000)}): O ${fmtPx(c.open)} H ${fmtPx(c.high)} L ${fmtPx(c.low)} C ${fmtPx(c.close)}`);
    }
    if (input.lastClosedBar) {
        const c = input.lastClosedBar;
        lines.push(`Last closed ${input.interval} bar (${phtStamp(c.time * 1000)}): O ${fmtPx(c.open)} H ${fmtPx(c.high)} L ${fmtPx(c.low)} C ${fmtPx(c.close)}`);
    }

    const studyEntries = Object.entries(input.activeStudies).filter(([, v]) => Number.isFinite(v));
    if (studyEntries.length > 0) {
        lines.push(`Active studies: ${studyEntries.map(([k, v]) => `${k} ${fmtPx(v)}`).join(' · ')}`);
    }

    if (input.levels && input.levels.length > 0) {
        lines.push(`Verdict levels: ${input.levels.map(l => `${l.label} ${fmtPx(l.price)}`).join(' · ')}`);
    }

    const userDrawings = input.evaluatedDrawings.filter(d => d.origin === 'user');
    const agentDrawings = input.evaluatedDrawings.filter(d => d.origin === 'agent');
    if (userDrawings.length > 0) {
        lines.push(`User drawings (${userDrawings.length} — evaluate critically; verify against structure/ATR):`);
        for (const d of userDrawings) lines.push(formatEvalLine(d));
    }
    if (agentDrawings.length > 0) {
        lines.push(`AI drawings (${agentDrawings.length}):`);
        for (const d of agentDrawings) lines.push(formatEvalLine(d));
    }
    if (userDrawings.length === 0 && agentDrawings.length === 0) {
        lines.push('Drawings: none on this timeframe.');
    }

    if (input.plansDescription?.trim()) lines.push(input.plansDescription.trim());
    if (input.sessionPlanBlock?.trim()) lines.push(input.sessionPlanBlock.trim());
    if (input.activeRulesBlock?.trim()) lines.push(input.activeRulesBlock.trim());
    if (input.postMortemBrief?.trim()) lines.push(input.postMortemBrief.trim());
    if (input.indexDeltaNote?.trim()) lines.push(input.indexDeltaNote.trim());

    lines.push(`Call get_chart_view(if_revision: "${input.revision}") for full candles/book if needed, or get_market_packet / get_all_timeframes for full MTF + derivatives. Do not echo this manifest block verbatim in your answer.`);
    return lines.join('\n');
};
