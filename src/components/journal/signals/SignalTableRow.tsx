import React, { useState } from 'react';
import type { SignalRow, SignalStatus } from '../../../types/signal';
import type { TrackedPosition } from '../../../types/tracking';
import { toneClass } from '../../../utils/runStatus';
import { phtStamp } from '../../../utils/timezone';
import { signedR, trackedPrice, TRACKED_STATUS_WORD } from '../../../utils/trackingLabels';
import { ChevronDownIcon } from '../../shared/Icons';
import { SignalDetails } from './SignalDetails';
import { pct, venueLabel } from './signalText';

const STATUS_WORD: Record<SignalStatus, string> = {
    open: 'open',
    won: 'won',
    lost: 'lost',
    expired: 'expired',
    never_triggered: 'no entry',
};

const statusClass = (status: SignalStatus): string =>
    status === 'won' ? toneClass('positive')
        : status === 'lost' ? toneClass('negative')
            : status === 'expired' ? 'text-zinc-400'
                : status === 'never_triggered' ? 'text-zinc-500'
                    : 'text-zinc-300';

const trackedShort = (position: TrackedPosition): string => {
    if (position.status === 'closed' && position.exit?.netR !== null && position.exit?.netR !== undefined) {
        return `tracked · ${signedR(position.exit.netR)} net`;
    }
    return `tracked · ${TRACKED_STATUS_WORD[position.status]}`;
};

/** One call with its result. A click on the arrow shows the details below it. */
export const SignalTableRow: React.FC<{ row: SignalRow; tracked?: TrackedPosition }> = ({ row, tracked }) => {
    const [open, setOpen] = useState(false);
    const s = row.signal;
    const resolution = row.resolution;
    const detailId = `signal-detail-${s.id}`;

    return (
        <>
            <tr
                className="border-b border-hairline align-top transition-colors hover:bg-white/[0.02]"
                data-testid="signal-card"
                data-signal-id={s.id}
                data-status={row.status}
            >
                <td className="py-3 pr-4">
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="text-ui-sm font-semibold text-zinc-100">{s.coin}</span>
                        <span className={`text-ui-2xs font-bold first-letter:uppercase ${s.direction === 'long' ? toneClass('positive') : toneClass('negative')}`}>
                            {s.direction}
                        </span>
                        {tracked && <span className="text-ui-2xs text-zinc-500">tracked</span>}
                    </div>
                    <p className="mt-0.5 max-w-[26rem] truncate text-ui-2xs text-zinc-500" title={s.thesis}>{s.thesis}</p>
                </td>
                <td className="py-3 px-3">
                    <span className={`text-ui-2xs font-bold first-letter:uppercase ${statusClass(row.status)}`}>
                        {STATUS_WORD[row.status]}
                    </span>
                    {resolution?.ambiguous && (
                        <span className="mt-0.5 block text-ui-2xs text-zinc-400">ambiguous</span>
                    )}
                    {tracked && (
                        <span className="mt-0.5 block text-ui-2xs text-zinc-600">{trackedShort(tracked)}</span>
                    )}
                </td>
                <td className="py-3 px-3 text-right font-figure text-ui-dense tabular-nums text-zinc-300">{trackedPrice(s.entry)}</td>
                <td className="py-3 px-3 text-right font-figure text-ui-dense tabular-nums text-zinc-300">{trackedPrice(s.stop)}</td>
                <td className="py-3 px-3 text-right font-figure text-ui-dense tabular-nums text-zinc-300">{trackedPrice(s.target)}</td>
                <td className="py-3 px-3 text-right">
                    {resolution && row.status !== 'never_triggered' ? (
                        <>
                            <span className={`font-figure text-ui-dense font-semibold tabular-nums ${resolution.outcomeR >= 0 ? toneClass('positive') : toneClass('negative')}`}>
                                {signedR(resolution.outcomeR)}
                            </span>
                            <span className="mt-0.5 block text-ui-2xs text-zinc-500">{venueLabel(row)}</span>
                        </>
                    ) : (
                        <>
                            <span className="font-figure text-ui-dense text-zinc-600">—</span>
                            <span className="mt-0.5 block text-ui-2xs text-zinc-600">
                                {row.status === 'never_triggered' ? 'no fill' : 'not settled'}
                            </span>
                        </>
                    )}
                </td>
                <td className="py-3 px-3">
                    {resolution?.base ? (
                        <>
                            <span className="font-figure text-ui-dense tabular-nums text-zinc-300">{pct(resolution.base.hitRate)}</span>
                            <span className="mt-0.5 block text-ui-2xs text-zinc-600">N={resolution.base.samples}</span>
                        </>
                    ) : <span className="text-ui-dense text-zinc-600">—</span>}
                </td>
                <td className="py-3 pl-3">
                    <span className="block font-figure text-ui-2xs tabular-nums text-zinc-500">{phtStamp(s.emittedAt)}</span>
                    {row.status === 'open' && (
                        <span className="mt-0.5 block text-ui-2xs text-zinc-600">expires {phtStamp(s.expiresAt)}</span>
                    )}
                </td>
                <td className="py-3 pl-2 text-right">
                    <button
                        type="button"
                        data-testid={`signal-expand-${s.id}`}
                        aria-expanded={open}
                        aria-controls={detailId}
                        aria-label={`${open ? 'Hide' : 'Show'} details for ${s.coin} ${s.direction}`}
                        onClick={() => setOpen(v => !v)}
                        className="rounded-control p-1 text-zinc-600 transition-colors hover:bg-white/[0.06] hover:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                        <ChevronDownIcon className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
                    </button>
                </td>
            </tr>
            {open && (
                <tr className="border-b border-hairline" id={detailId} data-testid={detailId}>
                    <td colSpan={9} className="bg-white/[0.015] px-4 py-5">
                        <SignalDetails row={row} tracked={tracked} />
                    </td>
                </tr>
            )}
        </>
    );
};
