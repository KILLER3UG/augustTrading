/**
 * DiagnosticCards — monochrome inline receipts for `/context` and `/doctor`.
 *
 * Strictly adheres to the monochrome doctrine (`check:palette = 0`): matte
 * zinc surfaces, 1px low-contrast hairlines, and semantic emerald/rose status
 * indicators only.
 */

import React, { useState } from 'react';
import type { ContextDiagnosticSnapshot, DoctorDiagnosticSnapshot, DoctorStatus } from '../../../services/trade/diagnosticsCore';
import type { CompactReceiptSnapshot } from '../../../services/trade/compactCore';
import { TONE } from '../../../utils/runStatus';
import { formatCompactTokens } from '../../../utils/contextBucketsCore';
import SegmentedMeter from '../../shared/SegmentedMeter';

const STATUS_BADGE: Record<DoctorStatus, string> = {
    PASS: `${TONE.positive.border} ${TONE.positive.surface} ${TONE.positive.text}`,
    WARN: 'border-hairline bg-white/[0.06] text-zinc-200',
    FAIL: `${TONE.negative.strongBorder} ${TONE.negative.surface} ${TONE.negative.text}`,
};

export const ContextDiagnosticCard: React.FC<{ snapshot: ContextDiagnosticSnapshot }> = ({ snapshot }) => (
    <div
        className="motion-card-enter mt-1 rounded-lg border border-hairline bg-surface-panel/60 p-2.5"
        data-testid="context-diagnostic-card"
    >
        <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-control bg-white/[0.06] px-1.5 py-0.5 font-figure text-ui-xs font-bold first-letter:uppercase text-zinc-200">
                /context
            </span>
            <span className="font-figure text-ui-dense tabular-nums text-zinc-100">
                {snapshot.totalTokens.toLocaleString()} / {snapshot.windowTokens.toLocaleString()} tok ({snapshot.pctUsed}%)
            </span>
            <SegmentedMeter
                pct={snapshot.pctUsed}
                label={`Context window ${snapshot.pctUsed}% used`}
                rows={snapshot.breakdown.map(row => ({
                    id: row.key,
                    label: row.label,
                    valueText: `${row.tokens.toLocaleString()} (${row.pctOfWindow}%)`,
                    pct: row.pctOfWindow,
                }))}
                testId="context-segmented-meter"
            />
            <span className="ml-auto font-figure text-ui-2xs text-zinc-500">
                {snapshot.windowSource} window · {snapshot.tokensUntilAutoCompact.toLocaleString()} tok to 90% auto-compact
            </span>
        </div>

        <div className="mt-2 space-y-1 rounded-control border border-hairline bg-white/[0.02] p-2">
            {snapshot.breakdown.map(row => (
                <div key={row.key} className="flex items-center justify-between gap-3 text-ui-dense">
                    <span className="truncate text-zinc-400">{row.label}</span>
                    <span className="shrink-0 font-figure tabular-nums text-zinc-200">
                        {row.tokens.toLocaleString()} ({row.pctOfWindow}%)
                    </span>
                </div>
            ))}
        </div>
    </div>
);

export const DoctorDiagnosticCard: React.FC<{ snapshot: DoctorDiagnosticSnapshot }> = ({ snapshot }) => (
    <div
        className="motion-card-enter mt-1 rounded-lg border border-hairline bg-surface-panel/60 p-2.5"
        data-testid="doctor-diagnostic-card"
    >
        <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-control bg-white/[0.06] px-1.5 py-0.5 font-figure text-ui-xs font-bold first-letter:uppercase text-zinc-200">
                /doctor
            </span>
            <span className={`rounded-control border px-1.5 py-0.5 font-figure text-ui-2xs font-semibold first-letter:uppercase ${STATUS_BADGE[snapshot.overall]}`}>
                {snapshot.overall}
            </span>
            <span className="ml-auto font-figure text-ui-2xs text-zinc-500">
                6 subsystems checked · 0 LLM tokens
            </span>
        </div>

        <div className="mt-2 space-y-1.5 rounded-control border border-hairline bg-white/[0.02] p-2">
            {snapshot.checks.map(check => (
                <div key={check.id} data-testid={`doctor-check-${check.id}`} className="flex items-start gap-2 text-ui-dense">
                    <span className={`mt-0.5 shrink-0 rounded-control border px-1 py-0.2 font-figure text-ui-2xs font-semibold first-letter:uppercase ${STATUS_BADGE[check.status]}`}>
                        {check.status}
                    </span>
                    <div className="min-w-0 flex-1">
                        <div className="font-medium text-zinc-200">{check.label}</div>
                        <div className="font-figure text-ui-2xs leading-relaxed text-zinc-400">{check.summary}</div>
                    </div>
                </div>
            ))}
        </div>
    </div>
);

export const CompactReceiptCard: React.FC<{
    snapshot: CompactReceiptSnapshot;
    canUndo?: boolean;
    onUndo?: () => void;
    running?: boolean;
}> = ({ snapshot, canUndo = false, onUndo, running = false }) => {
    const [expanded, setExpanded] = useState(false);

    // Quiet click-to-inspect hairline divider when compaction succeeded (OpenCode style);
    // failed / no-op compactions remain explicit so nothing is hidden silently.
    if (snapshot.compacted) {
        const summaryLabel = running
            ? 'Compacting…'
            : `Compacted · ${formatCompactTokens(snapshot.beforeTokens)} → ${formatCompactTokens(snapshot.afterTokens)} (−${snapshot.savedPct}%)`;
        return (
            <div className="motion-card-enter my-2" data-testid="compact-receipt-card">
                <div className="flex items-center gap-2">
                    <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
                    <button
                        type="button"
                        onClick={() => setExpanded(v => !v)}
                        aria-expanded={expanded}
                        className={`flex h-6 min-w-6 items-center gap-1.5 rounded-badge px-2 font-figure text-ui-2xs tabular-nums text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-200 ${running ? 'motion-tool-shimmer' : ''}`}
                    >
                        <span>{summaryLabel}</span>
                    </button>
                    {canUndo && onUndo && (
                        <button
                            type="button"
                            data-testid="compact-undo-btn"
                            onClick={onUndo}
                            className="h-6 min-w-6 rounded-control border border-hairline bg-surface-panel/50 px-2 font-figure text-ui-2xs text-zinc-300 transition-colors hover:border-line hover:bg-zinc-800 hover:text-zinc-100"
                        >
                            Undo
                        </button>
                    )}
                    <span className="h-px flex-1 bg-hairline" aria-hidden="true" />
                </div>
                {expanded && (
                    <div className="mt-1.5 rounded-lg border border-hairline bg-surface-panel/50 px-3 py-2 font-figure text-ui-2xs text-zinc-400">
                        <p className="tabular-nums text-zinc-300">
                            Compacted {snapshot.compactedCount} older entries · {snapshot.beforeTokens.toLocaleString()} → {snapshot.afterTokens.toLocaleString()} tokens (−{snapshot.savedPct}%)
                        </p>
                        <p className="mt-0.5 text-zinc-500">
                            {snapshot.focus ? `Focus: ${snapshot.focus} · ` : ''}Kept {snapshot.keptCount} recent entries verbatim
                        </p>
                    </div>
                )}
            </div>
        );
    }

    return (
        <div
            className="motion-card-enter mt-1 rounded-lg border border-hairline bg-surface-panel/60 p-2.5"
            data-testid="compact-receipt-card"
        >
            <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-control bg-white/[0.06] px-1.5 py-0.5 font-figure text-ui-xs font-bold first-letter:uppercase text-zinc-200">
                    /compact
                </span>
                <span className="font-figure text-ui-dense tabular-nums text-zinc-100">
                    {snapshot.reason ?? 'Nothing older to compact'} · {snapshot.beforeTokens.toLocaleString()} tokens
                </span>
            </div>
        </div>
    );
};
