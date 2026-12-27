/**
 * A call the model recorded with `emit_signal`. It shows only what was saved. `conviction` is the model's own 1 to 4, and not
 * a probability.
 */

import React, { useMemo, useState } from 'react';
import type { SignalRow, SignalRecord } from '../../types/signal';
import { readSignals } from '../../services/signals/signalLedger';
import { summariseSignals } from '../../services/signals/signalResolver';
import { scoreSignals } from '../../services/signals/signalAccuracy';
import { plannedRiskReward } from '../../utils/riskReward';
import { convictionLabel, type Conviction } from '../../utils/convictionScale';
import { fmtPrice } from '../../utils/formatters';
import { ageMinutes, floorAgoLabel } from '../../utils/relativeTime';
import { toneClass } from '../../utils/runStatus';
import type { ToolAction } from '../../types/message';

/** The tool's label does not hold the id, so it is read from the result. Without a result, the newest open signal for that
 *  coin and direction is used. */
export const signalIdFromActions = (actions: readonly ToolAction[] | undefined, resultText?: string): string | null => {
    if (resultText) {
        const m = resultText.match(/"id"\s*:\s*"([^"]{6,})"/);
        if (m) return m[1];
    }
    if (!actions) return null;
    const emit = actions.find(a => a.tool === 'emit_signal' && a.ok);
    if (!emit) return null;
    const label = emit.label ?? '';
    const m = label.match(/^(\S+)\s+(long|short)/i);
    if (!m) return null;
    const coin = m[1];
    const direction = m[2].toLowerCase();
    const rows = readSignals().filter(r => r.signal.coin === coin && r.signal.direction === direction);
    if (rows.length === 0) return null;
    // Newest first.
    return rows[0].signal.id;
};

export const signalRowById = (id: string): SignalRow | undefined =>
    readSignals().find(r => r.signal.id === id);

const PERSONA_LABEL: Record<Conviction, string> = {
    1: 'Low',
    2: 'Core',
    3: 'High',
    4: 'Conviction',
};

const shortId = (id: string): string => id.length > 8 ? id.slice(0, 8) : id;

const ago = (at: number): string => floorAgoLabel(ageMinutes(at));

const timeLeft = (expiresAt: number): string => {
    const left = expiresAt - Date.now();
    if (left <= 0) return 'expired';
    const h = Math.floor(left / 3_600_000);
    const min = Math.floor((left % 3_600_000) / 60_000);
    return h > 0 ? `${h}h ${min}m left` : `${min}m left`;
};

const EDGE_TONE: Record<string, string> = {
    won: toneClass('positive', 'dot'),
    lost: toneClass('negative', 'dot'),
    expired: 'bg-zinc-500',
    never_triggered: 'bg-zinc-600',
};

interface SignalCardProps {
    signal: SignalRecord;
    row?: SignalRow;
    onShowOnChart?: (signal: SignalRecord) => void;
    onLogPlan?: (signal: SignalRecord) => void;
}

export const SignalCard: React.FC<SignalCardProps> = ({ signal, row, onShowOnChart, onLogPlan }) => {
    const [copied, setCopied] = useState(false);
    const status = row?.status ?? 'open';
    const rr = plannedRiskReward({ entry: signal.entry, stopLoss: signal.stop, takeProfits: [signal.target] });
    const dirLabel = signal.direction === 'long' ? 'LONG' : 'SHORT';
    const conviction = signal.conviction as Conviction | undefined;
    const convLabel = conviction && conviction >= 1 && conviction <= 4
        ? convictionLabel(conviction)
        : null;

    const copyText = useMemo(() => {
        const lines = [
            `${dirLabel} ${signal.coin}`,
            `Entry ${fmtPrice(signal.entry)} · Stop ${fmtPrice(signal.stop)} · Target ${fmtPrice(signal.target)}`,
            `R:R ${rr > 0 ? rr.toFixed(2) : '—'} · Expires ${new Date(signal.expiresAt).toISOString()}`,
            signal.thesis,
        ];
        return lines.filter(Boolean).join('\n');
    }, [signal, rr, dirLabel]);

    return (
        <div className="motion-card-enter relative overflow-hidden rounded-card border border-hairline bg-white/[0.015]" data-testid="signal-card" data-status={status}>
            {/* Drawn once, when the status changes. */}
            {status !== 'open' && (
                <span key={status} aria-hidden="true" className={`signal-edge ${EDGE_TONE[status] ?? 'bg-zinc-500'}`} />
            )}
            <div className="flex items-center gap-2 px-3 pt-3">
                <span
                    className={`inline-flex items-center gap-1 rounded-control px-1.5 py-0.5 text-ui-dense font-bold ${signal.direction === 'long' ? `${toneClass('positive', 'surface')} ${toneClass('positive')}` : `${toneClass('negative', 'surface')} ${toneClass('negative')}`}`}
                    data-testid="signal-direction"
                >
                    <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                    {dirLabel}
                </span>
                <span className="text-ui-base font-semibold text-zinc-100">{signal.coin}</span>
                <span className="ml-auto flex items-center gap-2 text-ui-dense text-zinc-500">
                    <span className="font-figure tabular-nums" data-testid="signal-rr">R:R {rr > 0 ? rr.toFixed(2) : '—'}</span>
                    <span>{convLabel ? `${PERSONA_LABEL[conviction!] ?? convLabel}` : '—'}</span>
                </span>
            </div>

            <dl className="grid grid-cols-2 gap-x-3 gap-y-1 px-3 pt-2 text-ui-dense">
                <div className="flex items-baseline gap-1.5">
                    <dt className="text-zinc-500">Entry</dt>
                    <dd className="font-figure font-medium tabular-nums text-zinc-400" data-testid="signal-entry">{fmtPrice(signal.entry)}</dd>
                </div>
                <div className="flex items-baseline gap-1.5">
                    <dt className="text-zinc-500">Stop</dt>
                    <dd className={`font-figure font-medium tabular-nums ${toneClass('negative')}`} data-testid="signal-stop">{fmtPrice(signal.stop)}</dd>
                </div>
                <div className="flex items-baseline gap-1.5">
                    <dt className="text-zinc-500">Target</dt>
                    <dd className={`font-figure font-medium tabular-nums ${toneClass('positive')}`} data-testid="signal-target">{fmtPrice(signal.target)}</dd>
                </div>
                {/* Only when the record has one. */}
                {(signal as unknown as Record<string, unknown>).probability !== undefined && (
                    <div className="flex items-baseline gap-1.5" data-testid="signal-prob">
                        <dt className="text-zinc-500">Prob.</dt>
                        <dd className="font-figure tabular-nums text-zinc-300">{String((signal as unknown as Record<string, unknown>).probability)}</dd>
                    </div>
                )}
            </dl>

            <div className="px-3 pt-2 text-ui-dense leading-relaxed text-zinc-400" data-testid="signal-thesis">
                {signal.thesis}
            </div>

            <div className="px-3 pt-1 text-ui-xs text-zinc-500">
                <span className="mr-2" data-testid="signal-trigger">Trigger: {signal.trigger ?? `price reaches ${fmtPrice(signal.entry)}`}</span>
                <span>Invalidation: stop {fmtPrice(signal.stop)}</span>
            </div>

            <div className="flex items-center gap-1.5 px-3 py-2.5">
                {onShowOnChart && (
                    <button
                        type="button"
                        onClick={() => onShowOnChart(signal)}
                        className="rounded-control px-2 py-1 text-ui-dense font-medium text-zinc-300 transition-colors hover:bg-white/[0.06]"
                    >
                        Show on chart
                    </button>
                )}
                {onLogPlan && (
                    <button
                        type="button"
                        onClick={() => onLogPlan(signal)}
                        className="rounded-control px-2 py-1 text-ui-dense font-medium text-zinc-300 transition-colors hover:bg-white/[0.06]"
                    >
                        Log plan
                    </button>
                )}
                <button
                    type="button"
                    onClick={() => {
                        void navigator.clipboard?.writeText(copyText).catch(() => undefined);
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1200);
                    }}
                    className="rounded-control px-2 py-1 text-ui-dense font-medium text-zinc-300 transition-colors hover:bg-white/[0.06]"
                >
                    {copied ? 'Copied' : 'Copy'}
                </button>
            </div>

            <div className="border-t border-hairline px-3 py-1.5 font-figure text-ui-2xs text-zinc-600" data-testid="signal-meta">
                {shortId(signal.id)} · {ago(signal.emittedAt)} · {timeLeft(signal.expiresAt)} · {signal.coin} · <span key={status} className="motion-value inline-block">{status}</span>
            </div>
        </div>
    );
};

/** How often the calls were right, next to how often chance would be. */
export const DeskScorecard: React.FC<{ className?: string }> = ({ className }) => {
    const data = useMemo(() => {
        const rows = readSignals();
        if (rows.length === 0) return null;
        const summary = summariseSignals(rows);
        const scorecard = scoreSignals(rows);
        return { summary, scorecard, n: summary.won + summary.lost + summary.expired };
    }, []);
    if (!data) return null;
    const { summary, scorecard, n } = data;
    const hit = summary.hitRate !== null ? `${(summary.hitRate * 100).toFixed(0)}%` : '—';
    const base = summary.baseRate !== null ? `${(summary.baseRate * 100).toFixed(0)}%` : '—';
    return (
        <details className={`disclosure-smooth ${className ?? ''}`.trim()} data-testid="desk-scorecard">
            <summary className="cursor-pointer px-3 py-1.5 text-ui-dense text-zinc-500" data-testid="desk-scorecard-summary">
                Scorecard · {hit} vs {base} base (n={n}{scorecard.thin ? ', thin' : ''})
            </summary>
            <div className="disclosure-body px-3 pb-2 text-ui-dense leading-relaxed text-zinc-400">
                <span className="font-figure tabular-nums">
                    {summary.won}W / {summary.lost}L / {summary.expired} expired
                    {scorecard.hitCi ? ` · 95% CI ${(scorecard.hitCi.low * 100).toFixed(0)}–${(scorecard.hitCi.high * 100).toFixed(0)}%` : ''}
                    {summary.expectancyR !== null ? ` · expectancy ${summary.expectancyR.toFixed(2)}R` : ''}
                    {scorecard.slugging !== null ? ` · slugging ${scorecard.slugging.toFixed(2)}×` : ''}
                </span>
                {scorecard.thin && (
                    <span className="text-zinc-400"> — sample too small to read; not an edge.</span>
                )}
            </div>
        </details>
    );
};

export default React.memo(SignalCard);
