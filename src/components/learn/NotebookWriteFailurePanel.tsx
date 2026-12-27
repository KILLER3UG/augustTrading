/**
 * Warns on the Health tab that new memories are not being saved. Everything still looks normal then, because the notes are
 * in memory until August restarts. It shows nothing while saving works, and only a save that works clears the warning.
 */
import React, { useEffect, useState } from 'react';
import { AlertTriangle } from '../shared/Icons';
import {
    getNotebookWriteFailure,
    SCOPE_LABEL,
    type NotebookWriteFailure,
} from '../../services/learning/notebook/writeFailures';
import { TONE } from '../../utils/runStatus';
import { fmtBytes } from '../../utils/formatters';

/** The store announces a SUCCESS — which is what clears a scope's failure —
 *  but not a failure, so a failure recorded while this tab is already open has
 *  no signal to wait for. Re-reading the sticky record on a short interval is
 *  the only way to catch it without a second store or a failure event in the
 *  service. The getter walks two keys, so the cost is nothing. */
const REFRESH_MS = 2000;

const NotebookWriteFailurePanel: React.FC = () => {
    const [failure, setFailure] = useState<NotebookWriteFailure | null>(
        () => getNotebookWriteFailure(),
    );

    useEffect(() => {
        const timer = setInterval(() => setFailure(getNotebookWriteFailure()), REFRESH_MS);
        return () => clearInterval(timer);
    }, []);

    if (!failure) return null;

    return (
        <div
            className={`rounded-bubble border ${TONE.negative.softBorder} ${TONE.negative.faintSurface} p-3`}
            data-testid="notebook-write-failure"
        >
            <div className="flex items-start gap-2">
                <AlertTriangle className={`mt-0.5 h-4 w-4 shrink-0 ${TONE.negative.text}`} aria-hidden="true" />
                <div className="min-w-0 flex-1 space-y-1">
                    <p className={`text-ui-sm font-semibold ${TONE.negative.softText}`}>
                        Memory write failed — nothing new is reaching disk.
                    </p>
                    <dl className="grid grid-cols-[4.5rem_1fr] gap-x-3 gap-y-0.5 text-ui-dense">
                        <dt className="text-zinc-500">Scope</dt>
                        <dd className="text-zinc-200">{SCOPE_LABEL[failure.scope]}</dd>
                        <dt className="text-zinc-500">Kind</dt>
                        <dd className="text-zinc-200">
                            {failure.kind === 'quota'
                                ? 'quota — the store refused the write for size'
                                : 'error — the write threw'}
                        </dd>
                        <dt className="text-zinc-500">Bytes</dt>
                        <dd className="tabular-nums text-zinc-200">{fmtBytes(failure.bytes)}</dd>
                        <dt className="text-zinc-500">Streak</dt>
                        <dd className="tabular-nums text-zinc-200">
                            {failure.streak} {failure.streak === 1 ? 'write' : 'writes'} in a row
                        </dd>
                    </dl>
                    {failure.message && (
                        <p className="break-words text-ui-xs text-zinc-500">{failure.message}</p>
                    )}
                    <p className="text-ui-2xs text-zinc-600">
                        {new Date(failure.atMs).toLocaleString()}
                    </p>
                </div>
            </div>
        </div>
    );
};

export default NotebookWriteFailurePanel;
