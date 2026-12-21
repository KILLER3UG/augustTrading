/**
 * scopedRulesRuntime — zero-network runtime collector for `scopedRules.ts`.
 *
 * Reads ONLY already-cached / in-memory state (`futuresStreams`,
 * `PaperBrokerService` cached view, and `marketReadCache`). Never fires
 * HTTP or WebSocket requests.
 */

import type { Kline } from '../../types/message';
import { getPaperLiveFrame } from './futuresStreams';
import { regimeRead } from '../market/regimeCore';
import { getCachedPaperAccountView } from '../paper/PaperBrokerService';
import { computeCorrelatedPortfolioHeat } from '../paper/preTradeHooksCore';
import { getHarnessSettings } from '../../utils/harnessSettings';
import { resolveEquityBasis, type EquityBasis } from './equityBaseCore';
import { evaluateScopedRules, type LiveTapePaperHeat, type ScopedRulesResult } from './scopedRules';
import { classifyUtcSession } from '../learning/executionAutopsyCore';
import { getCachedRegime, getCachedRegimesByTf, normalizeCachedTf, recordCachedRegime, type CachedRegimeTf } from './marketReadCache';
// The cache's API, re-exported for the callers that read it from here.
export {
    clearCachedRegimesForTests, getCachedRegime, getCachedRegimesByTf, getCachedReplayStats,
    getCachedSpotVsPerp, recordCachedRegime, recordCachedReplayStats, recordCachedSpotVsPerp,
} from './marketReadCache';
export type { CachedRegimeTf } from './marketReadCache';

export interface LiveMarketContextSnapshot {
    symbol: string;
    markPrice: number | null;
    regime: string | null;
    regimesByTf: Partial<Record<CachedRegimeTf, string>>;
    fundingRate: number | null;
    dailyDrawdownPct: number | null;
    killSwitchActive: boolean | null;
    maxDailyDrawdownPct: number | null;
    paperHeat: LiveTapePaperHeat | null;
    /** Which equity base the live tape is reading (live manual, paper, or unset). */
    equityBasis?: EquityBasis;
    session: string;
    nowMs: number;
}


export type ScopedRuleCandle = Omit<Kline, 'volume'> & { volume?: number };

/** Refine `regimeRead`'s structural state (`trend` | `range` | `neutral`) with
 *  directional slope (`bull` | `bear`) when trending so counter-trend conflict
 *  checks distinguish uptrends from downtrends. */
export const resolveDirectionalRegimeLabel = (
    candles: ReadonlyArray<{ close: number }>,
    direction: 'trend' | 'range' | 'neutral',
): string => {
    if (direction !== 'trend' || candles.length < 20) return direction;
    const recent = candles.slice(-20);
    const earlier = candles.slice(-Math.min(50, candles.length), -20);
    const avgRecent = recent.reduce((s, c) => s + c.close, 0) / recent.length;
    const avgEarlier = earlier.length > 0
        ? earlier.reduce((s, c) => s + c.close, 0) / earlier.length
        : recent[0].close;
    const lastClose = recent[recent.length - 1].close;
    if (lastClose < avgEarlier && avgRecent < avgEarlier) return 'bear';
    if (lastClose > avgEarlier && avgRecent > avgEarlier) return 'bull';
    return direction;
};

export const collectLiveMarketContextForSymbol = (
    symbol: string,
    opts?: { evalCandles?: readonly ScopedRuleCandle[] | null; interval?: string | null; markPrice?: number | null; nowMs?: number },
): LiveMarketContextSnapshot => {
    const nowMs = opts?.nowMs ?? Date.now();
    const cleanSymbol = symbol.trim().toUpperCase();
    const tf = normalizeCachedTf(opts?.interval);

    let regime: string | null = getCachedRegime(cleanSymbol, nowMs);
    if (opts?.evalCandles && opts.evalCandles.length >= 80) {
        const klines: Kline[] = opts.evalCandles.map(c => ({ ...c, volume: c.volume ?? 0 }));
        const read = regimeRead(klines);
        if (read) {
            regime = resolveDirectionalRegimeLabel(klines, read.direction);
            recordCachedRegime(cleanSymbol, regime, tf ?? undefined, nowMs);
        }
    }
    const regimesByTf = getCachedRegimesByTf(cleanSymbol, nowMs);

    const frame = cleanSymbol ? getPaperLiveFrame(cleanSymbol, 120_000, nowMs) : null;
    const fundingRate = frame?.fundingRate ?? null;
    const markPrice =
        typeof opts?.markPrice === 'number' && Number.isFinite(opts.markPrice) && opts.markPrice > 0
            ? opts.markPrice
            : frame?.mark && Number.isFinite(frame.mark) && frame.mark > 0
                ? frame.mark
                : null;
    const paperView = getCachedPaperAccountView();
    const settings = getHarnessSettings();
    const liveBasis = resolveEquityBasis({
        mode: 'live',
        manualEquityUsd: settings.equityUsd,
        paperEquityUsd: paperView?.equity,
    });
    const paperBasis = resolveEquityBasis({
        mode: 'paper',
        paperEquityUsd: paperView?.equity,
        paperOpenPositions: paperView?.openPositions,
    });
    const equityBasis = liveBasis.kind === 'live_manual'
        ? liveBasis
        : paperBasis.kind === 'paper_account' ? paperBasis : liveBasis;

    let paperHeat: LiveTapePaperHeat | null = null;
    if (paperView) {
        const capPct = settings.preTradeHooks.maxCorrelatedHeatPct;
        const heat = computeCorrelatedPortfolioHeat({
            positions: paperView.openPositions.map(p => ({
                symbol: p.symbol,
                side: p.side,
                riskUsd: p.riskUsd,
            })),
            equityUsd: paperView.equity > 0 ? paperView.equity : undefined,
        });
        paperHeat = {
            openCount: paperView.openPositions.length,
            netBetaHeatPct: heat.currentNetBetaHeatPct,
            grossBetaHeatPct: heat.currentGrossBetaHeatPct,
            capPct,
        };
    }

    return {
        symbol: cleanSymbol,
        markPrice,
        regime,
        regimesByTf,
        fundingRate,
        dailyDrawdownPct: paperView?.dailyDrawdownPct ?? null,
        killSwitchActive: paperView?.killSwitchActive ?? null,
        maxDailyDrawdownPct: paperView?.riskLimits?.dailyDrawdownKillSwitchPct ?? null,
        paperHeat,
        equityBasis,
        session: classifyUtcSession(nowMs),
        nowMs,
    };
};

export const collectScopedRulesForSymbol = (
    symbol: string,
    opts?: { evalCandles?: readonly ScopedRuleCandle[] | null; nowMs?: number },
): ScopedRulesResult => {
    const snap = collectLiveMarketContextForSymbol(symbol, opts);
    return evaluateScopedRules({
        regime: snap.regime,
        fundingRate: snap.fundingRate,
        dailyDrawdownPct: snap.dailyDrawdownPct,
        killSwitchActive: snap.killSwitchActive,
        maxDailyDrawdownPct: snap.maxDailyDrawdownPct,
    });
};
