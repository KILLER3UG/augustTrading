/** Turns real orders and closed positions into Trade Log entries. Those from a demo account are marked as simulated. */

import { TradeOutcome } from '../../types/enums';
import type {
    ExchangeAccountSnapshot, ExchangeClosedFill, ExchangeMode, ExchangeVenue, RealOrderDraft, RealOrderReceipt,
} from '../../types/exchange';
import type { LoggedTrade } from '../../types/trade';
import { parsePrice } from '../../utils/parsePrice';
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

const orderIdPrefix = (venue: string): string => `live-${venue}-`;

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
        id: `${orderIdPrefix(venue)}${receipt.orderId || receipt.executedAt}`,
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

/** Neutral when the exchange does not say. */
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
    const id = `real-fill-${venue}-${mode}-${fill.fillId}`;
    // Without the leverage the margin is not known, and a percentage would be wrong.
    const marginUsd = entry && fill.leverage && isPositive(fill.quantity) ? (entry * fill.quantity) / leverage : 0;
    return {
        ...accountFields(venue, mode),
        id,
        exchangeTradeId: id,
        ...(fill.entryOrderIds?.length ? { exchangeEntryOrderIds: fill.entryOrderIds } : {}),
        source: 'imported',
        outcome: fill.stillOpen ? TradeOutcome.PENDING : outcomeOf(netUsd),
        exchangeStillOpen: fill.stillOpen === true,
        timestamp: closedAt,
        ...(openedAt ? { decidedAt: openedAt } : {}),
        ...(fill.stillOpen ? {} : { outcomeResolvedAt: closedAt }),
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

const timeOf = (iso: string | undefined): number => iso ? Date.parse(iso) : NaN;

/**
 * Whether a saved row is about the same position. Rows from older versions have other ids: OKX got one per sync
 * after a partial close, and Binance got one per exit, without a side or an opening time.
 */
const isSamePosition = (row: LoggedTrade, trade: LoggedTrade): boolean => {
    if (row.id === trade.id || (row.exchangeTradeId && row.exchangeTradeId === trade.exchangeTradeId)) return true;
    if (row.source !== 'imported' || row.venue !== trade.venue || !trade.decidedAt) return false;
    if (row.analysis?.coinName !== trade.analysis?.coinName) return false;
    if (row.decidedAt) return row.decidedAt === trade.decidedAt && row.analysis?.direction === trade.analysis?.direction;
    const exitAt = timeOf(row.outcomeResolvedAt);
    return row.analysis?.direction === 'Neutral' && exitAt >= timeOf(trade.decidedAt) && exitAt <= timeOf(trade.timestamp);
};

/** August logs an order after it checked the stop, by the clock of this computer, so its time can be a little off. */
const ORDER_TIME_SLACK_MS = 2 * 60_000;
/** A waiting limit order fills at its own price. The average the exchange reports can be rounded. */
const LIMIT_PRICE_TOLERANCE = 0.0005;

const venueOf = (row: LoggedTrade): string => (row.venue ?? '').split(':')[0];
const isAugustOrder = (row: LoggedTrade): boolean => row.source === 'manual' && row.id.startsWith(orderIdPrefix(venueOf(row)));
const entryOf = (row: LoggedTrade): number => parsePrice(row.analysis?.entryPoints?.[0]?.price ?? '');
const isLimitOrder = (row: LoggedTrade): boolean => row.analysis?.entryPoints?.[0]?.description?.endsWith(' limit') === true;

/**
 * The orders placed from August that opened this position. Binance names them. OKX and Bitget do not, so there the
 * time and the price decide, and an order that fits no position stays open in the log.
 */
const ordersBehind = (trades: LoggedTrade[], trade: LoggedTrade): LoggedTrade[] => {
    const free = trades.filter(row => isAugustOrder(row) && !row.exchangeTradeId
        && row.outcome !== TradeOutcome.ENTRY_NOT_HIT && row.outcome !== TradeOutcome.SKIPPED
        && row.venue === trade.venue
        && row.analysis?.coinName?.toUpperCase() === trade.analysis?.coinName
        && row.analysis?.direction === trade.analysis?.direction);
    if (trade.exchangeEntryOrderIds) {
        const ids = new Set(trade.exchangeEntryOrderIds.map(id => orderIdPrefix(venueOf(trade)) + id));
        return free.filter(row => ids.has(row.id));
    }
    const openedAt = timeOf(trade.decidedAt);
    const sinceOpen = (row: LoggedTrade): number => timeOf(row.decidedAt) - openedAt;
    const during = free.filter(row => !isLimitOrder(row) && sinceOpen(row) >= 0 && timeOf(row.decidedAt) <= timeOf(trade.timestamp));
    if (during.length > 0 || trades.some(row => isAugustOrder(row) && row.exchangeTradeId === trade.exchangeTradeId)) return during;
    const nearest = free
        .filter(row => Math.abs(sinceOpen(row)) <= ORDER_TIME_SLACK_MS)
        .sort((a, b) => Math.abs(sinceOpen(a)) - Math.abs(sinceOpen(b)));
    if (nearest.length > 0) return nearest.slice(0, 1);
    const waited = free.filter(row => isLimitOrder(row) && sinceOpen(row) < 0
        && Math.abs(entryOf(trade) - entryOf(row)) <= entryOf(row) * LIMIT_PRICE_TOLERANCE);
    return waited.slice(0, 1);
};

/** The result from the exchange on the row of the order, which keeps its plan, its leverage and its time. */
const withOrderPlan = (order: LoggedTrade, trade: LoggedTrade): Partial<LoggedTrade> => ({
    source: order.source,
    decidedAt: order.decidedAt,
    leverage: order.leverage,
    // An older percentage was a guess from the chart.
    pnlPercent: trade.pnlPercent,
    analysis: Number.isFinite(entryOf(trade))
        ? { ...order.analysis, entryPoints: [{ ...order.analysis.entryPoints[0], price: String(entryOf(trade)) }] }
        : order.analysis,
});

/** What the trader entered by hand. An amount they left out comes from the exchange when both agree on the result. */
const correctedResult = (row: LoggedTrade, trade: LoggedTrade): Partial<LoggedTrade> => ({
    outcome: row.outcome,
    pnlAmount: row.pnlAmount ?? (row.outcome === trade.outcome ? trade.pnlAmount : undefined),
    resolutionSource: row.resolutionSource,
});

/**
 * Puts a trade from an exchange in the log. A position that is already there is updated instead of added again, and
 * keeps its notes. So does an order placed from August. A result the trader corrected stays. Returns the same list
 * when nothing changed.
 */
export const mergeExchangeTrade = (trades: LoggedTrade[], trade: LoggedTrade): LoggedTrade[] => {
    // An order placed from August has nothing newer to say about itself.
    if (trade.source !== 'imported') return trades.some(row => row.id === trade.id) ? trades : [trade, ...trades];
    const newOrders = ordersBehind(trades, trade);
    const saved = trades.filter(row => newOrders.includes(row) || isSamePosition(row, trade));
    if (saved.length === 0) return [trade, ...trades];
    // The log starts with the newest row, and the order that opened the position holds its plan.
    const order = saved.filter(isAugustOrder).at(-1);
    const base = order ?? saved[0];
    const upToDate = base.outcome === trade.outcome && base.pnlAmount === trade.pnlAmount && base.timestamp === trade.timestamp;
    // A corrected entry price alone leaves the row open, and the result still has to come.
    const corrected = saved.find(row => row.resolutionSource === 'correction' && row.outcome !== TradeOutcome.PENDING);
    if (saved.length === 1 && newOrders.length === 0 && (upToDate || corrected)) return trades;
    const merged: LoggedTrade = {
        ...Object.assign({}, ...saved.filter(row => row !== base).reverse(), base),
        ...trade,
        ...(order ? withOrderPlan(order, trade) : {}),
        ...(corrected ? correctedResult(corrected, trade) : {}),
        id: base.id,
    };
    return trades.flatMap(row => row === base ? [merged] : saved.includes(row) ? [] : [row]);
};
