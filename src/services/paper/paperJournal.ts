/**
 * paperJournal — the one bridge from the broker's authoritative closed ledger
 * to the Trade Log.
 *
 * One broker position = ONE Trade Log row, even when it scales out across
 * multiple partial TP/SL slices. If part of a position is still open in the
 * broker, the row stays `PENDING` (`paperStillOpen: true`) so partial closes
 * never inflate the finished win/loss tally.
 *
 * The paper/live axis is the EXISTING `simulated?: boolean` field, read through
 * `isSimulatedTrade`. `TradeSource` stays what it means ('manual'|'imported'|
 * 'signal' — row provenance); overloading it with 'paper'|'live' would create
 * a second source of truth for the same distinction.
 */

import type { LoggedTrade, PaperTradeRecord } from '../../types/trade';
import type { PaperSettledTrade } from './paperCore';
import {
    PAPER_MAKER_FEE_BPS,
    PAPER_STOP_SLIPPAGE_BPS,
    PAPER_TAKER_FEE_BPS,
} from './paperCore';
import { isSimulatedTrade } from '../tracking/paperExecution';
import { TradeOutcome } from '../../types/enums';
import { plannedRiskRewardSigned, targetsByDistance } from '../../utils/riskReward';
import { computePaperExcursion, humanHoldingDuration } from './paperExcursion';
import { formatEntryIndicatorsForMarketConditions } from './paperIndicatorAttribution';

export type PaperSource = 'paper' | 'live';

/** Legacy placeholder strategy string written before skill-slug attribution. */
export const LEGACY_PAPER_STRATEGY = 'paper_broker_simulation';

/** The derived Paper|Live label. Legacy/human rows default to live. */
export const paperSourceOf = (
    trade: { simulated?: boolean; analysis?: { simulated?: boolean } | null } | null | undefined,
): PaperSource => isSimulatedTrade(trade) ? 'paper' : 'live';

/** Kept as an explicit named export so a probe can pin the backward-compat rule. */
export const legacyRowsAreLive = (): PaperSource => paperSourceOf({});

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;
const finitePos = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** Planned R:R from the broker's own levels (nearest target ÷ stop). Returns
 *  `undefined` when stop/targets are absent or the stop sits on the profit side. */
const paperPlannedRr = (
    settlement: Pick<PaperTradeRecord, 'side' | 'entryPrice' | 'stopLoss' | 'takeProfits'>,
): number | undefined => {
    if (
        settlement.stopLoss === undefined
        || !Number.isFinite(settlement.entryPrice)
        || !Number.isFinite(settlement.stopLoss)
        || settlement.entryPrice <= 0
        || settlement.stopLoss <= 0
    ) {
        return undefined;
    }
    const { ratio } = plannedRiskRewardSigned({
        entry: settlement.entryPrice,
        stopLoss: settlement.stopLoss,
        takeProfits: settlement.takeProfits ?? [],
        direction: settlement.side === 'long' ? 'Long' : 'Short',
    });
    return ratio > 0 ? ratio : undefined;
};

type SliceWithSymbol = PaperTradeRecord & { symbol?: string; leverage?: number; notes?: { strategy?: string } };

const sliceKey = (s: PaperTradeRecord): string =>
    `${s.positionId}|${s.exitReason}|${s.closedAt}|${s.closedQty ?? s.qty}|${s.exitPrice}`;

const normalizeSlices = (slices: readonly SliceWithSymbol[]): SliceWithSymbol[] => {
    const seen = new Set<string>();
    const out: SliceWithSymbol[] = [];
    for (const s of slices) {
        const key = sliceKey(s);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(s);
    }
    return out.sort((a, b) => a.closedAt - b.closedAt);
};

const outcomeForPaper = (netPnlUsd: number, stillOpen: boolean): TradeOutcome => {
    if (stillOpen) return TradeOutcome.PENDING;
    if (Math.abs(netPnlUsd) < 0.005) return TradeOutcome.BREAKEVEN;
    return netPnlUsd > 0 ? TradeOutcome.WIN : TradeOutcome.LOSS;
};

/** Aggregate one or more broker exit slices for ONE position into ONE journal row. */
export const paperPositionToLoggedTrade = (
    rawExits: readonly SliceWithSymbol[],
    stillOpen: boolean = false,
    fallback?: { coinName?: string; leverage?: number; existing?: LoggedTrade; existingRows?: readonly LoggedTrade[] },
): LoggedTrade => {
    const exits = normalizeSlices(rawExits);
    const first = exits[0];
    const last = exits[exits.length - 1];

    const symbol = exits.find(e => e.symbol)?.symbol || fallback?.coinName || 'Unknown';
    const leverage = exits.find(e => finitePos(e.leverage))?.leverage ?? fallback?.leverage;
    const totalClosedQty = round6(exits.reduce((sum, e) => sum + (e.closedQty ?? e.qty), 0));
    const weightedExitPrice = totalClosedQty > 0
        ? exits.reduce((sum, e) => sum + e.exitPrice * (e.closedQty ?? e.qty), 0) / totalClosedQty
        : last.exitPrice;
    const grossPnlUsd = round2(exits.reduce((sum, e) => sum + e.grossPnlUsd, 0));
    const feesUsd = round2(exits.reduce((sum, e) => sum + e.feesUsd, 0));
    const fundingPaidUsd = round2(exits.reduce((sum, e) => sum + e.fundingPaidUsd, 0));
    const netPnlUsd = round2(exits.reduce((sum, e) => sum + e.netPnlUsd, 0));

    const entryContext = exits.find(e => e.entryContext?.indicatorsAtEntry)?.entryContext ?? exits.find(e => e.entryContext)?.entryContext;
    const indicatorsAtEntry = entryContext?.indicatorsAtEntry;
    const indicatorsAtExit = stillOpen ? undefined : last.indicatorsAtExit;
    const stopLoss = entryContext?.initialStopLoss ?? exits.find(e => finitePos(e.stopLoss))?.stopLoss;
    const allTargets = targetsByDistance(
        first.entryPrice,
        [...(entryContext?.initialTakeProfits ?? []), ...exits.flatMap(e => e.takeProfits ?? [])],
    );
    // Use the broker's qty-weighted slice R as primary: `paperCore` measures
    // each slice against original entry `riskUsd` (invariant across partial
    // scale-outs and immune to later stop trails). Fall back to price-derived
    // stop distance only when slices carry no risk-derived R and stop is valid.
    const hasSliceR = exits.some(e => typeof e.rMultiple === 'number' && Number.isFinite(e.rMultiple) && e.rMultiple !== 0);
    const weightedSliceR = totalClosedQty > 0
        ? exits.reduce((sum, e) => sum + (Number.isFinite(e.rMultiple) ? e.rMultiple : 0) * (e.closedQty ?? e.qty), 0) / totalClosedQty
        : (Number.isFinite(last.rMultiple) ? last.rMultiple : 0);
    const validLossStop = finitePos(stopLoss)
        && (first.side === 'long' ? (stopLoss as number) < first.entryPrice : (stopLoss as number) > first.entryPrice);
    const totalRiskUsd = validLossStop && totalClosedQty > 0
        ? Math.abs(first.entryPrice - (stopLoss as number)) * totalClosedQty
        : 0;
    const rMultiple = round4(
        hasSliceR ? weightedSliceR : (totalRiskUsd > 0 ? netPnlUsd / totalRiskUsd : weightedSliceR),
    );

    const highs = exits.map(e => e.highPrice).filter(finitePos);
    const lows = exits.map(e => e.lowPrice).filter(finitePos);
    const anchors = [first.entryPrice, ...exits.map(e => e.exitPrice)].filter(finitePos);
    const highPrice = highs.length > 0 ? Math.max(...highs, ...anchors) : undefined;
    const lowPrice = lows.length > 0 ? Math.min(...lows, ...anchors) : undefined;

    const skillSlug = exits.find(e => e.skillSlug?.trim())?.skillSlug?.trim();
    const thesis = exits.find(e => e.thesis?.trim())?.thesis?.trim();
    const openedAt = Math.min(...exits.map(e => e.openedAt));
    const closedAt = Math.max(...exits.map(e => e.closedAt));

    const closedNotional = totalClosedQty * first.entryPrice;
    const closedMargin = finitePos(leverage) && closedNotional > 0 ? closedNotional / leverage : 0;
    const pnlPercent = closedMargin > 0 ? round2((netPnlUsd / closedMargin) * 100) : undefined;
    const costR = totalRiskUsd > 0 ? round4((feesUsd + fundingPaidUsd) / totalRiskUsd) : undefined;

    const combinedPaper: PaperTradeRecord & { symbol?: string; leverage?: number } = {
        positionId: first.positionId,
        side: first.side,
        qty: totalClosedQty,
        closedQty: totalClosedQty,
        entryPrice: first.entryPrice,
        exitPrice: weightedExitPrice,
        grossPnlUsd,
        feesUsd,
        fundingPaidUsd,
        netPnlUsd,
        rMultiple,
        exitReason: last.exitReason,
        ...(stopLoss !== undefined ? { stopLoss } : {}),
        ...(allTargets.length > 0 ? { takeProfits: allTargets } : {}),
        openedAt,
        closedAt,
        ...(highPrice !== undefined ? { highPrice } : {}),
        ...(lowPrice !== undefined ? { lowPrice } : {}),
        ...(entryContext ? { entryContext } : {}),
        ...(indicatorsAtExit ? { indicatorsAtExit } : {}),
        ...(skillSlug ? { skillSlug } : {}),
        ...(thesis ? { thesis } : {}),
        ...(symbol !== 'Unknown' ? { symbol } : {}),
        ...(leverage !== undefined ? { leverage } : {}),
    };

    const exitIsMaker = last.exitReason === 'tp';
    const feeBps = exitIsMaker ? PAPER_MAKER_FEE_BPS : PAPER_TAKER_FEE_BPS;
    const slippageBps = last.exitReason === 'sl' ? PAPER_STOP_SLIPPAGE_BPS : 0;
    const createdAt = new Date(openedAt).toISOString();
    const closedIso = new Date(closedAt).toISOString();

    const existingRows = fallback?.existingRows && fallback.existingRows.length > 0
        ? fallback.existingRows
        : (fallback?.existing ? [fallback.existing] : []);
    // Preserve an explicit stored 0 (e.g. inverted SL); otherwise compute from levels.
    const existingRr = existingRows.find(r => typeof r.analysis?.rrRatio === 'number' && Number.isFinite(r.analysis.rrRatio))?.analysis?.rrRatio;
    const rrRatio = existingRr !== undefined ? existingRr : paperPlannedRr(combinedPaper);

    const notedStrategy = exits.find(e => e.notes?.strategy?.trim())?.notes?.strategy?.trim();
    const existingStrategy = existingRows
        .map(r => r.analysis?.strategy)
        .find(s => Boolean(s && s !== LEGACY_PAPER_STRATEGY));
    const strategy = notedStrategy ?? skillSlug ?? existingStrategy ?? '';

    // Preserve a genuine post-mortem written by a review on ANY collapsed row,
    // while stripping the old legacy copy where `paperJournal` stuffed `thesis` into `postMortem`.
    const postMortemHost = existingRows.find(r =>
        Boolean(r.postMortem?.trim()
            && (r.postMortemCreatedAt || r.postMortemModel || r.postMortem.trim() !== thesis)),
    );

    const excursion = computePaperExcursion({ paper: combinedPaper, paperExits: exits });
    const levFactor = finitePos(leverage) ? leverage : 1;
    const leveragedMfePct = excursion ? round2(excursion.mfePct * levFactor) : undefined;
    const leveragedMaePct = excursion ? round2(excursion.maePct * levFactor) : undefined;
    const durationMs = Math.max(0, closedAt - openedAt);
    const durationText = humanHoldingDuration(openedAt, closedAt);

    // Spread all existing rows (oldest -> newest priority on primary) so user
    // corrections, discipline tags, rootCauseClass, tradeType, etc. survive re-sync.
    const preserved: Partial<LoggedTrade> = {};
    for (let i = existingRows.length - 1; i >= 0; i--) {
        Object.assign(preserved, existingRows[i]);
    }
    delete preserved.postMortem;
    delete preserved.postMortemCreatedAt;
    delete preserved.postMortemModel;
    if (stillOpen) delete preserved.outcomeResolvedAt;
    if (postMortemHost) {
        preserved.postMortem = postMortemHost.postMortem;
        if (postMortemHost.postMortemCreatedAt) preserved.postMortemCreatedAt = postMortemHost.postMortemCreatedAt;
        if (postMortemHost.postMortemModel) preserved.postMortemModel = postMortemHost.postMortemModel;
    }

    const userCorrected = preserved.resolutionSource === 'correction';

    const tfAlignment = entryContext?.regimesByTf
        ? Object.entries(entryContext.regimesByTf).map(([tf, r]) => `${tf}: ${r}`).join(' · ')
        : '';
    const mcFromInd = formatEntryIndicatorsForMarketConditions(indicatorsAtEntry);
    const canonicalRegime = (() => {
        const r = (entryContext?.regime ?? '').toLowerCase();
        if (r === 'trending' || r.startsWith('trending_')) return 'trending' as const;
        if (r === 'ranging' || r === 'chop' || r === 'range') return 'ranging' as const;
        if (r === 'volatile' || r.includes('volatile')) return 'volatile' as const;
        if (r === 'compression' || r.includes('squeeze')) return 'compression' as const;
        return undefined;
    })();

    const base: LoggedTrade = {
        ...preserved,
        id: `paper-${first.positionId}`,
        analysis: {
            coinName: symbol,
            direction: first.side === 'long' ? 'Long' : 'Short',
            confidence: 'Low',
            probability: 0,
            strategy,
            activeStrategies: strategy ? [strategy] : [],
            entryPoints: [{ description: 'Paper fill', price: String(first.entryPrice) }],
            stopLoss: stopLoss !== undefined ? String(stopLoss) : '—',
            ...(entryContext?.stopDistancePct !== undefined ? { stopLossPercentage: `-${round2(entryContext.stopDistancePct * levFactor).toFixed(2)}%` } : {}),
            takeProfit: allTargets.map(price => ({ price: String(price) })),
            ...(rrRatio !== undefined ? { rrRatio } : {}),
            marketConditions: {
                pattern: entryContext?.regime || indicatorsAtEntry?.adxRegime || 'locally simulated paper execution',
                candleBehavior: 'not observed by a model',
                timeframeAlignment: tfAlignment || mcFromInd.timeframeAlignment || 'not observed by a model',
                rsi: mcFromInd.rsi || 'not observed by a model',
                macd: mcFromInd.macd || 'not observed by a model',
                sentiment: entryContext?.spotVsPerp || mcFromInd.sentiment || 'not observed by a model',
                ...(mcFromInd.atr !== undefined ? { atr: mcFromInd.atr } : {}),
            },
            historicalCorrelation: thesis || 'not applicable — simulated execution',
            createdAt,
        },
        ...(canonicalRegime ? { marketRegime: canonicalRegime, marketRegimeSource: 'snapshot' as const } : {}),
        outcome: userCorrected && preserved.outcome ? preserved.outcome : outcomeForPaper(netPnlUsd, stillOpen),
        timestamp: closedIso,
        decidedAt: createdAt,
        ...(stillOpen ? {} : { outcomeResolvedAt: closedIso }),
        resolutionSource: userCorrected ? 'correction' : 'tracker',
        simulated: true,
        ...(leverage !== undefined ? { leverage } : {}),
        fillAssumptions: {
            feeBps,
            spreadBps: entryContext?.spreadBps ?? 0,
            slippageBps,
            gapFillMode: 'gap_open',
        },
        paper: combinedPaper,
        paperExits: exits,
        paperStillOpen: stillOpen,
        ...(indicatorsAtEntry ? { indicatorsAtEntry } : {}),
        ...(indicatorsAtExit ? { indicatorsAtExit } : {}),
        pnlAmount: netPnlUsd,
        ...(pnlPercent !== undefined ? { pnlPercent } : {}),
        rMultiple,
        realizedR: rMultiple,
        ...(costR !== undefined ? { costR } : {}),
        netR: rMultiple,
        slippageModeled: false,
        ...(excursion && leveragedMfePct !== undefined && leveragedMaePct !== undefined ? {
            maxFavorableExcursion: leveragedMfePct,
            maxAdverseExcursion: leveragedMaePct,
            excursionSource: 'tracker' as const,
            resolutionRecord: {
                mfePercent: leveragedMfePct,
                maePercent: leveragedMaePct,
                ...(excursion.mfeR !== null ? { mfeR: excursion.mfeR } : {}),
                ...(excursion.maeR !== null ? { maeR: -excursion.maeR } : {}),
                timeToResolutionMs: durationMs,
                ...(durationText ? { timeToResolution: durationText } : {}),
            },
        } : {}),
    } as LoggedTrade;

    return base;
};

/** One settled broker row → one journal row, with the broker's numbers verbatim. */
export const paperSettlementToLoggedTrade = (settlement: PaperSettledTrade): LoggedTrade =>
    paperPositionToLoggedTrade([settlement], false);

const paperRowEquivalent = (a: LoggedTrade, b: LoggedTrade): boolean => {
    if (a.id !== b.id || a.outcome !== b.outcome || a.paperStillOpen !== b.paperStillOpen) return false;
    if (a.pnlAmount !== b.pnlAmount || a.pnlPercent !== b.pnlPercent || a.rMultiple !== b.rMultiple) return false;
    if (a.costR !== b.costR || a.marketRegime !== b.marketRegime) return false;
    if (JSON.stringify(a.paper?.entryContext ?? null) !== JSON.stringify(b.paper?.entryContext ?? null)) return false;
    if (JSON.stringify(a.paper?.indicatorsAtExit ?? null) !== JSON.stringify(b.paper?.indicatorsAtExit ?? null)) return false;
    if (a.analysis?.rrRatio !== b.analysis?.rrRatio) return false;
    if (a.analysis?.strategy !== b.analysis?.strategy) return false;
    if (a.postMortem !== b.postMortem) return false;
    if (a.maxFavorableExcursion !== b.maxFavorableExcursion || a.maxAdverseExcursion !== b.maxAdverseExcursion) return false;
    const aExits = a.paperExits ?? [];
    const bExits = b.paperExits ?? [];
    if (aExits.length !== bExits.length) return false;
    for (let i = 0; i < aExits.length; i++) {
        if (sliceKey(aExits[i]) !== sliceKey(bExits[i])) return false;
        if (aExits[i].highPrice !== bExits[i].highPrice || aExits[i].lowPrice !== bExits[i].lowPrice) return false;
        if (aExits[i].thesis !== bExits[i].thesis || aExits[i].skillSlug !== bExits[i].skillSlug) return false;
        if (JSON.stringify(aExits[i].indicatorsAtExit ?? null) !== JSON.stringify(bExits[i].indicatorsAtExit ?? null)) return false;
    }
    return true;
};

/**
 * Merge the broker's settled ledger into the journal list:
 *  - collapses partial exit slices sharing a `positionId` into ONE trade row;
 *  - keeps half-closed positions `PENDING` (`paperStillOpen: true`) while the
 *    broker still holds them open (and never turns them into a finished win on
 *    an account reset where `settlements` is empty);
 *  - backfills `analysis.rrRatio`, strips legacy `paper_broker_simulation`, and
 *    detaches entry `thesis` from `postMortem` on already-saved rows;
 *  - returns the exact original `trades` reference on a no-op replay.
 */
export const mergePaperSettlements = (
    trades: LoggedTrade[],
    settlements: readonly PaperSettledTrade[],
    openPositionIds?: ReadonlySet<string>,
): LoggedTrade[] => {
    const incomingByPos = new Map<string, PaperSettledTrade[]>();
    for (const s of settlements) {
        const list = incomingByPos.get(s.positionId);
        if (list) list.push(s);
        else incomingByPos.set(s.positionId, [s]);
    }

    const existingByPos = new Map<string, LoggedTrade[]>();
    for (const t of trades) {
        if (!t.paper) continue;
        const pid = t.paper.positionId;
        const list = existingByPos.get(pid);
        if (list) list.push(t);
        else existingByPos.set(pid, [t]);
    }

    const allPositionIds = new Set<string>([...existingByPos.keys(), ...incomingByPos.keys()]);
    if (allPositionIds.size === 0) return trades;

    const builtByPos = new Map<string, LoggedTrade>();
    for (const pid of allPositionIds) {
        const prevRows = existingByPos.get(pid) ?? [];
        const incoming = incomingByPos.get(pid) ?? [];
        const prevSlices: SliceWithSymbol[] = prevRows.flatMap(r =>
            r.paperExits && r.paperExits.length > 0 ? r.paperExits : (r.paper ? [r.paper] : []),
        );
        // Authoritative broker slices come FIRST so richer fields (`highPrice`,
        // `lowPrice`, `thesis`, `skillSlug`, `symbol`, `leverage`) win over stale saved slices.
        const allSlices = [...incoming, ...prevSlices];
        if (allSlices.length === 0) continue;

        const prevStillOpen = prevRows.some(r => r.paperStillOpen === true);
        let stillOpen: boolean;
        if (openPositionIds !== undefined) {
            if (openPositionIds.has(pid)) stillOpen = true;
            // Only mark a previously-open position closed when the broker still
            // owns its ledger (i.e. `incoming.length > 0`), never because a
            // paper-account reset wiped both `positions` and `closedTrades`.
            else if (incoming.length > 0) stillOpen = false;
            else stillOpen = prevStillOpen;
        } else {
            stillOpen = prevStillOpen;
        }

        const primaryExisting = prevRows[0];
        builtByPos.set(pid, paperPositionToLoggedTrade(allSlices, stillOpen, {
            coinName: primaryExisting?.analysis?.coinName,
            leverage: primaryExisting?.leverage,
            existing: primaryExisting,
            existingRows: prevRows,
        }));
    }

    const emitted = new Set<string>();
    const next: LoggedTrade[] = [];
    for (const t of trades) {
        if (!t.paper) {
            next.push(t);
            continue;
        }
        const pid = t.paper.positionId;
        if (emitted.has(pid)) continue;
        emitted.add(pid);
        const built = builtByPos.get(pid);
        if (built) next.push(built);
    }
    for (const [pid, built] of builtByPos) {
        if (emitted.has(pid)) continue;
        emitted.add(pid);
        next.push(built);
    }

    if (next.length === trades.length && next.every((row, i) =>
        row === trades[i] || (row.paper && trades[i].paper && paperRowEquivalent(trades[i], row)),
    )) {
        return trades;
    }
    return next;
};
