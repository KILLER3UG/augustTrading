/** What in the market or the open book argues against a trade plan. */

import type { LoggedTrade } from '../../../types';
import { type TradeProposal } from '../proposedTrade';
import { evaluateProposalConflicts } from '../proposalConflictSensorCore';
import { collectLiveMarketContextForSymbol, getCachedReplayStats, getCachedSpotVsPerp } from '../scopedRulesRuntime';
import { getCachedPaperAccountView } from '../../paper/PaperBrokerService';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import { plannedRiskUsdOf, resolveEquityBasis, type PendingLiveTrade } from '../equityBaseCore';
import { parsePrice } from '../../../utils/parsePrice';
import type { PresentTradeMathDeps, PresentTradeMathResult } from './planMath';

/** The checks that argue against a plan, from data already in memory so the card is not delayed. Two or
 *  more flags also ask a model to argue against it. A failure returns no flags. */
export const planConflictFlags = (
    proposal: TradeProposal,
    math: PresentTradeMathResult,
    trades: LoggedTrade[],
    getOverrides: PresentTradeMathDeps['getConflictInputs'],
): NonNullable<TradeProposal['conflictFlags']> => {
    try {
        const liveCtx = collectLiveMarketContextForSymbol(proposal.symbol);
        const paperView = getCachedPaperAccountView();
        const settings = getHarnessSettings();
        const maxHeatPct = settings.preTradeHooks.maxCorrelatedHeatPct;
        // Open real trades only. Paper trades never count towards real risk.
        const livePendingRows = (trades ?? []).filter(t =>
            t.outcome === 'PENDING' && t.simulated !== true);
        const livePending: PendingLiveTrade[] = livePendingRows.map(t => ({
            outcome: t.outcome,
            simulated: t.simulated,
            suggestedRiskUsd: t.suggestedRiskUsd,
            investmentAmount: t.investmentAmount,
            entry: parsePrice(t.analysis?.entryPoints?.[0]?.price ?? ''),
            stopLoss: parsePrice(t.analysis?.stopLoss ?? ''),
        }));
        const liveBasis = resolveEquityBasis({
            mode: 'live',
            manualEquityUsd: settings.equityUsd,
            paperEquityUsd: paperView?.equity,
            livePendingTrades: livePending,
        });
        const paperBasis = resolveEquityBasis({
            mode: 'paper',
            paperEquityUsd: paperView?.equity,
            paperOpenPositions: paperView?.openPositions,
        });
        const basis = liveBasis.kind === 'live_manual'
            ? liveBasis
            : paperBasis.kind === 'paper_account' ? paperBasis : liveBasis;
        const livePositions = livePendingRows.map(t => ({
            symbol: t.analysis?.coinName || proposal.symbol,
            side: t.analysis?.direction === 'Short' ? 'short' as const : 'long' as const,
            riskUsd: plannedRiskUsdOf({
                outcome: t.outcome,
                simulated: t.simulated,
                suggestedRiskUsd: t.suggestedRiskUsd,
                investmentAmount: t.investmentAmount,
                entry: parsePrice(t.analysis?.entryPoints?.[0]?.price ?? ''),
                stopLoss: parsePrice(t.analysis?.stopLoss ?? ''),
            }),
        }));
        const openPositions = basis.kind === 'live_manual'
            ? livePositions
            : (paperView?.openPositions.map(p => ({
                symbol: p.symbol,
                side: p.side,
                riskUsd: p.riskUsd,
            })) ?? []);
        const riskPct = basis.equityUsd > 0 && math.snapshot.riskUsd !== null
            ? (math.snapshot.riskUsd / basis.equityUsd) * 100
            : basis.kind === 'paper_account'
                ? (paperView?.riskLimits?.maxRiskPerTradePct ?? 1.0)
                : settings.riskPercent;
        const sensor = evaluateProposalConflicts({
            symbol: proposal.symbol,
            direction: proposal.direction,
            entry: proposal.entry,
            stopLoss: proposal.stopLoss,
            takeProfits: proposal.takeProfits,
            rationale: proposal.rationale,
            regimesByTf: liveCtx.regimesByTf,
            regime: liveCtx.regime,
            spotPerpRegime: getCachedSpotVsPerp(proposal.symbol),
            replayStats: getCachedReplayStats(proposal.symbol),
            fundingRate: math.snapshot.fundingRate ?? liveCtx.fundingRate,
            rsi1h: math.evidence.rsi1h,
            pos7dRange: math.evidence.pos7dRange,
            candleFeedLagBars: math.evidence.candleFeedLagBars,
            trapFeedLagBars: math.evidence.trapFeedLagBars,
            openPositions,
            equityUsd: basis.equityUsd,
            equityBasisLabel: basis.label,
            candidateRiskPct: riskPct,
            maxCorrelatedHeatPct: maxHeatPct,
            ...(getOverrides?.(proposal.symbol) ?? {}),
        });
        return sensor.flags;
    } catch {
        return [];
    }
};
