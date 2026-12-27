/**
 * paperEntryContext — builds and sanitizes the zero-leakage entry-time
 * snapshot stored on a paper order/position/settlement for AI model training.
 * Pure: no network, no clock reads, no DOM.
 */

import type { PaperEntryContext, TradeIndicatorSnapshot } from '../../types/paper';
import type { PaperOrderInput, PaperPendingOrder, PaperPosition, PaperQuote } from './paperCore';
import { getCachedRegimesByTf, getCachedReplayStats, getCachedSpotVsPerp } from '../trade/marketReadCache';
import { plannedRiskRewardSigned, targetsByDistance } from '../../utils/riskReward';
import { sanitizeIndicatorSnapshot } from './paperIndicatorAttribution';
import { computeCorrelatedPortfolioHeat, type HeatPositionInput } from './preTradeHooksCore';

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const finitePos = (n: unknown): n is number => finite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10000) / 10000;

/** Deterministic UTC trading session from an epoch-ms timestamp. */
export const utcSessionOf = (ms: number): PaperEntryContext['sessionUtc'] => {
    const h = new Date(ms).getUTCHours();
    if (h >= 12 && h <= 15) return 'overlap';
    if (h >= 7 && h <= 11) return 'london';
    if (h >= 16 && h <= 20) return 'ny';
    return 'asia';
};

export interface BuildPaperEntryContextInput {
    orderType: 'market' | 'limit';
    side: 'long' | 'short';
    entryPrice: number;
    stopLoss: number;
    takeProfits: readonly number[];
    qty: number;
    leverage: number;
    marginUsd: number;
    riskUsd: number;
    equityAtEntryUsd: number;
    openPositionsAtEntry: number;
    correlatedBetaHeatPct?: number;
    openedAt: number;
    entryFillSource?: PaperEntryContext['entryFillSource'];
    bestBid?: number;
    bestAsk?: number;
    referenceLast?: number;
    markPrice?: number | null;
    fundingRate?: number | null;
    regime?: string | null;
    regimesByTf?: Partial<Record<'15m' | '1h' | '4h', string>>;
    spotVsPerp?: string | null;
    replayBaseRate?: { sampleCount: number; winRate?: number | null; expectancyR?: number | null } | null;
    orderCreatedAt?: number;
    indicatorsAtEntry?: TradeIndicatorSnapshot;
}

export const buildPaperEntryContext = (input: BuildPaperEntryContextInput): PaperEntryContext => {
    const dt = new Date(input.openedAt);
    const notionalUsd = finitePos(input.qty) && finitePos(input.entryPrice)
        ? round2(input.qty * input.entryPrice) : undefined;
    const riskPctOfEquity = finitePos(input.riskUsd) && finitePos(input.equityAtEntryUsd)
        ? round4((input.riskUsd / input.equityAtEntryUsd) * 100) : undefined;
    const stopDistancePct = finitePos(input.entryPrice) && finitePos(input.stopLoss)
        ? round4((Math.abs(input.entryPrice - input.stopLoss) / input.entryPrice) * 100) : undefined;
    const orderedTps = targetsByDistance(input.entryPrice, [...input.takeProfits]);
    const initialPlannedRr = finitePos(input.entryPrice) && finitePos(input.stopLoss) && orderedTps.length > 0
        ? (() => {
            const { ratio } = plannedRiskRewardSigned({
                entry: input.entryPrice,
                stopLoss: input.stopLoss,
                takeProfits: orderedTps,
                direction: input.side === 'long' ? 'Long' : 'Short',
            });
            return ratio > 0 ? ratio : undefined;
        })()
        : undefined;

    const hasBook = finitePos(input.bestBid) && finitePos(input.bestAsk) && (input.bestAsk as number) >= (input.bestBid as number);
    const mid = hasBook ? ((input.bestBid as number) + (input.bestAsk as number)) / 2 : undefined;
    const spreadBps = hasBook && finitePos(mid)
        ? round2((((input.bestAsk as number) - (input.bestBid as number)) / (mid as number)) * 10_000) : undefined;
    const basisBps = finitePos(input.markPrice) && finitePos(input.entryPrice)
        ? round2(((input.entryPrice - (input.markPrice as number)) / (input.markPrice as number)) * 10_000) : undefined;
    const refPx = finitePos(mid) ? mid : (finitePos(input.referenceLast) ? input.referenceLast : undefined);
    const entrySlippageBps = finitePos(refPx) && finitePos(input.entryPrice) && input.orderType === 'market'
        ? round2(((input.side === 'long' ? input.entryPrice - (refPx as number) : (refPx as number) - input.entryPrice) / (refPx as number)) * 10_000)
        : undefined;

    const cleanTfs = input.regimesByTf && Object.keys(input.regimesByTf).length > 0
        ? { ...input.regimesByTf } : undefined;
    const cleanReplay = input.replayBaseRate && finitePos(input.replayBaseRate.sampleCount)
        && finite(input.replayBaseRate.winRate) && finite(input.replayBaseRate.expectancyR)
        ? {
            sampleCount: Math.round(input.replayBaseRate.sampleCount),
            winRate: round4(input.replayBaseRate.winRate),
            expectancyR: round4(input.replayBaseRate.expectancyR),
        } : undefined;

    return {
        orderType: input.orderType,
        ...(input.entryFillSource ? { entryFillSource: input.entryFillSource } : {}),
        ...(finitePos(input.bestBid) ? { bestBid: input.bestBid } : {}),
        ...(finitePos(input.bestAsk) ? { bestAsk: input.bestAsk } : {}),
        ...(spreadBps !== undefined ? { spreadBps } : {}),
        ...(finitePos(input.markPrice) ? { markPriceAtEntry: input.markPrice } : {}),
        ...(basisBps !== undefined ? { basisBps } : {}),
        ...(finite(input.fundingRate) ? { fundingRateAtEntry: input.fundingRate } : {}),
        ...(entrySlippageBps !== undefined ? { entrySlippageBps } : {}),
        ...(notionalUsd !== undefined ? { notionalUsd } : {}),
        ...(finitePos(input.qty) ? { initialQty: Math.round(input.qty * 1_000_000) / 1_000_000 } : {}),
        ...(finitePos(input.marginUsd) ? { marginUsd: round2(input.marginUsd) } : {}),
        ...(finitePos(input.riskUsd) ? { riskUsd: round2(input.riskUsd) } : {}),
        ...(finitePos(input.equityAtEntryUsd) ? { accountEquityAtEntryUsd: round2(input.equityAtEntryUsd) } : {}),
        ...(riskPctOfEquity !== undefined ? { riskPctOfEquity } : {}),
        openPositionsAtEntry: Math.max(0, Math.floor(input.openPositionsAtEntry)),
        ...(finite(input.correlatedBetaHeatPct) ? { correlatedBetaHeatPct: round2(input.correlatedBetaHeatPct) } : {}),
        ...(finitePos(input.stopLoss) ? { initialStopLoss: input.stopLoss } : {}),
        ...(orderedTps.length > 0 ? { initialTakeProfits: orderedTps } : {}),
        ...(initialPlannedRr !== undefined ? { initialPlannedRr } : {}),
        ...(stopDistancePct !== undefined ? { stopDistancePct } : {}),
        ...(input.regime?.trim() ? { regime: input.regime.trim() } : {}),
        ...(cleanTfs ? { regimesByTf: cleanTfs } : {}),
        ...(input.spotVsPerp?.trim() ? { spotVsPerp: input.spotVsPerp.trim() } : {}),
        ...(cleanReplay ? { replayBaseRate: cleanReplay } : {}),
        ...(finitePos(input.orderCreatedAt) ? { orderCreatedAt: input.orderCreatedAt } : {}),
        ...(input.indicatorsAtEntry ? { indicatorsAtEntry: input.indicatorsAtEntry } : {}),
        sessionUtc: utcSessionOf(input.openedAt),
        entryHourUtc: dt.getUTCHours(),
        entryDayOfWeekUtc: dt.getUTCDay(),
    };
};

/** Safe validator when reloading stored paper accounts from disk/Preferences. */
export const sanitizeEntryContext = (raw: unknown): PaperEntryContext | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    const orderType = r.orderType === 'market' || r.orderType === 'limit' ? r.orderType : null;
    const sessionUtc = r.sessionUtc === 'asia' || r.sessionUtc === 'london'
        || r.sessionUtc === 'ny' || r.sessionUtc === 'overlap' ? r.sessionUtc : null;
    const validHour = finite(r.entryHourUtc) && Number.isInteger(r.entryHourUtc) && r.entryHourUtc >= 0 && r.entryHourUtc <= 23;
    const validDow = finite(r.entryDayOfWeekUtc) && Number.isInteger(r.entryDayOfWeekUtc) && r.entryDayOfWeekUtc >= 0 && r.entryDayOfWeekUtc <= 6;
    if (!orderType || !sessionUtc || !validHour || !validDow) return undefined;
    const fillSrc = r.entryFillSource === 'order_book' || r.entryFillSource === 'spread_fallback'
        || r.entryFillSource === 'price_fallback' || r.entryFillSource === 'limit_maker'
        ? r.entryFillSource : undefined;
    const tps = Array.isArray(r.initialTakeProfits) ? r.initialTakeProfits.filter(finitePos) : [];
    const tfsRaw = r.regimesByTf && typeof r.regimesByTf === 'object' && !Array.isArray(r.regimesByTf)
        ? r.regimesByTf as Record<string, unknown> : null;
    const regimesByTf: Partial<Record<'15m' | '1h' | '4h', string>> = {};
    if (tfsRaw) {
        for (const tf of ['15m', '1h', '4h'] as const) {
            if (typeof tfsRaw[tf] === 'string' && tfsRaw[tf].trim()) regimesByTf[tf] = tfsRaw[tf].trim();
        }
    }
    const repRaw = r.replayBaseRate && typeof r.replayBaseRate === 'object' && !Array.isArray(r.replayBaseRate)
        ? r.replayBaseRate as Record<string, unknown> : null;
    const replayBaseRate = repRaw
        && finite(repRaw.sampleCount) && Number.isInteger(repRaw.sampleCount) && repRaw.sampleCount >= 1
        && finite(repRaw.winRate) && finite(repRaw.expectancyR)
        ? { sampleCount: repRaw.sampleCount, winRate: repRaw.winRate, expectancyR: repRaw.expectancyR }
        : undefined;
    const cleanIndicators = sanitizeIndicatorSnapshot(r.indicatorsAtEntry);
    return {
        orderType,
        ...(fillSrc ? { entryFillSource: fillSrc } : {}),
        ...(finitePos(r.bestBid) ? { bestBid: r.bestBid } : {}),
        ...(finitePos(r.bestAsk) ? { bestAsk: r.bestAsk } : {}),
        ...(finite(r.spreadBps) && r.spreadBps >= 0 ? { spreadBps: r.spreadBps } : {}),
        ...(finitePos(r.markPriceAtEntry) ? { markPriceAtEntry: r.markPriceAtEntry } : {}),
        ...(finite(r.basisBps) ? { basisBps: r.basisBps } : {}),
        ...(finite(r.fundingRateAtEntry) ? { fundingRateAtEntry: r.fundingRateAtEntry } : {}),
        ...(finite(r.entrySlippageBps) ? { entrySlippageBps: r.entrySlippageBps } : {}),
        ...(finitePos(r.notionalUsd) ? { notionalUsd: r.notionalUsd } : {}),
        ...(finitePos(r.initialQty) ? { initialQty: r.initialQty } : {}),
        ...(finitePos(r.marginUsd) ? { marginUsd: r.marginUsd } : {}),
        ...(finitePos(r.riskUsd) ? { riskUsd: r.riskUsd } : {}),
        ...(finitePos(r.accountEquityAtEntryUsd) ? { accountEquityAtEntryUsd: r.accountEquityAtEntryUsd } : {}),
        ...(finitePos(r.riskPctOfEquity) ? { riskPctOfEquity: r.riskPctOfEquity } : {}),
        ...(finite(r.openPositionsAtEntry) && Number.isInteger(r.openPositionsAtEntry) && r.openPositionsAtEntry >= 0 ? { openPositionsAtEntry: r.openPositionsAtEntry } : {}),
        ...(finite(r.correlatedBetaHeatPct) ? { correlatedBetaHeatPct: r.correlatedBetaHeatPct } : {}),
        ...(finitePos(r.initialStopLoss) ? { initialStopLoss: r.initialStopLoss } : {}),
        ...(tps.length > 0 ? { initialTakeProfits: tps } : {}),
        ...(finitePos(r.initialPlannedRr) ? { initialPlannedRr: r.initialPlannedRr } : {}),
        ...(finitePos(r.stopDistancePct) ? { stopDistancePct: r.stopDistancePct } : {}),
        ...(typeof r.regime === 'string' && r.regime.trim() ? { regime: r.regime.trim() } : {}),
        ...(Object.keys(regimesByTf).length > 0 ? { regimesByTf } : {}),
        ...(typeof r.spotVsPerp === 'string' && r.spotVsPerp.trim() ? { spotVsPerp: r.spotVsPerp.trim() } : {}),
        ...(replayBaseRate ? { replayBaseRate } : {}),
        ...(finitePos(r.orderCreatedAt) ? { orderCreatedAt: r.orderCreatedAt } : {}),
        ...(cleanIndicators ? { indicatorsAtEntry: cleanIndicators } : {}),
        sessionUtc,
        entryHourUtc: r.entryHourUtc as number,
        entryDayOfWeekUtc: r.entryDayOfWeekUtc as number,
    };
};

/** Refresh fill-time fields when a resting limit order actually fills at `filledAt`. */
export const refreshEntryContextOnFill = (
    orderCtx: PaperEntryContext | undefined,
    params: {
        fillPrice: number;
        riskUsd: number;
        equityAtFillUsd: number;
        openPositionsAtFill: number;
        openPositions?: readonly HeatPositionInput[];
        candidate?: HeatPositionInput;
        filledAt: number;
        orderCreatedAt: number;
        markPrice?: number | null;
        fundingRate?: number | null;
    },
): PaperEntryContext | undefined => {
    if (!orderCtx) return undefined;
    const dt = new Date(params.filledAt);
    const hasMark = finitePos(params.markPrice);
    const basisBps = hasMark && finitePos(params.fillPrice)
        ? round2(((params.fillPrice - (params.markPrice as number)) / (params.markPrice as number)) * 10_000)
        : undefined;
    const riskPctOfEquity = finitePos(params.riskUsd) && finitePos(params.equityAtFillUsd)
        ? round4((params.riskUsd / params.equityAtFillUsd) * 100)
        : orderCtx.riskPctOfEquity;
    const fillHeat = params.candidate && finitePos(params.equityAtFillUsd)
        ? computeCorrelatedPortfolioHeat({
            positions: params.openPositions ?? [],
            equityUsd: params.equityAtFillUsd,
            candidate: params.candidate,
        }).projectedNetBetaHeatPct
        : undefined;
    const next: PaperEntryContext = {
        ...orderCtx,
        entryFillSource: 'limit_maker',
        orderCreatedAt: params.orderCreatedAt,
        openPositionsAtEntry: Math.max(0, Math.floor(params.openPositionsAtFill)),
        ...(finitePos(params.equityAtFillUsd) ? { accountEquityAtEntryUsd: round2(params.equityAtFillUsd) } : {}),
        ...(riskPctOfEquity !== undefined ? { riskPctOfEquity } : {}),
        sessionUtc: utcSessionOf(params.filledAt),
        entryHourUtc: dt.getUTCHours(),
        entryDayOfWeekUtc: dt.getUTCDay(),
    };
    if (fillHeat !== undefined) next.correlatedBetaHeatPct = round2(fillHeat);
    else delete next.correlatedBetaHeatPct;
    if (hasMark) {
        next.markPriceAtEntry = params.markPrice as number;
        if (basisBps !== undefined) next.basisBps = basisBps;
    } else {
        delete next.markPriceAtEntry;
        delete next.basisBps;
    }
    delete next.indicatorsAtEntry;
    if (finite(params.fundingRate)) next.fundingRateAtEntry = params.fundingRate;
    return next;
};

/** Attach an entry-time context snapshot onto a freshly opened paper position or resting order. */
export const attachPaperEntryContext = (params: {
    input: PaperOrderInput;
    symbol: string;
    builtPos?: PaperPosition;
    builtOrder?: PaperPendingOrder;
    builtRiskUsd?: number;
    equity: number;
    openPositionsAtEntry: number;
    correlatedBetaHeatPct?: number;
    nowMs: number;
    fillFallback?: boolean;
    quote: PaperQuote;
    mark: number | null;
    fundingRate: number | null;
    regime: string | null;
    indicatorsAtEntry?: TradeIndicatorSnapshot;
}): void => {
    const { input, symbol, builtPos, builtOrder, builtRiskUsd, equity, openPositionsAtEntry, correlatedBetaHeatPct, nowMs, fillFallback, quote, mark, fundingRate, regime, indicatorsAtEntry } = params;
    const target = builtPos ?? builtOrder;
    if (!target) return;
    target.entryContext = buildPaperEntryContext({
        orderType: input.action === 'open_market' ? 'market' : 'limit',
        side: input.side === 'short' ? 'short' : 'long',
        entryPrice: builtPos?.entryPrice ?? builtOrder?.limitPrice ?? 0,
        stopLoss: target.stopLoss,
        takeProfits: target.takeProfits,
        qty: target.qty,
        leverage: target.leverage,
        marginUsd: builtPos?.marginUsd ?? (builtOrder ? (builtOrder.qty * builtOrder.limitPrice) / builtOrder.leverage : 0),
        riskUsd: builtRiskUsd ?? 0,
        equityAtEntryUsd: equity,
        openPositionsAtEntry,
        ...(finite(correlatedBetaHeatPct) ? { correlatedBetaHeatPct } : {}),
        openedAt: nowMs,
        entryFillSource: input.action === 'open_limit' ? 'limit_maker' : (fillFallback ? 'spread_fallback' : 'order_book'),
        bestBid: input.action === 'open_limit' ? undefined : quote.bestBid,
        bestAsk: input.action === 'open_limit' ? undefined : quote.bestAsk,
        referenceLast: input.action === 'open_limit' ? undefined : quote.last,
        markPrice: mark,
        fundingRate,
        regime,
        regimesByTf: getCachedRegimesByTf(symbol, nowMs),
        spotVsPerp: getCachedSpotVsPerp(symbol, nowMs),
        replayBaseRate: getCachedReplayStats(symbol, nowMs),
        ...(builtOrder ? { orderCreatedAt: builtOrder.createdAt } : {}),
        ...(indicatorsAtEntry ? { indicatorsAtEntry } : {}),
    });
};
