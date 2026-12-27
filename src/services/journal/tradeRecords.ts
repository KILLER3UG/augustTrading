/**
 * tradeRecords — one record per trade, for the Trade Log's Records tab and its
 * CSV and Markdown files. The paper ledger settles every exit as its own row; a
 * trade that sold at two targets is still ONE trade with one result, so exits
 * are grouped here. A detail the trade never saved is null and is shown as "not
 * recorded": nothing is filled in after the fact, and any pre-trade field
 * backfilled after a close is explicitly tagged in `postHocFields`.
 */
import type { LoggedTrade, TradeIndicatorSnapshot, TradeOutcomeAttribution } from '../../types/trade';
import { TradeOutcome } from '../../types/enums';
import type { PaperAccount, PaperSettledTrade } from '../paper/paperCore';
import type { PaperTradeNotes, PostHocField } from '../paper/paperNotes';
import { analyzeTradeOutcomePatterns } from '../paper/paperIndicatorAttribution';
import { tickPriceMoveOf } from '../paper/paperPriceMove';
import { EXIT_LABEL, paperTradeResults, type PaperOutcome } from '../paper/paperReadout';
import { isSimulatedTrade } from '../tracking/paperExecution';
import { fmtChartPrice } from '../../utils/axisPriceFormat';
import { countedOutcome, isPartlyClosed } from '../../utils/countedResult';
import { parsePrice } from '../../utils/parsePrice';

export interface TradeExit {
    at: number;
    price: number;
    qty: number;
    reason: string;
    netUsd: number;
    feesUsd: number;
    r: number | null;
}

export interface TradeRecord {
    id: string;
    /** Profile that owns this record when viewing all profiles together. */
    profileUsername?: string;
    /** 1 is the first trade ever made. */
    number: number;
    kind: 'paper' | 'real';
    /** The paper account holds it, so a strategy or a lesson can be saved with it. */
    editable: boolean;
    coin: string;
    side: 'long' | 'short';
    /** While part of the trade is open this is the result so far, and 'open' means nothing was closed yet. */
    result: PaperOutcome | 'open';
    stillOpen: boolean;
    strategy: string | null;
    timeframe: string | null;
    openedBy: string | null;
    closedBy: string | null;
    closeReason: string | null;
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
    /** 'ticks' covers every live tick; 'candles' reflects complete bars inside the hold only. */
    moveSource: 'ticks' | 'candles' | null;
    movePartial: boolean;
    why: string | null;
    evidence: string | null;
    cancelIf: string | null;
    /** Pre-trade fields added via annotate AFTER a close (never disguised as original plan). */
    postHocFields: PostHocField[];
    changes: NonNullable<PaperTradeNotes['changes']>;
    exits: TradeExit[];
    /** How it was won or lost, from the saved numbers only. */
    story: string;
    indicatorsAtEntry: TradeIndicatorSnapshot | null;
    indicatorsAtExit: TradeIndicatorSnapshot | null;
    attribution: TradeOutcomeAttribution | null;
    lesson: string | null;
}

export interface StrategyScore {
    strategy: string;
    trades: number;
    wins: number;
    losses: number;
    evens: number;
    netUsd: number;
    averageR: number | null;
}

export const NOT_RECORDED = 'Not recorded';
/** Under this many trades a strategy's score says nothing yet. */
export const MIN_TRADES_TO_JUDGE = 5;

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);
const inR = (r: number): string => `${Math.abs(r).toFixed(1)}R`;

/** A slice's own planned risk. The ledger keeps R and net, never the risk itself. */
const riskOf = (exit: PaperSettledTrade): number =>
    (exit.rMultiple !== 0 && Number.isFinite(exit.rMultiple) ? Math.abs(exit.netPnlUsd / exit.rMultiple)
        : exit.stopLoss ? Math.abs(exit.entryPrice - exit.stopLoss) * (exit.closedQty ?? exit.qty) : 0);

const exitLabelOf = (exit: PaperSettledTrade): string => {
    if (exit.exitReason === 'manual_close') {
        const who = exit.notes?.closedBy?.trim();
        const base = who === 'early_exit_rule'
            ? 'Early exit'
            : (who && who !== 'trader' ? `Closed by ${who}` : EXIT_LABEL.manual_close);
        const why = exit.notes?.closeReason?.trim();
        return why ? `${base} (${why})` : base;
    }
    return EXIT_LABEL[exit.exitReason];
};

const storyOf = (r: Omit<TradeRecord, 'story' | 'number'>): string => {
    const parts: string[] = [];
    if (r.exits.length > 0) {
        const steps = r.exits.map(e => `${e.reason.charAt(0).toLowerCase()}${e.reason.slice(1)} at ${fmtChartPrice(e.price)}`);
        parts.push(`${r.exits.length > 1 ? `Closed in ${r.exits.length} parts: ` : ''}${steps.join(', then ')}.`.replace(/^./, c => c.toUpperCase()));
    }
    if (r.stillOpen) return [...parts, parts.length > 0 ? 'The rest is still open.' : 'Still open.'].join(' ');
    const fullHoldMeasured = r.moveSource === 'ticks' || (r.moveSource === 'candles' && !r.movePartial);
    if (r.result === 'loss' && (r.grossUsd ?? 0) > 0) {
        parts.push('Price made money, but fees and funding turned it into a loss.');
    } else if (r.result === 'loss' && r.bestR !== null) {
        if (fullHoldMeasured) {
            parts.push(r.bestR < 0.3
                ? `Price never went more than ${inR(r.bestR)} our way, so the entry did not work.`
                : `It was up ${inR(r.bestR)} at its best before it turned.`);
        } else {
            parts.push(`In complete candles during the hold (entry/exit bars excluded), it reached at least ${inR(r.bestR)} our way before turning.`);
        }
    }
    if (r.result === 'win' && r.bestR !== null && r.netR !== null) {
        const kept = `It kept ${inR(r.netR)} of a best ${inR(Math.max(r.bestR, r.netR))}${r.worstR !== null && r.worstR > 0.05 ? `, after going ${inR(r.worstR)} against us` : ''}`;
        parts.push(fullHoldMeasured ? `${kept}.` : `${kept} (complete candles inside the hold; entry/exit bars excluded).`);
    }
    return parts.join(' ') || 'How it ended was not recorded.';
};

const paperRecord = (
    id: string,
    exits: PaperSettledTrade[],
    account: Pick<PaperAccount, 'positions'>,
    incompleteFromJournal: boolean,
): Omit<TradeRecord, 'number'> => {
    const open = account.positions.find(p => p.id === id);
    const stillOpen = Boolean(open) || incompleteFromJournal;
    const [result] = exits.length > 0 ? paperTradeResults({ positions: account.positions, closedTrades: exits }) : [];
    const ordered = [...exits].sort((a, b) => a.closedAt - b.closedAt);
    // The last page written knows every plan change; an earlier exit does not.
    const base = open ?? ordered[ordered.length - 1];
    const notes = base.notes ?? {};
    const long = base.side === 'long';
    const closedQty = sum(exits.map(e => e.closedQty ?? e.qty));
    const riskUsd = notes.plan?.riskUsd ?? (sum(exits.map(riskOf)) + (open?.riskUsd ?? 0));
    const stop = notes.plan?.stopLoss ?? base.entryContext?.initialStopLoss ?? base.stopLoss ?? null;
    const distance = stop === null ? 0 : Math.abs(base.entryPrice - stop);
    const moved = (price: number | undefined, towards: 1 | -1): number | null =>
        (price === undefined || distance === 0 ? null : Math.max(0, ((price - base.entryPrice) * (long ? 1 : -1) * towards) / distance));

    // Prefer exact tick-tracked extremes captured during the hold (including open position);
    // fall back to stored candle move (honestly marked partial when entry/exit bars were omitted).
    const tickMove = tickPriceMoveOf(ordered, open);
    const move = tickMove ?? notes.move ?? null;
    const moveSource = move ? (move.source ?? (tickMove ? 'ticks' : 'candles')) : null;
    const movePartial = move ? (move.partial ?? (moveSource === 'candles')) : false;

    const indicatorsAtEntry = base.entryContext?.indicatorsAtEntry ?? ordered.find(e => e.entryContext?.indicatorsAtEntry)?.entryContext?.indicatorsAtEntry ?? null;
    const indicatorsAtExit = stillOpen ? null : (ordered[ordered.length - 1]?.indicatorsAtExit ?? null);
    const netUsd = result ? result.usd : null;
    const bestR = moved(long ? move?.high : move?.low, 1);
    const worstR = moved(long ? move?.low : move?.high, -1);
    const closeReason = notes.closeReason ?? ordered.find(e => e.notes?.closeReason)?.notes?.closeReason ?? null;
    const resKey: 'win' | 'loss' | 'even' | 'open' = result ? result.outcome : 'open';
    const grossUsd = result ? sum(exits.map(e => e.grossPnlUsd)) : null;
    const attribution = analyzeTradeOutcomePatterns({
        side: base.side,
        // Why it won or lost waits for the final result.
        outcome: stillOpen ? 'open' : resKey,
        grossPnlUsd: grossUsd,
        netPnlUsd: netUsd,
        exitReason: ordered[ordered.length - 1]?.exitReason ?? null,
        closeReason,
        mfeR: movePartial ? null : bestR,
        maeR: movePartial ? null : worstR,
        entryIndicators: indicatorsAtEntry ?? undefined,
        exitIndicators: indicatorsAtExit ?? undefined,
    }) ?? null;
    const draft: Omit<TradeRecord, 'story' | 'number'> = {
        id, kind: 'paper', editable: false, coin: base.symbol, side: base.side,
        result: resKey,
        stillOpen: stillOpen || !result,
        strategy: notes.strategy ?? null,
        timeframe: notes.timeframe ?? null,
        openedBy: notes.openedBy ?? null,
        closedBy: notes.closedBy ?? ordered.find(e => e.notes?.closedBy)?.notes?.closedBy ?? null,
        closeReason,
        orderType: notes.orderType ?? null,
        openedAt: base.openedAt,
        closedAt: stillOpen ? null : ordered[ordered.length - 1]?.closedAt ?? null,
        entry: base.entryPrice,
        exit: result?.exitPrice ?? null,
        stop,
        // Without a saved plan the filled targets are the only ones known.
        targets: notes.plan?.takeProfits
            ?? base.entryContext?.initialTakeProfits
            ?? [...new Set([...ordered.flatMap(e => e.takeProfits ?? []), ...(open?.takeProfits ?? [])])],
        qty: notes.plan?.qty ?? closedQty + (open?.qty ?? 0),
        leverage: base.leverage,
        riskUsd: riskUsd > 0 ? riskUsd : null,
        grossUsd,
        feesUsd: result ? sum(exits.map(e => e.feesUsd)) : null,
        fundingUsd: result ? sum(exits.map(e => e.fundingPaidUsd)) : null,
        netUsd,
        netR: netUsd !== null && riskUsd > 0 ? netUsd / riskUsd : null,
        returnOnMarginPct: result?.roePct ?? null,
        bestR,
        worstR,
        moveSource,
        movePartial,
        why: base.thesis ?? null,
        evidence: notes.evidence ?? null,
        cancelIf: notes.cancelIf ?? null,
        postHocFields: notes.postHocFields ?? [],
        changes: notes.changes ?? [],
        exits: ordered.map(e => ({
            at: e.closedAt,
            price: e.exitPrice,
            qty: e.closedQty ?? e.qty,
            reason: exitLabelOf(e),
            netUsd: e.netPnlUsd,
            feesUsd: e.feesUsd,
            r: Number.isFinite(e.rMultiple) ? e.rMultiple : null,
        })),
        indicatorsAtEntry,
        indicatorsAtExit,
        attribution,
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
    const stillOpen = isPartlyClosed(t);
    const closedAt = stillOpen ? null : time(t.outcomeResolvedAt) ?? time(t.timestamp);
    const counted = countedOutcome(t);
    const result: PaperOutcome = counted === TradeOutcome.WIN
        ? 'win'
        : counted === TradeOutcome.BREAKEVEN
            ? 'even'
            : 'loss';
    const indicatorsAtEntry = t.indicatorsAtEntry ?? null;
    const indicatorsAtExit = t.indicatorsAtExit ?? null;
    const attribution = analyzeTradeOutcomePatterns({
        side: a?.direction === 'Short' ? 'short' : 'long',
        outcome: stillOpen ? 'open' : result,
        netPnlUsd: t.pnlAmount ?? null,
        mfeR: t.resolutionRecord?.mfeR ?? null,
        maeR: t.resolutionRecord?.maeR !== undefined ? Math.abs(t.resolutionRecord.maeR) : null,
        entryIndicators: indicatorsAtEntry ?? undefined,
        exitIndicators: indicatorsAtExit ?? undefined,
    }) ?? null;
    const draft: Omit<TradeRecord, 'story' | 'number'> = {
        id: t.id, kind: 'real', editable: false,
        coin: a?.coinName || NOT_RECORDED,
        side: a?.direction === 'Short' ? 'short' : 'long',
        result,
        stillOpen,
        strategy: a?.activeStrategies?.[0] || a?.strategy || null,
        timeframe: a?.chartInterval ?? null,
        openedBy: null, closedBy: null, closeReason: null, orderType: null,
        openedAt: time(t.decidedAt) ?? time(t.timestamp) ?? 0,
        closedAt,
        entry: price(a?.entryPoints?.[0]?.price),
        exit: null,
        stop: price(a?.stopLoss),
        targets: (a?.takeProfit ?? []).flatMap(tp => price(tp.price) ?? []),
        qty: null, leverage: t.leverage ?? null,
        riskUsd: null, grossUsd: null, feesUsd: null, fundingUsd: null,
        netUsd: t.pnlAmount ?? null,
        netR: t.realizedR ?? t.rMultiple ?? null,
        returnOnMarginPct: t.pnlPercent ?? null,
        bestR: null, worstR: null, moveSource: null, movePartial: false,
        why: null, evidence: null, cancelIf: null, postHocFields: [],
        changes: [], exits: [],
        indicatorsAtEntry,
        indicatorsAtExit,
        attribution,
        lesson: t.postMortem ?? null,
    };
    const mistakes = (t.mistakeTags ?? []).map(tag => tag.replace(/_/g, ' '));
    return { ...draft, story: mistakes.length > 0 ? `Mistakes you marked: ${mistakes.join(', ')}.` : storyOf(draft) };
};

/** Every trade, newest first. Partly closed ones have their result so far, untouched ones are open. */
export const buildTradeRecords = (
    account: Pick<PaperAccount, 'positions' | 'closedTrades' | 'pastTrades'> | null,
    logged: readonly LoggedTrade[],
): TradeRecord[] => {
    const exits = new Map<string, PaperSettledTrade[]>();
    const seen = new Set<string>();
    const incompleteJournalIds = new Set<string>();

    // Account closed/past ledger comes first (lessons and notes live there).
    // Journal rows fill gaps, keeping `paperStillOpen` flags intact so a reset
    // never marks a half-sold trade as finished.
    const fromJournal: PaperSettledTrade[] = [];
    for (const t of logged) {
        if (!t.paper) continue;
        if (t.paperStillOpen) incompleteJournalIds.add(t.paper.positionId);
        const slices = t.paperExits && t.paperExits.length > 0 ? t.paperExits : [t.paper];
        for (const s of slices) {
            fromJournal.push({ leverage: t.leverage ?? 1, symbol: t.analysis?.coinName ?? '', ...s } as PaperSettledTrade);
        }
    }
    const accountClosedIds = new Set([
        ...(account?.closedTrades ?? []).map(t => t.positionId),
        ...(account?.pastTrades ?? []).map(t => t.positionId),
    ]);
    for (const row of [...(account?.closedTrades ?? []), ...(account?.pastTrades ?? []), ...fromJournal]) {
        const key = `${row.positionId}|${row.exitReason}|${row.closedAt}|${row.closedQty ?? row.qty}`;
        if (seen.has(key)) continue;
        seen.add(key);
        exits.set(row.positionId, [...(exits.get(row.positionId) ?? []), row]);
    }
    const positions = account?.positions ?? [];
    const held = new Set([
        ...positions.map(p => p.id),
        ...accountClosedIds,
    ]);
    const ids = new Set([...exits.keys(), ...positions.map(p => p.id)]);
    const real = logged.filter(t =>
        !t.paper
        && !isSimulatedTrade(t)
        && [TradeOutcome.WIN, TradeOutcome.LOSS, TradeOutcome.BREAKEVEN].includes(countedOutcome(t)),
    );
    return [
        ...[...ids].map(id => {
            // If the account's own closed/past ledger finished it (not in positions),
            // it is complete; otherwise respect `paperStillOpen` from the journal.
            const incomplete = !accountClosedIds.has(id) && incompleteJournalIds.has(id);
            return paperRecord(id, exits.get(id) ?? [], { positions }, incomplete);
        }),
        ...real.map(loggedRecord),
    ].sort((a, b) => a.openedAt - b.openedAt)
        .map((r, i) => ({ ...r, number: i + 1, editable: held.has(r.id) }))
        .reverse();
};

/** The latest finished paper trades for an agent (sorted by close time): what it needs to write the lesson. */
export const recentTradesForAgent = (
    account: Pick<PaperAccount, 'positions' | 'closedTrades' | 'pastTrades'>,
): Array<Record<string, unknown>> =>
    buildTradeRecords(account, [])
        .filter(r => !r.stillOpen)
        .sort((a, b) => (b.closedAt ?? b.openedAt) - (a.closedAt ?? a.openedAt))
        .slice(0, 3)
        .map(r => ({
            position_id: r.id,
            symbol: r.coin,
            side: r.side,
            result: r.result,
            netUsd: Math.round((r.netUsd ?? 0) * 100) / 100,
            strategy: r.strategy ?? NOT_RECORDED,
            lesson: r.lesson ? 'saved' : 'missing',
        }));

/** Each strategy's trades that have a result, the most used first. Partly closed trades count with their result so far. */
export const strategyScores = (records: readonly TradeRecord[]): StrategyScore[] => {
    const groups = new Map<string, TradeRecord[]>();
    for (const r of records) {
        if (r.result === 'open') continue;
        const key = r.strategy
            ? (r.postHocFields.includes('strategy') ? `${r.strategy} (added after close)` : r.strategy)
            : NOT_RECORDED;
        groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    return [...groups].map(([strategy, rows]) => {
        const rs = rows.flatMap(r => r.netR ?? []);
        return {
            strategy,
            trades: rows.length,
            wins: rows.filter(r => r.result === 'win').length,
            losses: rows.filter(r => r.result === 'loss').length,
            evens: rows.filter(r => r.result === 'even').length,
            netUsd: sum(rows.map(r => r.netUsd ?? 0)),
            averageR: rs.length > 0 ? sum(rs) / rs.length : null,
        };
    }).sort((a, b) => b.trades - a.trades || b.netUsd - a.netUsd);
};
