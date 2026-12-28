/** Compares the trades after an approved change with those before it. */

import { devLog } from '../../../utils/devLog';
import { computeNEffective } from '../../analysis/journalTools';
import { signalEndedAt } from '../../signals/signalLedger';
import { EVIDENCE_WINDOW_MS, type SignalRowLike } from './finishedTrades';
import {
    HOLDOUT_MIN_FILLS, MIN_HOLDOUT_SAMPLE, type HoldoutResult, type PromptRevision, type PromptRevisionState, type PromptVersion,
} from './types';

/** The card advises to undo a change when the win rate fell by more than this. High, because the sample is small. */
export const HOLDOUT_REGRESSION_PP = 0.10;

const GRADED = ['won', 'lost', 'expired'];

type Resolution = NonNullable<SignalRowLike['resolution']>;

const hitRateOf = (results: Resolution[]): number | null => {
    const graded = results.filter(r => GRADED.includes(r.status));
    return graded.length === 0 ? null : graded.filter(r => r.status === 'won').length / graded.length;
};

/** The win rate over the same time as the mistakes. */
export const baselineHitRate = (
    signals: Array<{ signal?: { expiresAt?: number }; resolution?: Resolution }>, now = Date.now(),
): { hitRate: number | null; samples: number } => {
    const fills = signals.flatMap(row => {
        const isRecent = signalEndedAt(row) >= now - EVIDENCE_WINDOW_MS;
        return row.resolution && isRecent && row.resolution.status !== 'never_triggered' ? [row.resolution] : [];
    });
    return { hitRate: hitRateOf(fills), samples: fills.length };
};

/** The change of the win rate, 0 to 1. Null while there are too few trades. */
const hitRateChange = (holdout: HoldoutResult | null, baseline: PromptVersion['baseline']): number | null => {
    if (!holdout || holdout.hitRate === null || baseline.hitRate === null) return null;
    const isEnough = holdout.fills >= HOLDOUT_MIN_FILLS && (holdout.uniqueness?.nEffective ?? 0) >= MIN_HOLDOUT_SAMPLE;
    return isEnough ? holdout.hitRate - baseline.hitRate : null;
};

export const gradeVersion = (version: PromptVersion): void => {
    const change = hitRateChange(version.holdout, version.baseline);
    if (change === null) return;
    version.deltaPp = Math.round(change * 100);
    version.status = 'graded';
};

/** Best first, and the newest first when equal. Without the ones that aren't graded yet. */
export const rankVersions = (versions: PromptVersion[]): PromptVersion[] => versions
    .filter(v => v.deltaPp !== null)
    .sort((a, b) => (b.deltaPp! - a.deltaPp!) || b.approvedAt.localeCompare(a.approvedAt));

/** Writes the latest result of a change into its version. */
export const updateVersion = (state: PromptRevisionState, { id, holdout }: PromptRevision): PromptVersion | undefined => {
    const version = state.parentPool?.find(v => v.id === id);
    if (!version) return undefined;
    if (holdout) version.holdout = { ...holdout };
    gradeVersion(version);
    return version;
};

/** Only signals made after the approval count. One that merely ended after it was still made under the old rules. */
const holdoutSince = (approvedAt: number, rows: SignalRowLike[]): HoldoutResult => {
    const after = rows.filter((row): row is SignalRowLike & { resolution: Resolution } =>
        !!row.resolution && GRADED.includes(row.resolution.status) && row.signal.emittedAt >= approvedAt);
    const count = (status: string): number => after.filter(row => row.resolution.status === status).length;
    return {
        fills: after.length,
        won: count('won'),
        lost: count('lost'),
        expired: count('expired'),
        hitRate: hitRateOf(after.map(row => row.resolution)),
        uniqueness: computeNEffective(after.map(row => ({ emittedAt: row.signal.emittedAt, resolvedAt: signalEndedAt(row) }))),
    };
};

const asPercent = (rate: number): string => `${(rate * 100).toFixed(0)}`;

/** Measures an approved change and, when trades got worse, marks it. False when it has no usable approval time. */
export const measureRevision = (state: PromptRevisionState, revision: PromptRevision, rows: SignalRowLike[]): boolean => {
    const approvedAt = Date.parse(revision.approvedAt ?? '');
    if (!Number.isFinite(approvedAt)) return false;
    const holdout = holdoutSince(approvedAt, rows);
    revision.holdout = holdout;
    updateVersion(state, revision);

    const change = hitRateChange(holdout, revision.baseline);
    if (revision.status === 'approved' && change !== null && holdout.hitRate! < revision.baseline.hitRate! - HOLDOUT_REGRESSION_PP) {
        revision.status = 'revert-recommended';
        revision.revertReason = `holdout hit rate ${asPercent(holdout.hitRate!)}% vs baseline ${asPercent(revision.baseline.hitRate!)}% over ${holdout.fills} fills`
            + ` (nEffective ${holdout.uniqueness!.nEffective} of rawN ${holdout.uniqueness!.rawN}) — below the ${asPercent(HOLDOUT_REGRESSION_PP)}pp regression bar`;
        devLog('[PromptRevision] revert recommended:', revision.revertReason);
    }
    return true;
};
