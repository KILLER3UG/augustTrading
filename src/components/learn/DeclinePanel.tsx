/**
 * The setups August decided not to trade. Only to read. Shows nothing when there are none, and says so when the list
 * can't be read.
 */
import React, { useEffect, useState } from 'react';
import { AlertTriangle, Ban, History } from '../shared/Icons';
import {
    tryListDeclines,
    MAX_DECLINES,
    type DeclineReadResult,
    type DeclineRecord,
} from '../../services/trade/declineLog';
import { toneClass, TONE } from '../../utils/runStatus';

/** Nothing reports a new entry, so it looks again every 2 seconds; the list is small. */
const REFRESH_MS = 2000;

/** Only the newest. All of them are in a backup. */
const VISIBLE_DECLINES = 10;

const DIRECTION_LABEL: Record<DeclineRecord['direction'], string> = {
    Long: 'long',
    Short: 'short',
    Neutral: 'neutral',
};

const formatTime = (iso: string): string => {
    const at = new Date(iso);
    return Number.isNaN(at.getTime()) ? iso : at.toLocaleString();
};

const DeclineRow: React.FC<{ record: DeclineRecord }> = ({ record }) => (
    <li className="flex items-start gap-2">
        <span className="w-14 shrink-0 font-figure text-ui-sm font-semibold text-zinc-300/90">
            {record.symbol}
        </span>
        <span className="min-w-0 flex-1">
            <span className="block break-words text-ui-dense text-zinc-300">{record.reason}</span>
            <span className="mt-0.5 block text-ui-2xs text-zinc-500">
                {DIRECTION_LABEL[record.direction]}
                {record.entry !== undefined ? ` · entry ${record.entry}` : ''}
                {record.stopLoss !== undefined ? ` · stop ${record.stopLoss}` : ''}
                {record.source === 'automation' ? ' · automation (historical)' : ''}
                {' · '}
                {formatTime(record.createdAt)}
            </span>
        </span>
    </li>
);

const DeclinePanel: React.FC = () => {
    const [read, setRead] = useState<DeclineReadResult>(() => tryListDeclines());

    useEffect(() => {
        const timer = setInterval(() => setRead(tryListDeclines()), REFRESH_MS);
        return () => clearInterval(timer);
    }, []);

    // A failed read is NOT an empty history, and must never render as one.
    if (read.error) {
        return (
            <div
                className={`rounded-bubble border ${TONE.negative.softBorder} ${TONE.negative.faintSurface} p-3`}
                data-testid="decline-panel-error"
                role="alert"
            >
                <div className="flex items-start gap-2">
                    <AlertTriangle
                        className={`mt-0.5 h-4 w-4 shrink-0 ${toneClass('negative')}`}
                        aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                        <p className={`text-ui-sm font-semibold ${toneClass('negative', 'softText')}`}>
                            Could not read the decline history
                        </p>
                        <p className="text-ui-2xs text-zinc-500">
                            The HOLD record could not be read, so nothing is shown here — this is
                            not an empty history.
                        </p>
                        <p className="text-ui-2xs text-zinc-500">Details: {read.error}</p>
                    </div>
                </div>
            </div>
        );
    }

    const declines = read.rows;
    if (declines.length === 0) return null;

    return (
        <div
            className="rounded-bubble border border-hairline bg-surface-panel p-3"
            data-testid="decline-panel"
        >
            <div className="flex items-start gap-2">
                <Ban className="mt-0.5 h-4 w-4 shrink-0 text-zinc-400" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                    <p className="text-ui-sm font-semibold text-zinc-100">
                        Declined setups
                        <span className="ml-2 font-normal text-zinc-500">
                            {declines.length} of {MAX_DECLINES} kept
                        </span>
                    </p>
                    <p className="mt-1 text-ui-2xs text-zinc-500">
                        Setups the desk chose not to present. Recorded with the reason and the
                        rejected levels; not journal rows, and no outcome is tracked.
                    </p>
                    <ul className="mt-2 space-y-1.5">
                        {declines.slice(0, VISIBLE_DECLINES).map(record => (
                            <DeclineRow key={record.id} record={record} />
                        ))}
                    </ul>
                    {declines.length > VISIBLE_DECLINES && (
                        <p className="mt-2 flex items-center gap-1.5 text-ui-2xs text-zinc-500">
                            <History className="h-3 w-3" aria-hidden="true" />
                            {declines.length - VISIBLE_DECLINES} older declines — in backup/export
                        </p>
                    )}
                </div>
            </div>
        </div>
    );
};

export default DeclinePanel;
