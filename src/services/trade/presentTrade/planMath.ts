/** August's own arithmetic for a trade plan: reward to risk, costs, size and liquidation. */

import type { PresentTradeMath } from '../proposedTrade';
import { type TradeProposal } from '../proposedTrade';
import { computeTradeMath, computeFundingDrag, type TradeMathRead } from '../../market/tradeMathCore';
import { candleFeedLagBars, technicalTrapInputs, type ProposalConflictSensorInput } from '../proposalConflictSensorCore';
import { rsi } from '../regime';
import { getPaperAccount } from '../../paper/PaperBrokerService';
import { getHarnessSettings } from '../../../utils/harnessSettings';
import { resolveProposalSizingInputs } from '../equityBaseCore';
import { defaultLeverage } from '../../../utils/conversationUtils';
import type { Kline } from '../../../types/message';
import * as mds from '../../analysis/MarketDataService';

/** Where the math reads its inputs. Tests replace these; the defaults read the live app.
 *
 *  Each read has a time limit. A missing input becomes null and the card says so: no number is ever
 *  made up. */
export interface PresentTradeMathDeps {
    getAccount?: () => Promise<{ equityUsd: number; riskPercent: number; leverage: number; riskAmountUsd?: number } | null>;
    getFunding?: (symbol: string) => Promise<{ rate: number; intervalHours: number | null } | null>;
    getCandles?: (symbol: string) => Promise<Kline[]>;
    /** Closed 1h candles, oldest first; the 7-day range needs at least 169. None skips that check. */
    getTrapCandles?: (symbol: string) => Promise<Kline[]>;
    /** The clock used to tell how old the candles are. */
    nowMs?: () => number;
    /** Replaces inputs of the conflict checks, for tests. */
    getConflictInputs?: (symbol: string) => Partial<ProposalConflictSensorInput> | null;
}

/** Give up on a slow or failing read, so it cannot hold up the plan. */
const withTimeout = async <T>(promise: Promise<T>, fallback: T, ms = 1_500): Promise<T> => {
    try {
        return await Promise.race([
            promise,
            new Promise<T>(resolve => { setTimeout(() => resolve(fallback), ms); }),
        ]);
    } catch {
        return fallback;
    }
};

const resolveDefaultPresentAccount = async (
    paperTicket: boolean,
): Promise<{ equityUsd: number; riskPercent: number; leverage: number; riskAmountUsd?: number } | null> => {
    const settings = getHarnessSettings();
    let paperEquityUsd: number | null = null;
    let paperRiskPercent: number | null = null;
    let paperLeverage: number | null = null;
    try {
        const account = await withTimeout(getPaperAccount(), null as never);
        if (account) {
            paperEquityUsd = account.cashBalanceUsd > 0 ? account.cashBalanceUsd : account.config.startingBalanceUsd;
            paperRiskPercent = account.config.maxRiskPerTradePct;
            paperLeverage = account.config.maxLeverage;
        }
    } catch {
    // No paper account: use the trader's own settings.
    }
    const resolved = resolveProposalSizingInputs({
        paperTicket,
        manualEquityUsd: settings.equityUsd,
        paperEquityUsd,
        settingsRiskPercent: settings.riskPercent,
        settingsRiskAmountUsd: settings.riskAmountUsd,
        paperRiskPercent,
        leverage: defaultLeverage() || paperLeverage,
    });
    if (resolved.equityUsd <= 0 && resolved.riskAmountUsd <= 0) return null;
    return {
        equityUsd: resolved.equityUsd,
        riskPercent: resolved.riskPercent,
        leverage: resolved.leverage,
        ...(resolved.riskAmountUsd > 0 ? { riskAmountUsd: resolved.riskAmountUsd } : {}),
    };
};

const defaultPresentTradeMathDeps: PresentTradeMathDeps = {
    getAccount: () => resolveDefaultPresentAccount(true),
    getFunding: async symbol => {
        try {
            const [intervalHours, mark] = await Promise.all([
                withTimeout(mds.fetchFundingInfo(symbol).catch(() => null), null),
                withTimeout(mds.fetchMarkIndex(symbol).catch(() => null), null as never),
            ]);
            const rate = Number((mark as unknown as { lastFundingRate?: unknown } | null)?.lastFundingRate);
            if (!Number.isFinite(rate)) return null;
            return { rate, intervalHours: intervalHours ?? null };
        } catch {
            return null;
        }
    },
    getCandles: async symbol => {
        try {
            const { fetchRecentForTools } = await import('../../analysis/marketTools');
            return await withTimeout(fetchRecentForTools(symbol, '15m', 100).catch(() => []), []);
        } catch {
            return [];
        }
    },
    getTrapCandles: async symbol => {
        try {
            const { fetchRecentForTools } = await import('../../analysis/marketTools');
            return await withTimeout(fetchRecentForTools(symbol, '1h', 200).catch(() => []), []);
        } catch {
            return [];
        }
    },
    nowMs: () => Date.now(),
};

const FIFTEEN_MIN_MS = 15 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

/** A plan's numbers as August computed them. The card and the receipt show these, never the model's
 *  own arithmetic. */
export interface PresentTradeMathResult {
    /** Null when the levels cannot be computed. */
    read: TradeMathRead | null;
    snapshot: PresentTradeMath;
    /** Inputs for the conflict checks. Lags count candles behind now; null means not measured. */
    evidence: {
        rsi1h: number | null;
        pos7dRange: number | null;
        candleFeedLagBars: number | null;
        trapFeedLagBars: number | null;
    };
}

/** Work out a plan's numbers: reward to risk, costs, size, leverage and liquidation. */
export const computePresentTradeMath = async (
    proposal: Pick<TradeProposal, 'symbol' | 'direction' | 'entry' | 'stopLoss' | 'takeProfits' | 'simulated'>,
    deps: PresentTradeMathDeps = {},
): Promise<PresentTradeMathResult> => {
    const d = { ...defaultPresentTradeMathDeps, ...deps };
    const accountPromise = deps.getAccount
        ? deps.getAccount()
        : resolveDefaultPresentAccount(proposal.simulated !== false);
    const [account, funding, candles, trapCandles] = await Promise.all([
        accountPromise,
        d.getFunding?.(proposal.symbol) ?? Promise.resolve(null),
        d.getCandles?.(proposal.symbol) ?? Promise.resolve(null),
        d.getTrapCandles?.(proposal.symbol) ?? Promise.resolve(null),
    ]);
    const traps = trapCandles && trapCandles.length > 0
        ? technicalTrapInputs(trapCandles, closes => rsi(closes, 14))
        : { rsi1h: null, pos7dRange: null };
    const lastOpen = candles && candles.length > 0 ? candles[candles.length - 1].time : null;
    const lastTrapOpen = trapCandles && trapCandles.length > 0 ? trapCandles[trapCandles.length - 1].time : null;
    const now = (d.nowMs ?? Date.now)();
    const evidence = {
        ...traps,
        candleFeedLagBars: candleFeedLagBars(lastOpen, FIFTEEN_MIN_MS, now),
        trapFeedLagBars: candleFeedLagBars(lastTrapOpen, ONE_HOUR_MS, now),
    };
    const read = computeTradeMath({
        direction: proposal.direction,
        entry: proposal.entry,
        stopLoss: proposal.stopLoss,
        takeProfits: proposal.takeProfits,
        equityUsd: account?.equityUsd,
        riskPercent: account?.riskPercent,
        riskAmountUsd: account?.riskAmountUsd,
        leverage: account?.leverage,
    }, candles ?? []);
    // Assume one funding payment, the least a held position can meet. The coin's real interval is shown
    // next to it, because not every coin pays every 8 hours.
    let fundingDragR: number | null = null;
    if (funding && read && !read.gross.inverted) {
        fundingDragR = computeFundingDrag({
            direction: proposal.direction,
            entry: proposal.entry,
            stopLoss: proposal.stopLoss,
            fundingRate: funding.rate,
            settlements: 1,
        });
    }
    const snapshot: PresentTradeMath = {
        grossRatio: read?.gross.ratio ?? 0,
        netRewardR: read?.costs.netRewardR ?? null,
        costR: read?.costs.costR ?? null,
        breakEvenWinRatePct: read?.costs.breakEvenWinRatePct ?? null,
        riskUsd: read?.sizing.riskUsd ?? null,
        qty: read?.sizing.qty ?? null,
        notionalUsd: read?.sizing.notionalUsd ?? null,
        leverageNeeded: read?.sizing.leverageNeeded ?? null,
        liquidationPrice: read?.liquidation?.price ?? null,
        liquidationDistanceAtr: read?.liquidation?.distanceAtr ?? null,
        fundingDragR,
        fundingRate: funding?.rate ?? null,
        fundingIntervalHours: funding?.intervalHours ?? null,
        inverted: !read || read.gross.inverted,
    };
    return { read, snapshot, evidence };
};
