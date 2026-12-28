/**
 * Finds what is worth telling about an open paper trade as its price moves: a fill or an exit, a round number of R, a
 * price near the stop or target, profit given back, a sudden BTC move against it, and the end of a candle.
 * Pure: what was already told is kept in the tracker that the caller passes in.
 */
import type { PaperAccount, PaperEvent, PaperPosition, PaperSettledTrade, PaperSide } from './paperCore';
import { initialStopDistance } from './paperEarlyExit';

// ── settings ────────────────────────────────────────────────────────────────

export interface PaperTradeWatchConfig {
    /** Whether August's own model reviews the trades. The events are always found. */
    enabled: boolean;
    /** On: the model's decision is carried out on the paper trade. Off: it is only shown. */
    autoManage: boolean;
    candleReviewTf: '5m' | '15m';
    /** How far BTC must move within 5 minutes, in percent. */
    btcShockPct: number;
    /** Between two reviews of one position, unless something urgent happens. */
    minCooldownSec: number;
}

export const DEFAULT_TRADE_WATCH_CONFIG: Readonly<PaperTradeWatchConfig> = Object.freeze({
    enabled: true,
    autoManage: true,
    candleReviewTf: '5m',
    btcShockPct: 0.35,
    minCooldownSec: 45,
});

const between = (value: unknown, min: number, max: number, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

export const normalizeTradeWatchConfig = (
    raw: Partial<PaperTradeWatchConfig> | null | undefined,
): PaperTradeWatchConfig => ({
    enabled: raw?.enabled !== false,
    autoManage: raw?.autoManage !== false,
    candleReviewTf: raw?.candleReviewTf === '15m' ? '15m' : '5m',
    btcShockPct: between(raw?.btcShockPct, 0.15, 2, DEFAULT_TRADE_WATCH_CONFIG.btcShockPct),
    minCooldownSec: Math.round(between(raw?.minCooldownSec, 15, 600, DEFAULT_TRADE_WATCH_CONFIG.minCooldownSec)),
});

// ── events ──────────────────────────────────────────────────────────────────

export type TradeWatchEventKind =
    | 'order_filled'
    | 'position_closed'
    | 'r_milestone'
    | 'sl_proximity'
    | 'tp_proximity'
    | 'profit_giveback'
    | 'btc_shock'
    | 'candle_close'
    | 'supervisor_action';

export type TradeWatchSeverity = 'info' | 'warning' | 'urgent';

export type SupervisorAction = 'HOLD' | 'TRAIL_BE' | 'MODIFY_SL' | 'PARTIAL_TP' | 'CUT_EARLY';

export interface TradeWatchEvent {
    /** Counts up from 1 each time August starts. */
    seq: number;
    id: string;
    at: number;
    profile: string;
    symbol: string;
    kind: TradeWatchEventKind;
    severity: TradeWatchSeverity;
    positionId?: string;
    orderId?: string;
    side?: PaperSide;
    markPrice?: number;
    entryPrice?: number;
    stopLoss?: number;
    takeProfits?: number[];
    unrealizedPnlUsd?: number;
    realizedPnlUsd?: number;
    /** `position_closed` only: a part of the position is still open. */
    partialExit?: boolean;
    unrealizedR?: number;
    roePct?: number;
    /** The best result so far, in R. */
    peakR?: number;
    btcMove5mPct?: number;
    /** `supervisor_action` only. */
    action?: SupervisorAction;
    executed?: boolean;
    summary: string;
}

export type NewTradeWatchEvent = Omit<TradeWatchEvent, 'seq' | 'id'>;

// ── the numbers of one position ─────────────────────────────────────────────

export interface PositionMetrics {
    unrealizedPnlUsd: number;
    unrealizedR: number | null;
    roePct: number | null;
    /** Part of the first stop distance that is left before the stop. Null once the stop is at the entry or better. */
    slDistanceFraction: number | null;
    /** Part of the way to the first target that is left. */
    tp1DistanceFraction: number | null;
}

export const computePositionMetrics = (position: PaperPosition, mark: number): PositionMetrics => {
    const { entryPrice, stopLoss, qty, marginUsd } = position;
    const forward = position.side === 'long' ? 1 : -1;
    const gain = forward * (mark - entryPrice);
    const oneR = initialStopDistance(position);
    const stopIsBehindEntry = forward * (entryPrice - stopLoss) > 0;
    const target: number | undefined = position.takeProfits[0];
    const wayToTarget = Number.isFinite(target) ? forward * (target - entryPrice) : 0;
    return {
        unrealizedPnlUsd: gain * qty,
        unrealizedR: oneR > 0 ? gain / oneR : null,
        roePct: marginUsd > 0 ? (gain * qty / marginUsd) * 100 : null,
        slDistanceFraction: stopIsBehindEntry && oneR > 0 ? forward * (mark - stopLoss) / oneR : null,
        tp1DistanceFraction: wayToTarget > 0 ? forward * (target - mark) / wayToTarget : null,
    };
};

/** The best result the position has had, in R, from the high and low the account keeps. */
const bestRSoFar = (position: PaperPosition): number => {
    const oneR = initialStopDistance(position);
    const best = position.side === 'long' ? position.highPrice : position.lowPrice;
    if (oneR <= 0 || typeof best !== 'number' || !(best > 0)) return 0;
    const gain = position.side === 'long' ? best - position.entryPrice : position.entryPrice - best;
    return Math.max(0, gain / oneR);
};

export const signedRText = (r: number | null): string => (r === null ? '' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);
/** Without the long tail that a calculated price can have. */
const priceText = (price: number): string => String(Number(price.toPrecision(8)));
const signedUsdText = (usd: number): string => `${usd >= 0 ? '+' : '-'}$${Math.abs(usd).toFixed(2)}`;

// ── what was already told ───────────────────────────────────────────────────

type RepeatingKind = 'sl_proximity' | 'tp_proximity' | 'profit_giveback' | 'btc_shock';

interface PositionWatchState {
    peakR: number;
    /** Labels of the R milestones that were told. Each is told once. */
    milestones: Set<string>;
    lastToldAt: Partial<Record<RepeatingKind, number>>;
    /** The candle the last price was in, counted from 1970. */
    candle: number;
}

export interface ProfileWatchTracker {
    positions: Map<string, PositionWatchState>;
}

export const createProfileWatchTracker = (): ProfileWatchTracker => ({ positions: new Map() });

interface Milestone { label: string; r: number; severity: TradeWatchSeverity }

const MILESTONES: readonly Milestone[] = [
    { label: '+0.5R', r: 0.5, severity: 'info' },
    { label: '+0.75R', r: 0.75, severity: 'warning' },
    { label: '+1.0R', r: 1, severity: 'warning' },
    { label: '+1.5R', r: 1.5, severity: 'warning' },
    { label: '+2.0R', r: 2, severity: 'warning' },
    { label: '-0.5R', r: -0.5, severity: 'warning' },
];

const isReached = (milestone: Milestone, r: number): boolean => (milestone.r > 0 ? r >= milestone.r : r <= milestone.r);

/** The shortest time between two events of the same kind for one position. */
const REPEAT_AFTER_MS: Readonly<Record<RepeatingKind, number>> = {
    sl_proximity: 120_000,
    tp_proximity: 120_000,
    profit_giveback: 180_000,
    btc_shock: 180_000,
};

const NEAR_STOP_FRACTION = 0.25;
const NEAR_TARGET_FRACTION = 0.15;
/** Profit counts as given back when at most this part is left of a best result of at least `GIVEBACK_FROM_R`. */
const GIVEBACK_LEFT = 0.6;
const GIVEBACK_FROM_R = 0.75;

// ── finding events ──────────────────────────────────────────────────────────

export interface DetectWatchEventsInput {
    profile: string;
    /** The account after the price update. */
    account: PaperAccount;
    symbol: string;
    markPrice: number | null;
    tickEvents?: readonly PaperEvent[];
    settlements?: readonly PaperSettledTrade[];
    btcMove5mPct?: number | null;
    config?: PaperTradeWatchConfig;
    nowMs: number;
}

const isFill = (event: PaperEvent): boolean =>
    (event.type === 'entry_fill' || event.type === 'pending_fill') && Boolean(event.positionId);

const fillEvent = (input: DetectWatchEventsInput, fill: PaperEvent): NewTradeWatchEvent => {
    const symbol = fill.symbol.trim().toUpperCase();
    const position = input.account.positions.find(p => p.id === fill.positionId);
    const what = position
        ? `${position.side.toUpperCase()} ${position.leverage}x filled @ ${priceText(position.entryPrice)} (SL ${position.stopLoss}, TP ${position.takeProfits.join('/') || '—'})`
        : 'filled';
    return {
        at: fill.at || input.nowMs,
        profile: input.profile,
        symbol,
        kind: 'order_filled',
        severity: 'info',
        positionId: fill.positionId,
        ...(fill.orderId ? { orderId: fill.orderId } : {}),
        side: position?.side,
        markPrice: input.markPrice ?? position?.entryPrice,
        entryPrice: position?.entryPrice,
        stopLoss: position?.stopLoss,
        takeProfits: position?.takeProfits,
        summary: `${symbol} ${what}`,
    };
};

const exitEvent = (input: DetectWatchEventsInput, exit: PaperSettledTrade): NewTradeWatchEvent => {
    const partialExit = input.account.positions.some(p => p.id === exit.positionId);
    return {
        at: exit.closedAt || input.nowMs,
        profile: input.profile,
        symbol: exit.symbol.trim().toUpperCase(),
        kind: 'position_closed',
        severity: exit.exitReason === 'liquidation' || exit.exitReason === 'sl' ? 'urgent' : 'info',
        positionId: exit.positionId,
        side: exit.side,
        markPrice: exit.exitPrice,
        entryPrice: exit.entryPrice,
        realizedPnlUsd: exit.netPnlUsd,
        partialExit,
        summary: `${exit.symbol} ${exit.side.toUpperCase()} ${partialExit ? 'partial exit' : 'closed'} (${exit.exitReason}) @ ${priceText(exit.exitPrice)} · net ${signedUsdText(exit.netPnlUsd)}`,
    };
};

/**
 * Milestones that a position had already passed when it is first seen, for example after a restart, are not news. One
 * that was filled in this very update has passed none.
 */
const startWatching = (position: PaperPosition, r: number | null, isNew: boolean, candle: number): PositionWatchState => ({
    peakR: Math.max(bestRSoFar(position), r ?? 0),
    milestones: new Set(isNew || r === null ? [] : MILESTONES.filter(m => isReached(m, r)).map(m => m.label)),
    lastToldAt: {},
    candle,
});

/** The events of one position at the price `mark`. Updates `state`. */
const positionEvents = (
    input: DetectWatchEventsInput,
    config: PaperTradeWatchConfig,
    position: PaperPosition,
    mark: number,
    state: PositionWatchState,
    candle: number,
): NewTradeWatchEvent[] => {
    const events: NewTradeWatchEvent[] = [];
    const metrics = computePositionMetrics(position, mark);
    const { unrealizedR: r, slDistanceFraction: toStop, tp1DistanceFraction: toTarget } = metrics;
    const symbol = position.symbol.trim().toUpperCase();
    const name = `${symbol} ${position.side.toUpperCase()}`;
    const now = `mark ${mark}, ${signedRText(r)}`;
    state.peakR = Math.max(state.peakR, r ?? 0);

    const tell = (
        kind: TradeWatchEventKind,
        severity: TradeWatchSeverity,
        summary: string,
        extra: Partial<NewTradeWatchEvent> = {},
    ): void => {
        events.push({
            at: input.nowMs,
            profile: input.profile,
            symbol,
            kind,
            severity,
            positionId: position.id,
            side: position.side,
            markPrice: mark,
            entryPrice: position.entryPrice,
            stopLoss: position.stopLoss,
            takeProfits: position.takeProfits,
            unrealizedPnlUsd: Number(metrics.unrealizedPnlUsd.toFixed(2)),
            ...(r !== null ? { unrealizedR: Number(r.toFixed(3)) } : {}),
            ...(metrics.roePct !== null ? { roePct: Number(metrics.roePct.toFixed(2)) } : {}),
            peakR: Number(state.peakR.toFixed(3)),
            ...extra,
            summary,
        });
    };
    /** True when this kind may be told again; it then counts as told. */
    const isDue = (kind: RepeatingKind): boolean => {
        if (input.nowMs - (state.lastToldAt[kind] ?? 0) < REPEAT_AFTER_MS[kind]) return false;
        state.lastToldAt[kind] = input.nowMs;
        return true;
    };

    if (r !== null) {
        for (const milestone of MILESTONES) {
            if (state.milestones.has(milestone.label) || !isReached(milestone, r)) continue;
            state.milestones.add(milestone.label);
            tell('r_milestone', milestone.severity,
                `${name} hit ${milestone.label} (mark ${mark}, uPnL ${signedUsdText(metrics.unrealizedPnlUsd)}, ${signedRText(r)})`);
        }
    }
    if (toStop !== null && toStop > 0 && toStop <= NEAR_STOP_FRACTION && isDue('sl_proximity')) {
        tell('sl_proximity', 'urgent',
            `${name} near SL ${position.stopLoss} (${Math.round(toStop * 100)}% buffer left, ${now})`);
    }
    if (toTarget !== null && toTarget > 0 && toTarget <= NEAR_TARGET_FRACTION && isDue('tp_proximity')) {
        tell('tp_proximity', 'warning', `${name} approaching TP1 ${position.takeProfits[0]} (${now})`);
    }
    if (r !== null && state.peakR >= GIVEBACK_FROM_R && r <= state.peakR * GIVEBACK_LEFT && isDue('profit_giveback')) {
        tell('profit_giveback', 'urgent',
            `${name} gave back profit from peak +${state.peakR.toFixed(2)}R to ${signedRText(r)} (mark ${mark})`);
    }
    const btcMove = input.btcMove5mPct;
    if (symbol !== 'BTCUSDT' && typeof btcMove === 'number' && Number.isFinite(btcMove)) {
        const against = position.side === 'long' ? -btcMove : btcMove;
        if (against >= config.btcShockPct && isDue('btc_shock')) {
            tell('btc_shock', 'urgent',
                `BTC moved ${btcMove >= 0 ? '+' : ''}${btcMove.toFixed(2)}% in 5m against ${name} (${now})`,
                { btcMove5mPct: Number(btcMove.toFixed(3)) });
        }
    }
    if (candle > state.candle) {
        state.candle = candle;
        tell('candle_close', 'info',
            `${symbol} ${config.candleReviewTf} candle closed @ ${mark} · ${position.side.toUpperCase()} ${signedUsdText(metrics.unrealizedPnlUsd)} (${signedRText(r)})`);
    }
    return events;
};

export const detectTradeWatchEvents = (
    tracker: ProfileWatchTracker,
    input: DetectWatchEventsInput,
): NewTradeWatchEvent[] => {
    const config = input.config ?? DEFAULT_TRADE_WATCH_CONFIG;
    const fills = (input.tickEvents ?? []).filter(isFill);
    const events = [
        ...fills.map(fill => fillEvent(input, fill)),
        ...(input.settlements ?? []).map(exit => exitEvent(input, exit)),
    ];
    const openIds = new Set(input.account.positions.map(p => p.id));
    for (const id of [...tracker.positions.keys()]) {
        if (!openIds.has(id)) tracker.positions.delete(id);
    }

    const symbol = (input.symbol || '').trim().toUpperCase();
    const mark = input.markPrice;
    if (!symbol || mark === null || !Number.isFinite(mark) || mark <= 0) return events;
    const candle = Math.floor(input.nowMs / (config.candleReviewTf === '15m' ? 900_000 : 300_000));
    for (const position of input.account.positions) {
        if (position.symbol.trim().toUpperCase() !== symbol) continue;
        let state = tracker.positions.get(position.id);
        if (!state) {
            const isNew = fills.some(fill => fill.positionId === position.id);
            state = startWatching(position, computePositionMetrics(position, mark).unrealizedR, isNew, candle);
            tracker.positions.set(position.id, state);
        }
        events.push(...positionEvents(input, config, position, mark, state, candle));
    }
    return events;
};
