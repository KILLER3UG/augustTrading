/**
 * tradeRecords — one record per trade, for the Trade Log's Records tab and its
 * CSV and Markdown files. The paper ledger settles every exit as its own row; a
 * trade that sold at two targets is still ONE trade with one result, so exits
 * are grouped here. A detail the trade never saved is null and is shown as "not
 * recorded": nothing is filled in after the fact.
 */
import type { LoggedTrade } from '../../types/trade';
import { TradeOutcome } from '../../types/enums';
import type { PaperAccount, PaperSettledTrade } from '../paper/paperCore';
import type { PaperTradeNotes } from '../paper/paperNotes';
import { EXIT_LABEL, paperTradeResults, type PaperOutcome } from '../paper/paperReadout';
import { isSimulatedTrade } from '../tracking/paperExecution';
import { fmtChartPrice } from '../../utils/axisPriceFormat';
import { parsePrice } from '../../utils/parsePrice';

export interface TradeExit { at: number; price: number; qty: number; reason: string; netUsd: number; feesUsd: number; r: number | null }
export interface TradeRecord {
    id: string;
    /** 1 is the first trade ever made. */
    number: number;
    kind: 'paper' | 'real';
    /** The paper account holds it, so a strategy or a lesson can be saved with it. */
    editable: boolean;
    coin: string;
    side: 'long' | 'short';
    result: PaperOutcome | 'open';
    strategy: string | null;
    timeframe: string | null;
    openedBy: string | null;
    orderType: 'market' | 'limit' | null;
    openedAt: number;
    closedAt: number | null;
    entry: number | null;
    exit: number | null;
    /** The stop and targets as first placed, when that was saved. */
    stop: number | null;
    targets: number[];
    qty: number | null;
    leverage: number | null;
    riskUsd: number | null;
    grossUsd: number | null;
    feesUsd: number | null;
    fundingUsd: number | null;
    netUsd: number | null;
    netR: number | null;
    returnOnMarginPct: number | null;
    /** Furthest price went for and against the trade, in R. */
    bestR: number | null;
    worstR: number | null;
    why: string | null;
    evidence: string | null;
    cancelIf: string | null;
    changes: NonNullable<PaperTradeNotes['changes']>;
    exits: TradeExit[];
    /** How it was won or lost, from the saved numbers only. */
    story: string;
    lesson: string | null;
}

export interface StrategyScore { strategy: string; trades: number; wins: number; losses: number; netUsd: number; averageR: number | null }

export const NOT_RECORDED = 'Not recorded';
/** Under this many finished trades a strategy's score says nothing yet. */
export const MIN_TRADES_TO_JUDGE = 5;

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);
const inR = (r: number): string => `${Math.abs(r).toFixed(1)}R`;

/** A slice's own planned risk. The ledger keeps R and net, never the risk itself. */
const riskOf = (exit: PaperSettledTrade): number =>
    (exit.rMultiple !== 0 && Number.isFinite(exit.rMultiple) ? Math.abs(exit.netPnlUsd / exit.rMultiple)
        : exit.stopLoss ? Math.abs(exit.entryPrice - exit.stopLoss) * (exit.closedQty ?? exit.qty) : 0);

const storyOf = (r: Omit<TradeRecord, 'story' | 'number'>): string => {
    const parts: string[] = [];
    if (r.exits.length > 0) {
        const steps = r.exits.map(e => `${e.reason.toLowerCase()} at ${fmtChartPrice(e.price)}`);
        parts.push(`${r.exits.length > 1 ? `Closed in ${r.exits.length} parts: ` : ''}${steps.join(', then ')}.`.replace(/^./, c => c.toUpperCase()));
    }
    if (r.result === 'open') return [...parts, parts.length > 0 ? 'The rest is still open.' : 'Still open.'].join(' ');
    if (r.result === 'loss' && (r.grossUsd ?? 0) > 0) parts.push('Price made money, but fees and funding turned it into a loss.');
    else if (r.result === 'loss' && r.bestR !== null) {
        parts.push(r.bestR < 0.3 ? `Price never went more than ${inR(r.bestR)} our way, so the entry did not work.`
            : `It was up ${inR(r.bestR)} at its best before it turned.`);
    }
    if (r.result === 'win' && r.bestR !== null && r.netR !== null) {
        parts.push(`It kept ${inR(r.netR)} of a best ${inR(Math.max(r.bestR, r.netR))}${r.worstR !== null && r.worstR > 0.05 ? `, after going ${inR(r.worstR)} against us` : ''}.`);
    }
    return parts.join(' ') || 'How it ended was not recorded.';
};

const paperRecord = (id: string, exits: PaperSettledTrade[], account: Pick<PaperAccount, 'positions'>): Omit<TradeRecord, 'number'> => {
    const open = account.positions.find(p => p.id === id);
    const [result] = exits.length > 0 ? paperTradeResults({ positions: account.positions, closedTrades: exits }) : [];
    const ordered = [...exits].sort((a, b) => a.closedAt - b.closedAt);
    // The last page written knows every plan change; an earlier exit does not.
    const base = open ?? ordered[ordered.length - 1];
    const notes = base.notes ?? {};
    const long = base.side === 'long';
    const closedQty = sum(exits.map(e => e.closedQty ?? e.qty));
    const riskUsd = notes.plan?.riskUsd ?? (sum(exits.map(riskOf)) + (open?.riskUsd ?? 0));
    const stop = notes.plan?.stopLoss ?? base.stopLoss ?? null;
    const distance = stop === null ? 0 : Math.abs(base.entryPrice - stop);
    const moved = (price: number | undefined, towards: 1 | -1): number | null =>
        (price === undefined || distance === 0 ? null : Math.max(0, ((price - base.entryPrice) * (long ? 1 : -1) * towards) / distance));
    const netUsd = result ? result.usd : null;
    const draft: Omit<TradeRecord, 'story' | 'number'> = {
        id, kind: 'paper', editable: false, coin: base.symbol, side: base.side,
        result: open || !result ? 'open' : result.outcome,
        strategy: notes.strategy ?? base.skillSlug ?? null,
        timeframe: notes.timeframe ?? null, openedBy: notes.openedBy ?? null, orderType: notes.orderType ?? null,
        openedAt: base.openedAt, closedAt: open ? null : ordered[ordered.length - 1]?.closedAt ?? null,
        entry: base.entryPrice, exit: result?.exitPrice ?? null, stop,
        // Without a saved plan the filled targets are the only ones known.
        targets: notes.plan?.takeProfits ?? [...new Set([...ordered.flatMap(e => e.takeProfits ?? []), ...(open?.takeProfits ?? [])])],
        qty: notes.plan?.qty ?? closedQty + (open?.qty ?? 0),
        leverage: base.leverage, riskUsd: riskUsd > 0 ? riskUsd : null,
        grossUsd: result ? sum(exits.map(e => e.grossPnlUsd)) : null,
        feesUsd: result ? sum(exits.map(e => e.feesUsd)) : null,
        fundingUsd: result ? sum(exits.map(e => e.fundingPaidUsd)) : null,
        netUsd, netR: netUsd !== null && riskUsd > 0 ? netUsd / riskUsd : null,
        returnOnMarginPct: result?.roePct ?? null,
        bestR: moved(long ? notes.move?.high : notes.move?.low, 1),
        worstR: moved(long ? notes.move?.low : notes.move?.high, -1),
        why: base.thesis ?? null, evidence: notes.evidence ?? null, cancelIf: notes.cancelIf ?? null, changes: notes.changes ?? [],
        exits: ordered.map(e => ({
            at: e.closedAt, price: e.exitPrice, qty: e.closedQty ?? e.qty, reason: EXIT_LABEL[e.exitReason],
            netUsd: e.netPnlUsd, feesUsd: e.feesUsd, r: Number.isFinite(e.rMultiple) ? e.rMultiple : null,
        })),
        lesson: notes.lesson ?? null,
    };
    return { ...draft, story: storyOf(draft) };
};

/** A trade the trader logged from a real account: what the journal row knows. */
const loggedRecord = (t: LoggedTrade): Omit<TradeRecord, 'number'> => {
    const a = t.analysis as LoggedTrade['analysis'] | null | undefined;
    const time = (iso: string | undefined): number | null => {
        const at = iso ? Date.parse(iso) : NaN;
        return Number.isFinite(at) ? at : null;
    };
    const price = (text: unknown): number | null => {
        const value = text === undefined || text === null ? NaN : parsePrice(String(text));
        return Number.isFinite(value) ? value : null;
    };
    const closedAt = time(t.outcomeResolvedAt) ?? time(t.timestamp);
    const draft: Omit<TradeRecord, 'story' | 'number'> = {
        id: t.id, kind: 'real', editable: false, coin: a?.coinName || NOT_RECORDED, side: a?.direction === 'Short' ? 'short' : 'long',
        result: t.outcome === TradeOutcome.WIN ? 'win' : 'loss',
        strategy: a?.activeStrategies?.[0] || a?.strategy || null,
        timeframe: a?.chartInterval ?? null, openedBy: null, orderType: null,
        openedAt: time(t.decidedAt) ?? time(t.timestamp) ?? 0, closedAt,
        entry: price(a?.entryPoints?.[0]?.price), exit: null, stop: price(a?.stopLoss),
        targets: (a?.takeProfit ?? []).flatMap(tp => price(tp.price) ?? []),
        qty: null, leverage: t.leverage ?? null, riskUsd: null, grossUsd: null, feesUsd: null, fundingUsd: null,
        netUsd: t.pnlAmount ?? null, netR: t.realizedR ?? t.rMultiple ?? null, returnOnMarginPct: t.pnlPercent ?? null,
        bestR: null, worstR: null, why: null, evidence: null, cancelIf: null, changes: [], exits: [], lesson: t.postMortem ?? null,
    };
    const mistakes = (t.mistakeTags ?? []).map(tag => tag.replace(/_/g, ' '));
    return { ...draft, story: mistakes.length > 0 ? `Mistakes you marked: ${mistakes.join(', ')}.` : storyOf(draft) };
};

/** Every trade, newest first: finished ones with their result, held ones as open. */
export const buildTradeRecords = (
    account: Pick<PaperAccount, 'positions' | 'closedTrades' | 'pastTrades'> | null,
    logged: readonly LoggedTrade[],
): TradeRecord[] => {
    const exits = new Map<string, PaperSettledTrade[]>();
    const seen = new Set<string>();
    // The account's copy comes first: a lesson is added there. The journal's fills any gap.
    const fromJournal = logged.flatMap(t => (t.paper ? [{ leverage: 1, symbol: t.analysis?.coinName ?? '', ...t.paper } as PaperSettledTrade] : []));
    for (const row of [...(account?.closedTrades ?? []), ...(account?.pastTrades ?? []), ...fromJournal]) {
        const key = `${row.positionId}|${row.exitReason}|${row.closedAt}`;
        if (seen.has(key)) continue;
        seen.add(key);
        exits.set(row.positionId, [...(exits.get(row.positionId) ?? []), row]);
    }
    const positions = account?.positions ?? [];
    const held = new Set([...positions.map(p => p.id), ...[...(account?.closedTrades ?? []), ...(account?.pastTrades ?? [])].map(t => t.positionId)]);
    const ids = new Set([...exits.keys(), ...positions.map(p => p.id)]);
    const real = logged.filter(t => !t.paper && !isSimulatedTrade(t) && (t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS));
    return [
        ...[...ids].map(id => paperRecord(id, exits.get(id) ?? [], { positions })),
        ...real.map(loggedRecord),
    ].sort((a, b) => a.openedAt - b.openedAt).map((r, i) => ({ ...r, number: i + 1, editable: held.has(r.id) })).reverse();
};

/** The latest finished paper trades for an agent: what it needs to write the lesson. */
export const recentTradesForAgent = (account: Pick<PaperAccount, 'positions' | 'closedTrades'>): Array<Record<string, unknown>> =>
    buildTradeRecords(account, []).filter(r => r.result !== 'open').slice(0, 3).map(r => ({
        position_id: r.id, symbol: r.coin, side: r.side, result: r.result, netUsd: Math.round((r.netUsd ?? 0) * 100) / 100,
        strategy: r.strategy ?? NOT_RECORDED, lesson: r.lesson ? 'saved' : 'missing',
    }));

/** Each strategy's finished trades, the most used first. */
export const strategyScores = (records: readonly TradeRecord[]): StrategyScore[] => {
    const groups = new Map<string, TradeRecord[]>();
    for (const r of records) {
        if (r.result === 'open') continue;
        const key = r.strategy ?? NOT_RECORDED;
        groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    return [...groups].map(([strategy, rows]) => {
        const rs = rows.flatMap(r => r.netR ?? []);
        return {
            strategy, trades: rows.length,
            wins: rows.filter(r => r.result === 'win').length, losses: rows.filter(r => r.result === 'loss').length,
            netUsd: sum(rows.map(r => r.netUsd ?? 0)), averageR: rs.length > 0 ? sum(rs) / rs.length : null,
        };
    }).sort((a, b) => b.trades - a.trades || b.netUsd - a.netUsd);
};
