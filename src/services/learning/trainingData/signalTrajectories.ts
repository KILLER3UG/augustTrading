/**
 * August's signals as training data: what was known when each call was made, and how it ended.
 *
 * Nothing learned later may appear in `known_at_decision_time`. A call still open has no `outcome` at all, because
 * a zero there would read as a real result.
 */

import { readSignals } from '../../signals/signalLedger';
import type { SignalRow } from '../../../types/signal';
import { getActiveUsername } from '../../../utils/activeUser';
import { plannedRiskReward } from '../../../utils/riskReward';
import { readDiagnoses } from '../../tracking/positionStore';

export interface TrajectoryRecord {
    known_at_decision_time: {
        coin: string;
        direction: string;
        entry: number;
        stop: number;
        target: number;
        rr: number | null;
        skillSlug: string;
        marketRegime: string;
        htfAligned: 'yes' | 'no' | 'unknown';
        hadUserDrawings: 'yes' | 'no' | 'unknown';
        /** Fingerprint of the candles the call was based on. */
        dataHash: string | null;
        promptVersion: string | null;
        emittedAt: number;
        expiresAt: number;
        /** The second model's opinion, when one checked the plan. */
        adversaryVerdict: string | null;
    };
    outcome?: {
        status: string;
        mfeR: number | null;
        maeR: number | null;
        netR: number | null;
        resolvedAt: number | null;
        hindsightLeakFree: boolean | null;
    };
    /** `false` on calls still open. Left out on the rest. */
    resolved?: boolean;
}

const triState = (v: boolean | undefined): 'yes' | 'no' | 'unknown' =>
    v === true ? 'yes' : v === false ? 'no' : 'unknown';

export const buildTrajectoryRecord = (
    row: SignalRow,
    netRr: number | null,
    diagnosis?: { hindsightRefused: boolean } | null,
): TrajectoryRecord => {
    const s = row.signal;
    const res = row.resolution ?? null;
    const record: TrajectoryRecord = {
        known_at_decision_time: {
            coin: s.coin,
            direction: s.direction as string,
            entry: s.entry,
            stop: s.stop,
            target: s.target,
            rr: netRr,
            skillSlug: (s.skillSlug ?? '').trim() || 'untagged',
            marketRegime: (s.marketRegime ?? '').trim() || 'unknown',
            htfAligned: triState(s.htfAligned),
            hadUserDrawings: triState(s.hadUserDrawings),
            dataHash: s.dataHash ?? null,
            promptVersion: s.promptVersion ?? null,
            emittedAt: s.emittedAt,
            expiresAt: s.expiresAt,
            adversaryVerdict: (s as { adversaryVerdict?: string }).adversaryVerdict ?? null,
        },
    };
    if (res) {
        const r = res as { mfeR?: number; maeR?: number };
        record.outcome = {
            status: row.status,
            mfeR: typeof r.mfeR === 'number' ? r.mfeR : null,
            maeR: typeof r.maeR === 'number' ? r.maeR : null,
            netR: typeof res.outcomeR === 'number' ? res.outcomeR : null,
            resolvedAt: typeof res.at === 'number' ? res.at : null,
            hindsightLeakFree: diagnosis ? diagnosis.hindsightRefused !== true : null,
        };
    }
    return record;
};

export interface TrajectoryExportOptions {
    includeOpen?: boolean;
    user?: string;
}

/** Oldest first, one JSON object per line. Open calls are left out unless `includeOpen`. */
export const exportTrajectoryJsonl = async (
    options: TrajectoryExportOptions = {},
): Promise<{ jsonl: string; count: number; openCount: number }> => {
    const user = options.user ?? getActiveUsername();
    const rows = readSignals(user).slice().sort((a, b) => a.signal.emittedAt - b.signal.emittedAt);
    // Reviews are stored under `signal-<id>`. A refused review means the lesson used hindsight.
    let diagnoses: Map<string, { hindsightRefused: boolean }> = new Map();
    try {
        const diagRead = await readDiagnoses(user);
        if (diagRead.ok) {
            for (const d of diagRead.value) {
                const refused = d.noLesson === true
                    || String(d.whatHappened).startsWith('Diagnosis refused')
                    || String(d.rootCause).startsWith('Not diagnosed');
                diagnoses.set(d.tradeId, { hindsightRefused: refused });
            }
        }
    } catch {
        diagnoses = new Map();
    }
    const lines: string[] = [];
    let openCount = 0;
    for (const row of rows) {
        const resolved = row.status !== 'open';
        if (!resolved && !options.includeOpen) continue;
        if (!resolved) openCount += 1;
        const rr = plannedRiskReward({
            entry: row.signal.entry,
            stopLoss: row.signal.stop,
            takeProfits: [row.signal.target],
        });
        const diagnosis = diagnoses.get(`signal-${row.signal.id}`) ?? null;
        const record = buildTrajectoryRecord(row, rr !== null && Number.isFinite(rr) ? Number(rr.toFixed(2)) : null, diagnosis);
        if (!resolved && record.outcome === undefined) record.resolved = false;
        lines.push(JSON.stringify(record));
    }
    return { jsonl: lines.join('\n'), count: lines.length, openCount };
};
