import React from 'react';
import type { SignalRow } from '../../../types/signal';
import type { TrackedPosition } from '../../../types/tracking';
import { phtStamp } from '../../../utils/timezone';
import { excursionR, signedR, trackedPrice, TRACKED_STATUS_WORD } from '../../../utils/trackingLabels';
import { bars, venueLabel } from './signalText';

const DetailKV: React.FC<{ label: string; value: string }> = ({ label, value }) => (
    <div className="min-w-0">
        <div className="text-ui-2xs first-letter:uppercase text-zinc-600">{label}</div>
        <div className="mt-0.5 truncate font-figure text-ui-dense tabular-nums text-zinc-300" title={value}>{value}</div>
    </div>
);

/** What a call was based on, how it was graded, and what the checks and the tracker say about it. */
export const SignalDetails: React.FC<{ row: SignalRow; tracked?: TrackedPosition }> = ({ row, tracked }) => {
    const { signal: s, resolution } = row;
    const risk = Math.abs(s.entry - s.stop);
    const rr = risk > 0 ? Math.abs(s.target - s.entry) / risk : 0;
    return (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
            <Reasons signal={s} />

            <div className="space-y-3">
                <div className="grid grid-cols-2 gap-3">
                    <DetailKV label="Planned" value={`${rr.toFixed(2)}R`} />
                    <DetailKV label="Expires" value={phtStamp(s.expiresAt)} />
                    <DetailKV label="Trigger" value={s.trigger ?? `price reaches ${trackedPrice(s.entry)}`} />
                    {resolution && <DetailKV label="Fill" value={resolution.triggeredAt !== undefined ? phtStamp(resolution.triggeredAt) : 'recorded'} />}
                    {resolution && <DetailKV label="Read" value={resolution.path === '1m' ? '1m drill-down' : bars(resolution.usedBarTimes.length)} />}
                </div>

                {resolution && <Result row={row} resolution={resolution} />}
                <ShadowChecks row={row} />
                {tracked ? <TrackerState tracked={tracked} /> : (
                    <p className="border-t border-hairline pt-3 text-ui-2xs text-zinc-600">
                        Not tracked — the ledger is this call's record. The tracker adopts signals emitted in the last 24 hours.
                    </p>
                )}
            </div>
        </div>
    );
};

const Reasons: React.FC<{ signal: SignalRow['signal'] }> = ({ signal: s }) => (
    <div className="min-w-0 space-y-4">
        <div>
            <p className="text-ui-2xs text-zinc-500">Thesis</p>
            <p className="mt-1 text-ui-dense leading-relaxed text-zinc-300">{s.thesis}</p>
        </div>
        <div>
            <p className="text-ui-2xs text-zinc-500">Evidence</p>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
                {s.evidenceRefs.length > 0 ? s.evidenceRefs.map((ref, i) => (
                    <span key={`${ref}-${i}`} className="rounded-control border border-hairline px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-400">
                        {ref}
                    </span>
                )) : (
                    <span className="text-ui-2xs text-zinc-600">No evidence refs were recorded.</span>
                )}
            </div>
        </div>
        <p className="font-figure text-ui-2xs leading-relaxed text-zinc-600">
            {[s.provider, s.model].filter(x => x && x !== 'unknown').join(' · ') || 'model unrecorded'}
            {' · '}tape hash {s.dataHash}
            {s.promptVersion ? ` · ${s.promptVersion}` : ''}
        </p>
    </div>
);

const Result: React.FC<{ row: SignalRow; resolution: NonNullable<SignalRow['resolution']> }> = ({ row, resolution }) => (
    <div className="border-t border-hairline pt-3 text-ui-2xs leading-relaxed text-zinc-500">
        <p className="font-figure text-ui-dense text-zinc-300">
            gross {signedR(resolution.grossR)} · cost {resolution.feeR.toFixed(2)}R · net {signedR(resolution.outcomeR)}
        </p>
        <p className="mt-1">
            {resolution.exitPrice !== undefined ? `exit ${trackedPrice(resolution.exitPrice)}` : 'no exit fill'}
            {resolution.exitAt !== undefined ? ` at ${phtStamp(resolution.exitAt)}` : ''}
            {' · '}{venueLabel(row)}
        </p>
        {resolution.primarySource === 'binance' && (
            <p className="mt-1 text-zinc-400">Graded on Binance prices alone; no second venue saw this resolution.</p>
        )}
        {resolution.ambiguous && (
            <p className="mt-1 text-zinc-400">Both levels sat in one bar and no 1m series could order them — settled stop-first.</p>
        )}
    </div>
);

/** The checks that only record what they would have done. */
const ShadowChecks: React.FC<{ row: SignalRow }> = ({ row: { gate, grounding } }) => (
    <>
        {grounding && (
            <p className={`text-ui-2xs ${grounding.verdict === 'missing' ? 'text-zinc-300/80' : 'text-zinc-500'}`}>
                Evidence shadow: {grounding.verdict}
                {grounding.missing.length > 0 ? ` — ${grounding.missing.join(', ')}` : ''}
            </p>
        )}
        {gate && (
            <p className={`text-ui-2xs ${gate.status === 'refused' ? 'text-zinc-300/80' : 'text-zinc-500'}`}>
                Gate shadow: {gate.status}
                {typeof gate.confidenceCap === 'number' ? ` · cap ${(gate.confidenceCap * 100).toFixed(0)}%` : ''}
                {gate.reason ? ` · ${gate.reason}` : ''}
            </p>
        )}
        <p className="text-ui-2xs text-zinc-600">
            Shadow checks record what a gate would have done. They never blocked this call.
        </p>
    </>
);

const TrackerState: React.FC<{ tracked: TrackedPosition }> = ({ tracked }) => (
    <div className="border-t border-hairline pt-3 text-ui-2xs leading-relaxed text-zinc-500" data-testid="signal-tracked-state">
        <p className="text-ui-2xs text-zinc-600">Tracker</p>
        <p className="mt-1 text-ui-dense text-zinc-300">
            {TRACKED_STATUS_WORD[tracked.status]} · {bars(tracked.barsRead)}
            {' · '}MFE {excursionR(tracked.mfeR)} · MAE {excursionR(tracked.maeR)}
        </p>
        {tracked.exit && (
            <p className="mt-1">
                Exit {tracked.exit.reason} at {trackedPrice(tracked.exit.price)}
                {tracked.exit.netR !== null ? ` · ${signedR(tracked.exit.netR)} net after ${tracked.exit.costR !== null ? `${tracked.exit.costR.toFixed(2)}R cost` : 'an unmeasured cost'}` : ''}
            </p>
        )}
        {tracked.gaps.length > 0 && (
            <p className="mt-1 text-zinc-300/80">{tracked.gaps.length} missing closed bar{tracked.gaps.length === 1 ? '' : 's'} inside the tracked window.</p>
        )}
    </div>
);
