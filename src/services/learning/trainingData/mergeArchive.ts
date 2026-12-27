/** Merging training records: the same record can arrive many times, a little fuller each time. */
import type { TradeIndicatorSnapshot } from '../../../types/paper';
import type { TradeAftermath, UnifiedTrainingRecord } from '../../../types/training';
import { isRecord } from '../../../utils/isRecord';

/** Keeps the file well under the desktop store's 32 MiB limit. Past it, the oldest records drop out. */
export const TRAINING_ARCHIVE_MAX_RECORDS = 5_000;

const archiveKeyOf = (r: UnifiedTrainingRecord): string => `${r.recordType}:${r.id}`;

const isUnifiedTrainingRecord = (v: unknown): v is UnifiedTrainingRecord => {
    if (!isRecord(v)) return false;
    if (v.schemaVersion !== 2) return false;
    if (v.recordType !== 'signal' && v.recordType !== 'declined_pass'
        && v.recordType !== 'paper_trade' && v.recordType !== 'real_trade') return false;
    if (typeof v.id !== 'string' || !v.id) return false;
    if (typeof v.atMs !== 'number' || !Number.isFinite(v.atMs)) return false;
    if (typeof v.symbol !== 'string' || !v.symbol) return false;
    return isRecord(v.decision) && isRecord(v.outcome) && isRecord(v.lesson) && isRecord(v.provenance);
};

/** `primary` wins, but an empty value in it never erases a filled one in `secondary`. */
const mergeNonNull = (
    secondary: Record<string, unknown>,
    primary: Record<string, unknown>,
): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...secondary };
    for (const [k, v] of Object.entries(primary)) {
        if (v !== null && v !== undefined) {
            out[k] = v;
        } else if (!(k in out)) {
            out[k] = v;
        }
    }
    return out;
};

/** Indicators measured live beat ones worked out later. Otherwise the newer one wins. */
const pickRicherSnapshot = (a: unknown, b: unknown): unknown => {
    if (!a) return b ?? null;
    if (!b) return a;
    const sa = (a as TradeIndicatorSnapshot).source;
    const sb = (b as TradeIndicatorSnapshot).source;
    if (sa === 'live_candles' && sb !== 'live_candles') return a;
    if (sb === 'live_candles' && sa !== 'live_candles') return b;
    return b;
};

/** A record with a result beats one without. Otherwise the newer one leads. */
const mergeOneRecord = (
    prev: UnifiedTrainingRecord,
    next: UnifiedTrainingRecord,
): UnifiedTrainingRecord => {
    const prevResolved = prev.outcome.resolved === true;
    const nextResolved = next.outcome.resolved === true;
    const primary = prevResolved && !nextResolved ? prev : next;
    const secondary = primary === prev ? next : prev;

    const decision = mergeNonNull(secondary.decision, primary.decision);
    decision.indicatorsAtEntry = pickRicherSnapshot(secondary.decision.indicatorsAtEntry, primary.decision.indicatorsAtEntry);

    const outcome = mergeNonNull(secondary.outcome, primary.outcome);
    outcome.indicatorsAtExit = pickRicherSnapshot(secondary.outcome.indicatorsAtExit, primary.outcome.indicatorsAtExit);

    if (primary.outcome.aftermath && secondary.outcome.aftermath) {
        const pPts = Array.isArray((primary.outcome.aftermath as TradeAftermath).points)
            ? (primary.outcome.aftermath as TradeAftermath).points.length : 0;
        const sPts = Array.isArray((secondary.outcome.aftermath as TradeAftermath).points)
            ? (secondary.outcome.aftermath as TradeAftermath).points.length : 0;
        outcome.aftermath = sPts > pPts ? secondary.outcome.aftermath : primary.outcome.aftermath;
    }

    const lesson = mergeNonNull(secondary.lesson, primary.lesson);
    const provenance = mergeNonNull(secondary.provenance, primary.provenance);

    const missing = primary.missing.filter(m =>
        !(m === 'indicatorsAtEntry' && Boolean(decision.indicatorsAtEntry))
        && !(m === 'outcome' && outcome.resolved === true),
    );

    return {
        ...primary,
        decision,
        outcome,
        lesson,
        provenance,
        incomplete: missing.length > 0 || (primary.incomplete && outcome.resolved !== true),
        missing,
    };
};

/** One record per id, oldest first. */
export const mergeTrainingArchive = (
    existing: readonly UnifiedTrainingRecord[],
    incoming: readonly UnifiedTrainingRecord[],
    maxRecords: number = TRAINING_ARCHIVE_MAX_RECORDS,
): UnifiedTrainingRecord[] => {
    const byKey = new Map<string, UnifiedTrainingRecord>();
    for (const r of existing) {
        if (!isUnifiedTrainingRecord(r)) continue;
        byKey.set(archiveKeyOf(r), r);
    }
    for (const r of incoming) {
        if (!isUnifiedTrainingRecord(r)) continue;
        const key = archiveKeyOf(r);
        const prev = byKey.get(key);
        byKey.set(key, prev ? mergeOneRecord(prev, r) : r);
    }
    // An order placed from August and the position it opened arrive as two records. The order's record also has the plan.
    const heldByOrder = new Set([...byKey.values()].flatMap(r => {
        const tradeId = r.provenance.exchangeTradeId;
        return typeof tradeId === 'string' && tradeId !== r.id ? [tradeId] : [];
    }));
    const sorted = [...byKey.values()].filter(r => !heldByOrder.has(r.id)).sort(
        (a, b) => a.atMs - b.atMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return sorted.length > maxRecords ? sorted.slice(sorted.length - maxRecords) : sorted;
};
