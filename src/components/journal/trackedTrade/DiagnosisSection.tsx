import React from 'react';
import type { DiagnosisQueueItem, TrackedDiagnosis, TrackedPosition } from '../../../types/tracking';
import { DIAGNOSIS_CHANGE_WORD, DIAGNOSIS_REFUSAL_WORD } from '../../../utils/trackingLabels';
import type { TrackedRecord } from './useTrackedRecord';

const attempts = (item: DiagnosisQueueItem): string => `${item.attempts} attempt${item.attempts === 1 ? '' : 's'}`;

/** Why there is no diagnosis yet. */
const pendingReason = (position: TrackedPosition, queueItem: DiagnosisQueueItem | null): string => {
    if (!position.exit) {
        if (position.status === 'pending_entry') return 'The entry has not been touched yet, so there is nothing to diagnose.';
        if (position.status === 'cancelled') return 'This plan never filled; there is no outcome to diagnose.';
        return 'The position is still open against the tape; a diagnosis runs after it closes.';
    }
    if (position.source === 'journal' && position.journalSettledAt === undefined) {
        return 'The tape closed this position, but the journal row has not settled yet; no diagnosis was queued.';
    }
    if (queueItem?.status === 'failed') {
        return `The diagnosis could not be written after ${attempts(queueItem)}: ${queueItem.lastError ?? 'no error recorded'}.`;
    }
    if (queueItem?.status === 'running') return 'The diagnosis is running now.';
    if (queueItem?.status === 'pending') {
        return `The diagnosis is queued${queueItem.attempts > 0 ? ` (${attempts(queueItem)} so far)` : ''} and runs on the tracker's next pass, at most 3 per pass.`;
    }
    if (queueItem?.status === 'done') {
        return 'The queue records a finished diagnosis, but no post-mortem row could be read.';
    }
    return 'No diagnosis has been recorded for this position yet.';
};

const Prose: React.FC<{ label: string; text: string }> = ({ label, text }) => (
    <div className="min-w-0">
        <p className="text-ui-xs first-letter:uppercase text-zinc-600">{label}</p>
        <p className="mt-1.5 text-ui-caption leading-relaxed text-zinc-300">{text}</p>
    </div>
);

/** What the model said about the trade, or why it didn't say anything yet. */
export const DiagnosisSection: React.FC<{ record: TrackedRecord }> = ({
    record: { position, diagnosis, diagnosisCount, queueItem },
}) => (
    <div className="mt-8 border-t border-hairline pt-6" data-testid="tracked-diagnosis">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h4 className="text-ui-sm font-semibold text-zinc-200">What the post-mortem said</h4>
            {diagnosis && (
                <div className="flex flex-wrap gap-1.5">
                    {diagnosis.refusal && (
                        <span className="rounded-full border border-zinc-400/30 px-2 py-0.5 text-ui-2xs text-zinc-300">
                            Refused · {DIAGNOSIS_REFUSAL_WORD[diagnosis.refusal]}
                        </span>
                    )}
                    {diagnosis.tentative && !diagnosis.refusal && (
                        <span
                            className="rounded-full border border-zinc-400/30 px-2 py-0.5 text-ui-2xs text-zinc-300"
                            title="A tentative skill is context only until 3 independent outcomes on the same setup"
                        >
                            Tentative · context only
                        </span>
                    )}
                </div>
            )}
        </div>

        {!diagnosis ? (
            <p className="mt-3 max-w-2xl text-ui-caption leading-relaxed text-zinc-400" data-testid="tracked-diagnosis-pending">
                {pendingReason(position, queueItem)}
            </p>
        ) : (
            <DiagnosisAnswer diagnosis={diagnosis} count={diagnosisCount} />
        )}
    </div>
);

const DiagnosisAnswer: React.FC<{ diagnosis: TrackedDiagnosis; count: number }> = ({ diagnosis, count }) => (
    <>
        {diagnosis.modelOutcome && diagnosis.modelOutcome !== diagnosis.outcome && (
            <p className="mt-3 text-ui-xs text-zinc-300/80">
                The model called it a {diagnosis.modelOutcome}; the tape's {diagnosis.outcome} is the stored outcome.
            </p>
        )}
        {diagnosis.refusal ? (
            <>
                <p className="mt-3 max-w-2xl text-ui-caption leading-relaxed text-zinc-300">{diagnosis.whatHappened}</p>
                <p className="mt-2 text-ui-xs text-zinc-600">
                    A refusal is recorded, not hidden: no lesson was minted and no skill can learn from this trade.
                </p>
            </>
        ) : (
            <>
                <div className="mt-5 grid gap-6 sm:grid-cols-2">
                    <Prose label="What happened" text={diagnosis.whatHappened} />
                    <Prose label="Root cause" text={diagnosis.rootCause} />
                    <Prose label="What should have been done" text={diagnosis.whatShouldHaveBeenDone} />
                    <div className="min-w-0">
                        <p className="text-ui-xs text-zinc-600">Primary change</p>
                        <p className="mt-1.5 text-ui-base text-zinc-200">{DIAGNOSIS_CHANGE_WORD[diagnosis.primaryChange]}</p>
                    </div>
                </div>
                <blockquote className="mt-6 border-l-2 border-zinc-400/40 pl-5">
                    <p className="text-ui-base leading-relaxed text-zinc-200">{diagnosis.lesson}</p>
                    <p className="mt-2 font-figure text-ui-xs text-zinc-500">
                        IF {diagnosis.when} THEN {diagnosis.action}
                    </p>
                </blockquote>
            </>
        )}
        <p className="mt-4 text-ui-xs leading-relaxed text-zinc-600">
            Confidence {Math.round(diagnosis.confidence)}%
            {' · '}{diagnosis.evidenceCount} evidence item{diagnosis.evidenceCount === 1 ? '' : 's'}
            {diagnosis.packetHash ? ` · packet ${diagnosis.packetHash}` : ''}
            {diagnosis.promptVersion ? ` · ${diagnosis.promptVersion}` : ''}
            {count > 1 ? ` · ${count} diagnosis records on file` : ''}
        </p>
    </>
);
