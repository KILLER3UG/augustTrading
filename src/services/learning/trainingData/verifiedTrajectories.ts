/** The recorded turns good enough to train on: the model used tools, and we know how the idea ended. */
import type { ToolAction } from '../../../types/message';
import type { LoggedTrade } from '../../../types/trade';
import type { SignalRow } from '../../../types/signal';
import { TradeOutcome } from '../../../types/enums';
import type { PaperSettledTrade } from '../../paper/paperCore';
import type { DeclineRecord } from '../../trade/declineLog';
import type { DecisionSnapshot, TrainingCaptureRecord } from './captureRecord';
import { readCapturedTurns } from './captureStore';
import { normalizeEvidence, type CapturedEvidence } from './decisionEvidence';
import { redactSensitiveText, sanitizeToolTrajectory, type CapturedToolStep } from './redactSecrets';

export const VERIFIED_TRAJECTORY_SCHEMA = 'august.verified_trajectory.v1';

export interface VerifiedTrajectoryOutcome {
    kind: 'settled' | 'rejected';
    realized_r: number | null;
    reason?: string;
}

export interface VerifiedTrajectoryRecord {
    schema: typeof VERIFIED_TRAJECTORY_SCHEMA;
    id: string;
    timestamp: string;
    symbol: string | null;
    context: {
        surface: 'dock' | 'chat';
        userText: string;
        effort: string | null;
        model: { provider: string; model: string } | null;
        decisionSnapshot: DecisionSnapshot | null;
        evidence: CapturedEvidence[];
    };
    tool_trajectory: CapturedToolStep[];
    decision: {
        planId: string | null;
        playbookId: string | null;
        finalText: string;
        reasoning: string;
        actions: ToolAction[];
    };
    outcome: VerifiedTrajectoryOutcome;
}

export interface VerifiedTrajectorySources {
    journalTrades?: readonly LoggedTrade[];
    signalRows?: readonly SignalRow[];
    paperTrades?: readonly PaperSettledTrade[];
    declines?: readonly DeclineRecord[];
}

/** A skip this close in time to the turn, on the same coin, counts as the skip of that turn's idea. */
const DECLINE_MATCH_WINDOW_MS = 15 * 60_000;

const realizedRFromLoggedTrade = (t: LoggedTrade): number | null => {
    if (t.outcome !== TradeOutcome.WIN && t.outcome !== TradeOutcome.LOSS) return null;
    if (typeof t.netR === 'number' && Number.isFinite(t.netR)) return t.netR;
    if (typeof t.realizedR === 'number' && Number.isFinite(t.realizedR)) return t.realizedR;
    if (typeof t.rMultiple === 'number' && Number.isFinite(t.rMultiple)) return t.rMultiple;
    return null;
};

/**
 * Keeps a turn only when the model used a tool, and the idea either ended with a result or was turned down.
 * Secrets are removed from every text.
 */
export const filterVerifiedTrajectories = (
    turns: readonly TrainingCaptureRecord[],
    sources: VerifiedTrajectorySources,
): VerifiedTrajectoryRecord[] => {
    const journalByPlan = new Map<string, number>();
    for (const t of sources.journalTrades ?? []) {
        const r = realizedRFromLoggedTrade(t);
        if (r === null) continue;
        if (t.planId) journalByPlan.set(t.planId, r);
        if (t.paper?.positionId) journalByPlan.set(t.paper.positionId, r);
    }

    const signalById = new Map<string, number>();
    for (const s of sources.signalRows ?? []) {
        const res = s.resolution;
        if (!res || res.status === 'never_triggered' || !Number.isFinite(res.outcomeR)) continue;
        signalById.set(s.signal.id, res.outcomeR);
    }

    const paperById = new Map<string, number>();
    for (const p of sources.paperTrades ?? []) {
        if (!Number.isFinite(p.rMultiple)) continue;
        paperById.set(p.positionId, p.rMultiple);
    }

    const declines = sources.declines ?? [];
    const verified: VerifiedTrajectoryRecord[] = [];

    for (let i = 0; i < turns.length; i += 1) {
        const r = turns[i];
        const trajectory = sanitizeToolTrajectory(r.toolTrajectory);
        const isGrounded = trajectory.length > 0 || (Array.isArray(r.toolEvents) && r.toolEvents.length > 0);
        if (!isGrounded) continue;

        let outcome: VerifiedTrajectoryOutcome | null = null;

        if (r.planId) {
            const settledR =
                journalByPlan.get(r.planId)
                ?? signalById.get(r.planId)
                ?? paperById.get(r.planId);
            if (typeof settledR === 'number' && Number.isFinite(settledR)) {
                outcome = { kind: 'settled', realized_r: Math.round(settledR * 1000) / 1000 };
            }
        }

        if (!outcome) {
            const declineStep = trajectory.find(s => s.name === 'decline_trade' && s.ok);
            const hasDeclineEvent = (r.toolEvents ?? []).some(e => /\bdecline_trade\b/i.test(e));
            const turnMs = Date.parse(r.at);
            const matchedDecline = declines.find(d => {
                if (r.planId && d.reason.includes(r.planId)) return true;
                if (r.symbol && d.symbol.toUpperCase() === r.symbol.toUpperCase() && Number.isFinite(turnMs)) {
                    const decMs = Date.parse(d.createdAt);
                    return Number.isFinite(decMs) && Math.abs(decMs - turnMs) <= DECLINE_MATCH_WINDOW_MS;
                }
                return false;
            });
            if (declineStep || hasDeclineEvent || matchedDecline) {
                const rawReason =
                    (typeof declineStep?.args?.reason === 'string' ? declineStep.args.reason : '')
                    || matchedDecline?.reason
                    || 'Declined setup';
                outcome = {
                    kind: 'rejected',
                    realized_r: null,
                    reason: redactSensitiveText(rawReason).slice(0, 300),
                };
            }
        }

        if (!outcome) continue;

        verified.push({
            schema: VERIFIED_TRAJECTORY_SCHEMA,
            id: r.planId || `traj-${i + 1}-${r.at}`,
            timestamp: r.at,
            symbol: r.symbol,
            context: {
                surface: r.surface,
                userText: redactSensitiveText(r.userText),
                effort: r.effort,
                model: r.model,
                decisionSnapshot: r.snapshot,
                evidence: normalizeEvidence(r.evidence),
            },
            tool_trajectory: trajectory,
            decision: {
                planId: r.planId,
                playbookId: r.playbookId,
                finalText: redactSensitiveText(r.finalText),
                reasoning: redactSensitiveText(r.reasoning),
                actions: r.actions,
            },
            outcome,
        });
    }

    return verified;
};

export type VerifiedTrajectoryExportResult =
    | { ok: true; jsonl: string; verifiedCount: number; totalCount: number }
    | { ok: false; reason: string };

export const exportVerifiedTrajectoriesJsonl = async (
    sources: VerifiedTrajectorySources,
    overrideTurns?: readonly TrainingCaptureRecord[],
): Promise<VerifiedTrajectoryExportResult> => {
    const read = overrideTurns ? { ok: true as const, records: overrideTurns } : await readCapturedTurns();
    if (!read.ok) return read;
    const { records } = read;
    const verified = filterVerifiedTrajectories(records, sources);
    return {
        ok: true,
        jsonl: verified.map(v => JSON.stringify(v)).join('\n'),
        verifiedCount: verified.length,
        totalCount: records.length,
    };
};
