/**
 * trainingRecord — builds one leak-free ML/fine-tuning JSON record per logged
 * trade (`schemaVersion: 2`).
 *
 * STRICT LEAKAGE SEPARATION:
 *  - `decision`: ONLY facts knowable AT ENTRY TIME (model inputs X).
 *  - `outcome`:  ONLY post-entry execution, price path, and profit metrics (labels/rewards y).
 *  - `lesson`:   ONLY post-hoc review annotations.
 *  - `provenance`: model/run/broker metadata for joining external tape or traces.
 *
 * Every absent measurement stays `null` (never zero-filled), and unresolved /
 * incomplete rows are preserved with explicit `incomplete` and `missing[]` flags.
 */

import { LoggedTrade, TradeOutcome } from '../types';
import { computePaperExcursion } from '../services/paper/paperExcursion';
import { utcSessionOf } from '../services/paper/paperEntryContext';
import { analyzeTradeOutcomePatterns } from '../services/paper/paperIndicatorAttribution';
import { captureEfficiencyPct } from './disciplineAnalytics';
import { parsePrice } from './parsePrice';
import { plannedRiskRewardFromAnalysis } from './riskReward';

export const TRAINING_SCHEMA_VERSION = 2;

const LEGACY_PAPER_STRATEGY = 'paper_broker_simulation';
const PLACEHOLDER_TEXT = /^not observed by a model$|^not applicable|^locally simulated paper execution$/i;

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const finitePos = (n: unknown): n is number => finite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;

const cleanNote = (v: string | undefined | null): string | null => {
    const s = (v ?? '').trim();
    return s && !PLACEHOLDER_TEXT.test(s) ? s : null;
};

/** Build ONE leak-free training record for a LoggedTrade. */
export const trainingRecordFor = (t: LoggedTrade): Record<string, unknown> => {
    const p = t.paper;
    const ctx = p?.entryContext;
    const rawStrategy = (t.analysis?.strategy ?? '').trim();
    const strategy = rawStrategy && rawStrategy !== LEGACY_PAPER_STRATEGY ? rawStrategy : null;

    const entryStr = t.analysis?.entryPoints?.[0]?.price ?? null;
    const entryNum = p?.entryPrice ?? (entryStr ? parsePrice(entryStr) : NaN);
    const stopStr = ctx?.initialStopLoss !== undefined ? String(ctx.initialStopLoss) : (t.analysis?.stopLoss ?? null);
    const stopNum = ctx?.initialStopLoss ?? p?.stopLoss ?? (t.analysis?.stopLoss ? parsePrice(t.analysis.stopLoss) : NaN);
    const initialTakeProfitsStr = ctx?.initialTakeProfits && ctx.initialTakeProfits.length > 0
        ? ctx.initialTakeProfits.map(String)
        : (t.analysis?.takeProfit ?? []).map(tp => tp.price);
    const tpNums = (ctx?.initialTakeProfits && ctx.initialTakeProfits.length > 0
        ? ctx.initialTakeProfits
        : (t.analysis?.takeProfit ?? []).map(tp => parsePrice(tp.price ?? '')))
        .filter(finitePos);
    const initialQty = ctx?.initialQty
        ?? (ctx?.notionalUsd && finitePos(entryNum) ? Math.round((ctx.notionalUsd / entryNum) * 1_000_000) / 1_000_000 : null)
        ?? (t.paperStillOpen ? null : (p?.qty ?? null));

    const stopDistancePct = ctx?.stopDistancePct ?? (
        finitePos(entryNum) && finitePos(stopNum)
            ? round4((Math.abs(entryNum - stopNum) / entryNum) * 100)
            : null
    );
    const targetDistancesPct = finitePos(entryNum)
        ? tpNums.map(tp => round4((Math.abs(tp - entryNum) / entryNum) * 100))
        : [];
    const plannedRr = ctx?.initialPlannedRr ?? plannedRiskRewardFromAnalysis(t.analysis) ?? null;

    const openedMs = p?.openedAt ?? (t.decidedAt ? Date.parse(t.decidedAt) : (t.analysis?.createdAt ? Date.parse(t.analysis.createdAt) : NaN));
    const hasOpenTime = Number.isFinite(openedMs);
    const closedMs = p?.closedAt ?? (t.outcomeResolvedAt ? Date.parse(t.outcomeResolvedAt) : NaN);
    const holdingDurationMs = hasOpenTime && Number.isFinite(closedMs) && closedMs >= openedMs
        ? Math.round(closedMs - openedMs) : null;

    const mc = t.analysis?.marketConditions;
    const cleanedMc = mc ? {
        pattern: cleanNote(mc.pattern),
        candleBehavior: cleanNote(mc.candleBehavior),
        timeframeAlignment: cleanNote(mc.timeframeAlignment),
        rsi: cleanNote(mc.rsi),
        macd: cleanNote(mc.macd),
        sentiment: cleanNote(mc.sentiment),
        atr: mc.atr ?? null,
        prevDayRange: mc.prevDayRange ?? null,
        sessionVwap: mc.sessionVwap ?? null,
    } : null;

    const entryIndicators = ctx?.indicatorsAtEntry ?? t.indicatorsAtEntry ?? null;
    const rawExitIndicators = p?.indicatorsAtExit ?? t.indicatorsAtExit ?? null;

    const decision = {
        symbol: t.analysis?.coinName ?? null,
        direction: t.analysis?.direction ?? null,
        simulated: t.simulated === true,
        strategy,
        strategyFamily: t.analysis?.strategyFamily ?? null,
        confidence: t.analysis?.confidence ?? null,
        verdictProbability: finite(t.analysis?.probability) ? t.analysis.probability : null,
        thesis: p?.thesis?.trim() || cleanNote(t.analysis?.historicalCorrelation),
        entry: entryStr,
        stopLoss: stopStr,
        takeProfits: initialTakeProfitsStr,
        plannedRr,
        stopDistancePct,
        targetDistancesPct,
        leverage: t.leverage ?? null,
        tradeType: t.tradeType ?? t.analysis?.tradeType ?? null,
        marketRegime: ctx?.regime ?? t.marketRegime ?? null,
        regimesByTf: ctx?.regimesByTf ?? null,
        spotVsPerpAtEntry: ctx?.spotVsPerp ?? null,
        replayBaseRateAtEntry: ctx?.replayBaseRate ?? null,
        orderType: ctx?.orderType ?? null,
        orderCreatedAt: ctx?.orderCreatedAt !== undefined ? new Date(ctx.orderCreatedAt).toISOString() : null,
        qty: initialQty,
        notionalUsd: ctx?.notionalUsd ?? (initialQty !== null && finitePos(entryNum) ? round2(entryNum * initialQty) : null),
        marginUsd: ctx?.marginUsd ?? (initialQty !== null && finitePos(t.leverage) && finitePos(entryNum) ? round2((entryNum * initialQty) / (t.leverage as number)) : null),
        riskUsd: ctx?.riskUsd ?? null,
        riskPctOfEquity: ctx?.riskPctOfEquity ?? null,
        accountEquityAtEntryUsd: ctx?.accountEquityAtEntryUsd ?? null,
        openPositionsAtEntry: ctx?.openPositionsAtEntry ?? null,
        correlatedBetaHeatPct: ctx?.correlatedBetaHeatPct ?? null,
        entryFillSource: ctx?.entryFillSource ?? null,
        bestBidAtEntry: ctx?.bestBid ?? null,
        bestAskAtEntry: ctx?.bestAsk ?? null,
        spreadBpsAtEntry: ctx?.spreadBps ?? null,
        markPriceAtEntry: ctx?.markPriceAtEntry ?? null,
        basisBpsAtEntry: ctx?.basisBps ?? null,
        fundingRateAtEntry: ctx?.fundingRateAtEntry ?? null,
        entrySlippageBps: ctx?.entrySlippageBps ?? null,
        sessionUtc: ctx?.sessionUtc ?? (hasOpenTime ? utcSessionOf(openedMs) : null),
        entryHourUtc: ctx?.entryHourUtc ?? (hasOpenTime ? new Date(openedMs).getUTCHours() : null),
        entryDayOfWeekUtc: ctx?.entryDayOfWeekUtc ?? (hasOpenTime ? new Date(openedMs).getUTCDay() : null),
        marketConditions: cleanedMc,
        indicatorsAtEntry: entryIndicators,
        invalidationCriteria: t.analysis?.invalidationCriteria ?? [],
        /** The tape's anchor: analysis/open time, not log time. */
        analysisCreatedAt: t.analysis?.createdAt ?? null,
        planId: t.planId ?? null,
        checklist: t.checklistCompleted ?? null,
    };

    const stillOpen = t.paperStillOpen === true || t.outcome === TradeOutcome.PENDING;
    const resolved = !stillOpen && (
        t.outcome === TradeOutcome.WIN
        || t.outcome === TradeOutcome.LOSS
        || t.outcome === TradeOutcome.BREAKEVEN
    );

    const paperExcursion = p ? computePaperExcursion(t) : null;
    const priceReturnPct = p && finitePos(p.entryPrice) && finitePos(p.exitPrice)
        ? round4(((p.side === 'long' ? p.exitPrice - p.entryPrice : p.entryPrice - p.exitPrice) / p.entryPrice) * 100)
        : null;
    const closedMargin = p && finitePos(t.leverage) && finitePos(p.entryPrice) && finitePos(p.closedQty ?? p.qty)
        ? ((p.closedQty ?? p.qty) * p.entryPrice) / (t.leverage as number)
        : 0;
    const pnlPercent = finite(t.pnlPercent)
        ? t.pnlPercent
        : (p && closedMargin > 0 ? round2((p.netPnlUsd / closedMargin) * 100) : null);

    const exits = (t.paperExits && t.paperExits.length > 0 ? t.paperExits : p ? [p] : []).map(e => ({
        exitReason: e.exitReason,
        exitPrice: e.exitPrice,
        closedQty: e.closedQty ?? e.qty,
        grossPnlUsd: e.grossPnlUsd,
        feesUsd: e.feesUsd,
        fundingPaidUsd: e.fundingPaidUsd,
        netPnlUsd: e.netPnlUsd,
        rMultiple: e.rMultiple,
        closedAt: new Date(e.closedAt).toISOString(),
        indicatorsAtExit: e.indicatorsAtExit ?? null,
    }));

    const exitIndicators = stillOpen ? null : rawExitIndicators;
    const closeReason = ((t.paperExits && t.paperExits.length > 0 ? t.paperExits : p ? [p] : []) as Array<{ notes?: { closeReason?: string } }>)
        .find(e => e.notes?.closeReason)?.notes?.closeReason ?? null;
    const mfeRVal = paperExcursion?.mfeR ?? t.resolutionRecord?.mfeR ?? null;
    const maeRVal = paperExcursion?.maeR !== null && paperExcursion?.maeR !== undefined
        ? -paperExcursion.maeR
        : (t.resolutionRecord?.maeR ?? null);
    const side: 'long' | 'short' = p?.side ?? (t.analysis?.direction === 'Short' ? 'short' : 'long');
    const outcomeKey: 'win' | 'loss' | 'even' | 'open' = stillOpen
        ? 'open'
        : t.outcome === TradeOutcome.WIN ? 'win' : t.outcome === TradeOutcome.BREAKEVEN ? 'even' : 'loss';
    const attribution = analyzeTradeOutcomePatterns({
        side,
        outcome: outcomeKey,
        grossPnlUsd: p && finite(p.grossPnlUsd) ? p.grossPnlUsd : null,
        netPnlUsd: finite(t.pnlAmount) ? t.pnlAmount : null,
        exitReason: p?.exitReason ?? null,
        closeReason,
        mfeR: mfeRVal,
        maeR: maeRVal !== null ? Math.abs(maeRVal) : null,
        entryIndicators: entryIndicators ?? undefined,
        exitIndicators: exitIndicators ?? undefined,
    });

    const outcome = {
        outcome: t.outcome,
        resolved,
        stillOpen,
        outcomeResolvedAt: t.outcomeResolvedAt ?? null,
        holdingDurationMs,
        pnlAmount: finite(t.pnlAmount) ? t.pnlAmount : null,
        pnlPercent,
        priceReturnPct,
        grossPnlUsd: p && finite(p.grossPnlUsd) ? p.grossPnlUsd : null,
        feesUsd: p && finite(p.feesUsd) ? p.feesUsd : null,
        fundingPaidUsd: p && finite(p.fundingPaidUsd) ? p.fundingPaidUsd : null,
        costR: finite(t.costR) ? t.costR : null,
        netR: finite(t.netR) ? t.netR : null,
        /** The canonical outcome label (risk-adjusted R). */
        realizedR: finite(t.realizedR) ? t.realizedR : null,
        rMultiple: finite(t.rMultiple) ? t.rMultiple : null,
        rSource: t.rSource ?? null,
        weightedExitPrice: p && finitePos(p.exitPrice) ? p.exitPrice : null,
        exitReason: p?.exitReason ?? null,
        exits,
        highPrice: paperExcursion?.highPrice ?? (p && finitePos(p.highPrice) ? p.highPrice : null),
        lowPrice: paperExcursion?.lowPrice ?? (p && finitePos(p.lowPrice) ? p.lowPrice : null),
        maxAdverseExcursion: finite(t.maxAdverseExcursion) ? t.maxAdverseExcursion : null,
        maxFavorableExcursion: finite(t.maxFavorableExcursion) ? t.maxFavorableExcursion : null,
        unleveragedMfePct: paperExcursion?.mfePct ?? null,
        unleveragedMaePct: paperExcursion?.maePct ?? null,
        mfeR: mfeRVal,
        maeR: maeRVal,
        captureEfficiencyPct: captureEfficiencyPct(t),
        excursionSource: t.excursionSource ?? null,
        extendedSLZoneBreach: t.extendedSLZoneBreach ?? false,
        benchmarkAlphaPct: t.benchmark && finite(t.benchmark.alphaPct) ? t.benchmark.alphaPct : null,
        indicatorsAtExit: exitIndicators,
        indicatorDeltas: attribution?.deltas ?? null,
        patternTags: attribution?.patternTags ?? [],
        whyWonOrLost: attribution?.summary ?? null,
    };

    const lesson = {
        followedPlan: typeof t.followedPlan === 'boolean' ? t.followedPlan : null,
        mistakeTags: t.mistakeTags ?? [],
        emotionalState: t.emotionalState ?? null,
        planDeviationNote: t.planDeviationNote ?? null,
        rootCauseClass: t.rootCauseClass ?? null,
        postMortem: t.postMortem ?? null,
    };

    return {
        schemaVersion: TRAINING_SCHEMA_VERSION,
        id: t.id,
        loggedAt: t.timestamp,
        incomplete: !resolved || outcome.realizedR === null
            || (outcome.pnlAmount === null && outcome.pnlPercent === null)
            || outcome.maxAdverseExcursion === null || lesson.postMortem === null
            || decision.checklist === null,
        missing: [
            ...(!resolved ? ['outcome'] : []),
            ...(outcome.realizedR === null ? ['realizedR'] : []),
            ...(outcome.pnlAmount === null && outcome.pnlPercent === null ? ['pnl'] : []),
            ...(outcome.maxAdverseExcursion === null ? ['excursions'] : []),
            ...(lesson.postMortem === null ? ['postMortem'] : []),
            ...(decision.checklist === null ? ['checklist'] : []),
        ],
        decision,
        outcome,
        lesson,
        provenance: {
            modelsUsed: t.modelsUsed ?? null,
            moderator: t.moderatorModel ? { provider: t.moderatorProvider ?? null, model: t.moderatorModel } : null,
            sourceRunId: t.sourceRunId ?? null,
            resolutionSource: t.resolutionSource ?? null,
            fillAssumptions: t.fillAssumptions ?? null,
            positionId: p?.positionId ?? null,
            debateTurnCount: t.debateTurns?.length ?? 0,
        },
    };
};
