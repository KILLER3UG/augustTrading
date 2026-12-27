/**
 * Turns a signal, a skipped idea or a logged trade into one training record.
 *
 * `decision` may only hold what was known when the call was made, and `outcome` only what happened after. A result
 * that slips into `decision` teaches a model to read the answer.
 */
import type { SignalRow } from '../../../types/signal';
import type { LoggedTrade } from '../../../types/trade';
import type { TradeIndicatorSnapshot } from '../../../types/paper';
import type {
    TradeAftermath,
    UnifiedRecordType,
    UnifiedTrainingRecord,
} from '../../../types/training';
import type { DeclineRecord } from '../../trade/declineLog';
import { utcSessionOf } from '../../paper/paperEntryContext';
import { TRAINING_SCHEMA_VERSION, trainingRecordFor } from '../../../utils/trainingRecord';

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const finitePos = (n: unknown): n is number => finite(n) && n > 0;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

const safeIso = (ms: number | undefined | null): string | null =>
    finite(ms) && ms > 0 ? new Date(ms).toISOString() : null;

const parseTimeMs = (iso: string | undefined | null): number | null => {
    if (typeof iso !== 'string' || !iso.trim()) return null;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
};

export const trainingRecordFromSignal = (
    row: SignalRow,
    opts?: { indicatorsAtEntry?: TradeIndicatorSnapshot | null; aftermath?: TradeAftermath | null },
): UnifiedTrainingRecord => {
    const s = row.signal;
    const res = row.resolution;
    const atMs = finitePos(s.emittedAt) ? s.emittedAt : 0;
    const riskDist = Math.abs(s.entry - s.stop);
    const plannedRr = riskDist > 0 ? round4(Math.abs(s.target - s.entry) / riskDist) : null;
    const stopDistancePct = finitePos(s.entry) ? round4((riskDist / s.entry) * 100) : null;
    const targetDistancePct = finitePos(s.entry) ? round4((Math.abs(s.target - s.entry) / s.entry) * 100) : null;
    const indicatorsAtEntry = opts?.indicatorsAtEntry ?? s.indicatorsAtEntry ?? null;
    const resolved = Boolean(res);
    const won = res ? res.status === 'won' : null;

    const decision: Record<string, unknown> = {
        symbol: s.coin,
        direction: s.direction === 'long' ? 'Long' : 'Short',
        simulated: true,
        hasEntryTimestamp: atMs > 0,
        strategy: s.skillSlug ?? null,
        conviction: finite(s.conviction) ? s.conviction : null,
        thesis: s.thesis,
        trigger: s.trigger ?? null,
        entry: String(s.entry),
        stopLoss: String(s.stop),
        takeProfits: [String(s.target)],
        plannedRr,
        stopDistancePct,
        targetDistancesPct: targetDistancePct !== null ? [targetDistancePct] : [],
        markPriceAtEntry: finitePos(s.markAtEmit) ? s.markAtEmit : null,
        marketRegime: s.marketRegime ?? null,
        htfAligned: typeof s.htfAligned === 'boolean' ? s.htfAligned : null,
        hadUserDrawings: typeof s.hadUserDrawings === 'boolean' ? s.hadUserDrawings : null,
        evidenceRefs: s.evidenceRefs,
        sessionUtc: atMs > 0 ? utcSessionOf(atMs) : null,
        entryHourUtc: atMs > 0 ? new Date(atMs).getUTCHours() : null,
        entryDayOfWeekUtc: atMs > 0 ? new Date(atMs).getUTCDay() : null,
        indicatorsAtEntry,
        expiresAt: safeIso(s.expiresAt),
    };

    const outcome: Record<string, unknown> = {
        outcome: res ? res.status : 'open',
        resolved,
        stillOpen: !resolved,
        won,
        outcomeResolvedAt: res ? safeIso(res.at) : null,
        grossR: res ? res.grossR : null,
        feeR: res ? res.feeR : null,
        realizedR: res ? res.outcomeR : null,
        mfeR: res && finite(res.mfeR) ? res.mfeR : null,
        maeR: res && finite(res.maeR) ? res.maeR : null,
        exitPrice: res && finitePos(res.exitPrice) ? res.exitPrice : null,
        exitAt: res ? safeIso(res.exitAt) : null,
        triggeredAt: res ? safeIso(res.triggeredAt) : null,
        ambiguous: res ? res.ambiguous : null,
        gapAdjusted: res ? (res.gapAdjusted ?? false) : null,
        crossCheck: res ? res.crossCheck : null,
        baseRate: res?.base ?? null,
        aftermath: opts?.aftermath ?? null,
    };

    const missing = [
        ...(!resolved ? ['outcome'] : []),
        ...(indicatorsAtEntry === null ? ['indicatorsAtEntry'] : []),
    ];

    return {
        schemaVersion: TRAINING_SCHEMA_VERSION,
        recordType: 'signal',
        id: s.id,
        timestamp: safeIso(atMs) ?? new Date(0).toISOString(),
        atMs,
        symbol: s.coin,
        direction: s.direction,
        incomplete: missing.length > 0,
        missing,
        decision,
        outcome,
        lesson: {},
        provenance: {
            provider: s.provider,
            model: s.model,
            promptVersion: s.promptVersion,
            harness: s.harness ?? 'desk',
            dataHash: s.dataHash,
            memoryRecipe: s.memoryRecipe ?? null,
            gateShadow: row.gate ?? null,
            groundingShadow: row.grounding ?? null,
        },
    };
};

export const trainingRecordFromDecline = (
    d: DeclineRecord,
    opts?: { indicatorsAtEntry?: TradeIndicatorSnapshot | null },
): UnifiedTrainingRecord => {
    const atMs = parseTimeMs(d.createdAt) ?? 0;
    const dir = d.direction === 'Long' ? 'long' : d.direction === 'Short' ? 'short' : 'neutral';
    const target = d.takeProfits?.[0];
    const riskDist = finitePos(d.entry) && finitePos(d.stopLoss) ? Math.abs(d.entry - d.stopLoss) : 0;
    const plannedRr = riskDist > 0 && finitePos(target) && finitePos(d.entry)
        ? round4(Math.abs(target - d.entry) / riskDist)
        : null;
    const stopDistancePct = riskDist > 0 && finitePos(d.entry) ? round4((riskDist / d.entry) * 100) : null;
    const indicatorsAtEntry = opts?.indicatorsAtEntry ?? null;
    const g = d.grade;
    const resolved = Boolean(g && g.verdict !== 'ungradable');
    const missing = [
        ...(!resolved ? ['outcome'] : []),
        ...(indicatorsAtEntry === null ? ['indicatorsAtEntry'] : []),
    ];

    return {
        schemaVersion: TRAINING_SCHEMA_VERSION,
        recordType: 'declined_pass',
        id: d.id,
        timestamp: safeIso(atMs) ?? d.createdAt,
        atMs,
        symbol: d.symbol,
        direction: dir,
        incomplete: missing.length > 0,
        missing,
        decision: {
            symbol: d.symbol,
            direction: d.direction,
            simulated: true,
            hasEntryTimestamp: atMs > 0,
            strategy: d.skillSlug ?? null,
            declineReason: d.reason,
            entry: finitePos(d.entry) ? String(d.entry) : null,
            stopLoss: finitePos(d.stopLoss) ? String(d.stopLoss) : null,
            takeProfits: (d.takeProfits ?? []).map(String),
            plannedRr,
            stopDistancePct,
            invalidation: d.invalidation ?? null,
            marketRegime: d.regime ?? null,
            sessionUtc: d.session ?? (atMs > 0 ? utcSessionOf(atMs) : null),
            entryHourUtc: atMs > 0 ? new Date(atMs).getUTCHours() : null,
            entryDayOfWeekUtc: atMs > 0 ? new Date(atMs).getUTCDay() : null,
            indicatorsAtEntry,
        },
        outcome: {
            outcome: g?.outcome ?? (g?.verdict ?? 'ungraded'),
            resolved,
            verdict: g?.verdict ?? null,
            realizedR: g && finite(g.r) ? g.r : null,
            movePct: g && finite(g.movePct) ? g.movePct : null,
            gradedAt: g ? safeIso(g.at) : null,
            skipCost: g ? g.verdict === 'skip_cost' : null,
        },
        lesson: {},
        provenance: {
            source: d.source,
        },
    };
};

export const trainingRecordFromLoggedTrade = (
    t: LoggedTrade,
    opts?: { aftermath?: TradeAftermath | null },
): UnifiedTrainingRecord => {
    const base = trainingRecordFor(t);
    // `t.timestamp` is when the trade was logged, after it closed. It may order records but must not pass as the
    // entry time, or the entry indicators would later be worked out from the exit.
    const trueEntryMs = (finitePos(t.paper?.openedAt) ? t.paper!.openedAt : null)
        ?? parseTimeMs(t.decidedAt)
        ?? parseTimeMs(t.analysis?.createdAt);
    const sortMs = trueEntryMs ?? parseTimeMs(t.timestamp) ?? 0;

    const decision: Record<string, unknown> = {
        ...(base.decision as Record<string, unknown>),
        hasEntryTimestamp: trueEntryMs !== null,
    };
    const outcome: Record<string, unknown> = {
        ...(base.outcome as Record<string, unknown>),
        ...(opts?.aftermath !== undefined
            ? { aftermath: opts.aftermath }
            : { aftermath: (base.outcome as Record<string, unknown>).aftermath ?? null }),
    };

    const recordType: UnifiedRecordType = t.simulated === true ? 'paper_trade' : 'real_trade';
    const rawDir = String(t.analysis?.direction ?? '').toLowerCase();
    const direction: 'long' | 'short' | 'neutral' = rawDir === 'short' ? 'short' : rawDir === 'long' ? 'long' : 'neutral';

    return {
        schemaVersion: TRAINING_SCHEMA_VERSION,
        recordType,
        id: t.id,
        timestamp: safeIso(sortMs) ?? t.timestamp,
        atMs: sortMs,
        symbol: String(t.analysis?.coinName ?? '').toUpperCase() || 'UNKNOWN',
        direction,
        incomplete: Boolean(base.incomplete),
        missing: Array.isArray(base.missing) ? (base.missing as string[]) : [],
        decision,
        outcome,
        lesson: (base.lesson as Record<string, unknown>) ?? {},
        provenance: {
            ...(base.provenance as Record<string, unknown>),
            ...(t.exchangeTradeId ? { exchangeTradeId: t.exchangeTradeId } : {}),
        },
    };
};
