/**
 * The desk's own calls and how they did against the prices. One row per call with the numbers that grade it; a row opens
 * to the thesis, the evidence and the checks. Some checks only record what they would have done, and are called "shadow".
 */

import React, { useMemo } from 'react';
import { exportTrajectoryJsonl } from '../../services/learning/trainingData/signalTrajectories';
import type { SignalRefusalRow } from '../../services/signals/signalLedger';
import { summariseSignals } from '../../services/signals/signalSummary';
import type { SignalRow } from '../../types/signal';
import type { TrackedPosition } from '../../types/tracking';
import { getActiveUsername } from '../../utils/activeUser';
import { askDeskDraft } from '../../utils/askDesk';
import { FEE_TAKER_BPS } from '../../utils/netRiskReward';
import { RefreshIcon } from '../shared/Icons';
import { SignalStats } from './signals/SignalStats';
import { SignalTableRow } from './signals/SignalTableRow';
import { useSignals } from './signals/useSignals';

const ROUND_TRIP_COST_PCT = ((FEE_TAKER_BPS * 2) / 100).toFixed(2);

const gradedRefusals = (refusals: SignalRefusalRow[]): string => {
    const graded = refusals.filter(r => r.resolution);
    if (graded.length === 0) return ' — none graded yet.';
    const wins = graded.filter(r => r.resolution?.outcome === 'would_win').length;
    const losses = graded.filter(r => r.resolution?.outcome === 'would_lose').length;
    const netR = graded.reduce((sum, r) => sum + (r.resolution?.outcomeR ?? 0), 0);
    return ` — ${graded.length} graded: ${wins} would-win, ${losses} would-lose`
        + ` (net ${netR.toFixed(2)}R the rules kept off the ledger).`;
};

const SignalFeed: React.FC<{ user?: string }> = ({ user }) => {
    const activeUser = user ?? getActiveUsername();
    const { rows, refusals, trackedBySignal, trackedError, settling, note, setNote, settleNow } = useSignals(activeUser);
    const summary = useMemo(() => summariseSignals(rows), [rows]);

    const exportTrajectories = async (): Promise<void> => {
        try {
            const { jsonl, count } = await exportTrajectoryJsonl({ user: activeUser });
            const filename = `august-trajectory-${new Date().toISOString().slice(0, 10)}.jsonl`;
            void import('../../services/infrastructure/ExportService').then(m => m.exportTextAsFile(jsonl, filename));
            setNote(count > 0
                ? `Exported ${count} trajectory record${count === 1 ? '' : 's'} (JSONL).`
                : 'No resolved signals to export yet.');
        } catch (e) {
            setNote(`Trajectory export failed: ${e instanceof Error ? e.message : String(e)}`);
        }
    };

    return (
        <div className="h-full overflow-y-auto" data-testid="signal-feed">
            <div className="space-y-6 p-6 sm:p-8">
                <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 max-w-2xl">
                        <p className="mb-1.5 text-ui-2xs font-semibold text-zinc-500">Desk signals</p>
                        <p className="text-ui-caption leading-relaxed text-zinc-500">
                            The desk's own calls — a direction, three prices and an expiry — recorded when it emits one and settled later
                            against the tape. These are not your trades and nothing here places an order.
                        </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                        <button
                            type="button"
                            data-testid="trajectory-export"
                            onClick={() => void exportTrajectories()}
                            disabled={summary.emitted === 0}
                            className="inline-flex items-center rounded-control px-2.5 py-1.5 text-ui-xs font-semibold text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                            title="Export the decision+outcome corpus as JSONL (known-at-decision-time strictly isolated from outcomes)"
                        >
                            Export trajectory
                        </button>
                        <button
                            type="button"
                            onClick={settleNow}
                            disabled={settling}
                            className="inline-flex items-center gap-1.5 rounded-control px-2.5 py-1.5 text-ui-xs font-semibold text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                            title="Re-check open signals against the tape"
                        >
                            <RefreshIcon className={`h-3.5 w-3.5 ${settling ? 'animate-spin' : ''}`} aria-hidden="true" />
                            {settling ? 'Settling…' : 'Settle now'}
                        </button>
                    </div>
                </div>

                {summary.emitted > 0 && <SignalStats rows={rows} summary={summary} />}

                {note && <p className="text-ui-dense text-zinc-500" data-testid="signal-note">{note}</p>}
                {refusals.length > 0 && (
                    <p className="text-ui-dense text-zinc-500" data-testid="signal-refusals">
                        {refusals.length} blocked emission{refusals.length === 1 ? '' : 's'} by the stop-digging protections
                        {gradedRefusals(refusals)}
                    </p>
                )}
                {settling && <p className="text-ui-dense text-zinc-500">Reading closed OKX candles (Binance cross-check)…</p>}
                {trackedError && (
                    <p className="text-ui-dense text-zinc-300/80">Tracker state could not be read: {trackedError}. Settlement is unaffected.</p>
                )}

                {rows.length === 0 ? <NoSignals /> : <SignalTable rows={rows} tracked={trackedBySignal} />}

                <p className="text-ui-2xs leading-relaxed text-zinc-600">
                    Settlement: closed OKX 5m candles, Binance cross-check on the bars that decided the call, 1m drill-down only for a
                    bar that contains both levels. Costs charged in R: {ROUND_TRIP_COST_PCT}% round trip (taker fee; slippage not modeled). The base rate
                    is the SAME levels entered at every bar of the same tape — a hit rate means nothing without it. A signal whose tape is
                    unavailable stays open; it is never read as &quot;no entry&quot;.
                </p>
            </div>
        </div>
    );
};

const NoSignals: React.FC = () => (
    <div data-testid="signal-feed-empty">
        <p className="text-ui-sm text-zinc-200">No signals yet.</p>
        <p className="mt-2 max-w-2xl text-ui-caption leading-relaxed text-zinc-500">
            A signal is emitted by the desk when it calls <code className="font-mono text-ui-dense text-zinc-400">emit_signal</code> —
            a direction, entry, stop, target and expiry it is willing to be graded on. Every one is settled on closed
            5-minute candles after expiry, with a stop-first rule when a bar contains both levels.
        </p>
        <button
            type="button"
            data-testid="signal-feed-empty-ask"
            onClick={() => askDeskDraft('Scan BTC and ETH and emit a signal if one is clean.')}
            className="mt-3 inline-flex h-8 items-center rounded-control border border-hairline px-3 text-ui-sm text-zinc-200 transition-colors hover:bg-zinc-800"
        >
            Ask August for a setup
        </button>
    </div>
);

const SignalTable: React.FC<{ rows: SignalRow[]; tracked: Record<string, TrackedPosition> }> = ({ rows, tracked }) => (
    <div className="overflow-x-auto">
        <table data-testid="signal-table" className="w-full min-w-[820px] border-collapse text-left">
            <thead>
                <tr className="border-b border-hairline text-ui-2xs first-letter:uppercase text-zinc-500">
                    <th scope="col" className="py-2 pr-4 font-medium">Signal</th>
                    <th scope="col" className="py-2 px-3 font-medium">Status</th>
                    <th scope="col" className="py-2 px-3 text-right font-medium">Entry</th>
                    <th scope="col" className="py-2 px-3 text-right font-medium">Stop</th>
                    <th scope="col" className="py-2 px-3 text-right font-medium">Target</th>
                    <th scope="col" className="py-2 px-3 text-right font-medium">Outcome</th>
                    <th scope="col" className="py-2 px-3 font-medium">Same-levels base</th>
                    <th scope="col" className="py-2 pl-3 font-medium">Emitted</th>
                    <th scope="col" className="w-8 py-2"><span className="sr-only">Details</span></th>
                </tr>
            </thead>
            <tbody>
                {rows.map(row => (
                    <SignalTableRow
                        key={row.signal.id}
                        row={row}
                        tracked={tracked[row.signal.id]}
                    />
                ))}
            </tbody>
        </table>
    </div>
);

export default React.memo(SignalFeed);
