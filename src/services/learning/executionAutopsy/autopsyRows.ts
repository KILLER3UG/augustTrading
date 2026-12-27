/** Brings finished signals, paper trades and logged trades into one shape, so the autopsy can look at them together. */
import type { SignalRow } from '../../../types/signal';
import type { LoggedTrade } from '../../../types/trade';
import { TradeOutcome } from '../../../types/enums';
import type { PaperSettledTrade } from '../../paper/paperCore';

export interface AutopsyRow {
    id: string;
    symbol: string;
    direction: 'long' | 'short';
    openedAtMs: number;
    closedAtMs: number;
    outcomeR: number;
    /** The best the trade got before it closed. Not known for every trade. */
    mfeR?: number;
    /** The worst it got. */
    maeR?: number;
    isStopOut: boolean;
    regime?: string;
    playbook?: string;
}

const finite = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Signals that are still open or never filled are left out. */
export const autopsyRowsFromSignals = (rows: readonly SignalRow[]): AutopsyRow[] => {
    const out: AutopsyRow[] = [];
    for (const row of rows) {
        const res = row.resolution;
        if (!res || res.status === 'never_triggered') continue;
        const openedAtMs = res.triggeredAt ?? row.signal.emittedAt;
        const closedAtMs = res.exitAt ?? res.at;
        if (!Number.isFinite(res.outcomeR) || !Number.isFinite(closedAtMs)) continue;
        out.push({
            id: row.signal.id,
            symbol: row.signal.coin.trim().toUpperCase(),
            direction: row.signal.direction,
            openedAtMs: Number.isFinite(openedAtMs) ? openedAtMs : closedAtMs,
            closedAtMs,
            outcomeR: res.outcomeR,
            mfeR: finite(res.mfeR),
            maeR: finite(res.maeR),
            isStopOut: res.status === 'lost',
            regime: row.signal.marketRegime?.trim() || undefined,
            playbook: row.signal.skillSlug?.trim() || undefined,
        });
    }
    return out;
};

export const autopsyRowsFromPaperTrades = (trades: readonly PaperSettledTrade[]): AutopsyRow[] => {
    const out: AutopsyRow[] = [];
    for (const t of trades) {
        if (!Number.isFinite(t.rMultiple) || !Number.isFinite(t.closedAt)) continue;
        out.push({
            id: t.positionId,
            symbol: t.symbol.trim().toUpperCase(),
            direction: t.side,
            openedAtMs: Number.isFinite(t.openedAt) ? t.openedAt : t.closedAt,
            closedAtMs: t.closedAt,
            outcomeR: t.rMultiple,
            isStopOut: t.exitReason === 'sl' || t.exitReason === 'liquidation',
            playbook: t.skillSlug?.trim() || undefined,
        });
    }
    return out;
};

/** After costs when known. A trade without any measured result counts as +1R or -1R. */
const resultOf = (t: LoggedTrade): number =>
    finite(t.netR) ?? finite(t.realizedR) ?? finite(t.rMultiple) ?? (t.outcome === TradeOutcome.WIN ? 1 : -1);

/** Leaves out the trades in `excludeIds`, which came in as a signal or a paper trade already. */
export const autopsyRowsFromLoggedTrades = (
    trades: readonly LoggedTrade[],
    excludeIds?: ReadonlySet<string>,
): AutopsyRow[] => {
    const out: AutopsyRow[] = [];
    for (const t of trades) {
        if (t.outcome !== TradeOutcome.WIN && t.outcome !== TradeOutcome.LOSS) continue;
        const paperId = t.paper?.positionId;
        if (excludeIds && (excludeIds.has(t.id) || (paperId && excludeIds.has(paperId)))) continue;
        const openedIso = t.decidedAt || t.analysis?.createdAt || t.timestamp;
        const closedIso = t.outcomeResolvedAt || t.timestamp;
        const openedAtMs = Date.parse(openedIso);
        const closedAtMs = Date.parse(closedIso);
        if (!Number.isFinite(closedAtMs)) continue;
        const dir = t.analysis?.direction === 'Short' ? 'short' : 'long';
        out.push({
            id: paperId ?? t.id,
            symbol: (t.analysis?.coinName ?? 'UNKNOWN').trim().toUpperCase(),
            direction: dir,
            openedAtMs: Number.isFinite(openedAtMs) ? openedAtMs : closedAtMs,
            closedAtMs,
            outcomeR: resultOf(t),
            mfeR: finite(t.resolutionRecord?.mfeR),
            maeR: finite(t.resolutionRecord?.maeR),
            isStopOut: t.outcome === TradeOutcome.LOSS,
            regime: t.marketRegime,
            playbook: t.paper?.skillSlug?.trim() || undefined,
        });
    }
    return out;
};
