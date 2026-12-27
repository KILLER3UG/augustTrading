/** Turns real orders and closed positions into Trade Log entries. Those from a demo account are marked as simulated. */

import { TradeOutcome } from '../../types/enums';
import type {
    ExchangeAccountSnapshot, ExchangeClosedFill, ExchangeMode, ExchangeVenue, RealOrderDraft, RealOrderReceipt,
} from '../../types/exchange';
import type { LoggedTrade } from '../../types/trade';
import { plannedRiskRewardSigned } from '../../utils/riskReward';
import { EXCHANGE_VENUES } from './exchangeVenues';

const isPositive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const isoAt = (ms: number): string => new Date(ms).toISOString();

/** The fields that are the same for every trade from an exchange. */
const accountFields = (venue: ExchangeVenue, mode: ExchangeMode) => ({
    venue: `${venue}:${mode}`,
    simulated: mode === 'demo',
    resolutionSource: 'manual',
});

/** August did not analyse these trades, so the parts of an analysis that are not known stay empty. */
const UNKNOWN_ANALYSIS = {
    confidence: 'Medium',
    probability: 0,
    marketConditions: {
        pattern: '—',
        candleBehavior: '—',
        timeframeAlignment: '—',
        rsi: '—',
        macd: '—',
        sentiment: '—',
    },
};

/** The plan's reward for its risk, or 0 when a price is missing. */
const plannedRatio = (entry: number, { stopLoss, takeProfit }: RealOrderDraft, direction: 'Long' | 'Short'): number =>
    isPositive(entry) && isPositive(stopLoss) && isPositive(takeProfit)
        ? plannedRiskRewardSigned({ entry, stopLoss, takeProfits: [takeProfit], direction }).ratio
        : 0;

/** An order the trader approved, as a trade that is still open. */
export const realOrderReceiptToLoggedTrade = (
    receipt: RealOrderReceipt,
    draft: RealOrderDraft,
    meta?: { strategy?: string; thesis?: string },
): LoggedTrade => {
    const { venue, mode } = receipt;
    const { shortName } = EXCHANGE_VENUES[venue];
    const direction = receipt.side === 'buy' ? 'Long' : 'Short';
    const entry = receipt.price ?? draft.price ?? draft.referencePrice ?? 0;
    const ratio = plannedRatio(entry, draft, direction);
    const openedAt = isoAt(receipt.executedAt);
    const strategy = meta?.strategy?.trim() || '';
    const thesis = meta?.thesis?.trim() || '';
    return {
        ...accountFields(venue, mode),
        id: `live-${venue}-${receipt.orderId || receipt.executedAt}`,
        source: 'manual',
        outcome: TradeOutcome.PENDING,
        timestamp: openedAt,
        decidedAt: openedAt,
        leverage: draft.leverage ?? 1,
        analysis: {
            ...UNKNOWN_ANALYSIS,
            coinName: receipt.symbol,
            direction,
            strategy,
            activeStrategies: strategy ? [strategy] : [],
            entryPoints: [{ description: `${shortName} ${mode} ${receipt.orderType}`, price: String(entry) }],
            stopLoss: draft.stopLoss !== undefined ? String(draft.stopLoss) : '—',
            takeProfit: draft.takeProfit !== undefined ? [{ price: String(draft.takeProfit) }] : [],
            ...(ratio > 0 ? { rrRatio: ratio } : {}),
            historicalCorrelation: thesis || `${shortName} (${mode}) order #${receipt.orderId}`,
            createdAt: openedAt,
        },
    } as LoggedTrade;
};

const outcomeOf = (netUsd: number): TradeOutcome => {
    if (netUsd > 0.01) return TradeOutcome.WIN;
    return netUsd < -0.01 ? TradeOutcome.LOSS : TradeOutcome.BREAKEVEN;
};

/** Neutral when the exchange does not say. Binance's income list has no side, and a guess would be wrong half the time. */
const directionOf = (side: string | undefined): 'Long' | 'Short' | 'Neutral' => {
    const text = (side ?? '').trim().toLowerCase();
    if (text === 'long') return 'Long';
    return text === 'short' ? 'Short' : 'Neutral';
};

/** Such as " · exit 101 · fees $0.12", or an empty text. */
const closeDetails = ({ exitPrice, feesUsd, fundingUsd }: ExchangeClosedFill): string => {
    const amount = (name: string, usd: number): string[] => Number.isFinite(usd) && usd !== 0 ? [`${name} $${usd.toFixed(2)}`] : [];
    return [
        ...(isPositive(exitPrice) ? [`exit ${exitPrice}`] : []),
        ...amount('fees', feesUsd),
        ...amount('funding', fundingUsd),
    ].map(part => ` · ${part}`).join('');
};

/**
 * A closed position that the exchange reports. The id stays the same on every sync, so the log can skip one it already has.
 * The exit price is never saved as a target: a target is what was planned before the trade.
 */
export const closedFillToLoggedTrade = (
    fill: ExchangeClosedFill,
    { venue, mode }: Pick<ExchangeAccountSnapshot, 'venue' | 'mode'>,
): LoggedTrade => {
    const { shortName } = EXCHANGE_VENUES[venue];
    const netUsd = round2(fill.realizedPnlUsd);
    const closedAt = isoAt(isPositive(fill.closedAt) ? fill.closedAt : Date.now());
    const openedAt = isPositive(fill.openedAt) ? isoAt(fill.openedAt) : undefined;
    const entry = isPositive(fill.entryPrice) ? fill.entryPrice : undefined;
    const leverage = fill.leverage && fill.leverage >= 1 ? fill.leverage : 1;
    const marginUsd = entry && isPositive(fill.quantity) ? (entry * fill.quantity) / leverage : 0;
    return {
        ...accountFields(venue, mode),
        id: `real-fill-${venue}-${mode}-${fill.fillId}`,
        source: 'imported',
        outcome: outcomeOf(netUsd),
        timestamp: closedAt,
        ...(openedAt ? { decidedAt: openedAt } : {}),
        outcomeResolvedAt: closedAt,
        leverage,
        pnlAmount: netUsd,
        ...(marginUsd > 0 ? { pnlPercent: Math.round((netUsd / marginUsd) * 10_000) / 100 } : {}),
        analysis: {
            ...UNKNOWN_ANALYSIS,
            coinName: fill.symbol.trim().toUpperCase(),
            direction: directionOf(fill.side),
            strategy: '',
            activeStrategies: [],
            entryPoints: [{ description: `${shortName} ${mode} synced fill`, price: entry !== undefined ? String(entry) : '—' }],
            stopLoss: '—',
            takeProfit: [],
            historicalCorrelation: `Synced closed fill #${fill.fillId} (${shortName} ${mode}${closeDetails(fill)})`,
            ...(openedAt ? { createdAt: openedAt } : {}),
        },
    } as LoggedTrade;
};
