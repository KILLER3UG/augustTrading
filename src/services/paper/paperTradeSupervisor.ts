/**
 * August's own model looking after open paper trades. When something happens to one (`paperTradeWatchBus.ts`), the
 * background model is asked for one decision: hold, move the stop closer, close a part, or close it all. With "Full
 * auto" the decision is carried out, on the paper account only.
 *
 * The answer takes seconds, so it is checked again at the live price, and once more inside the account's write lock
 * (`preCommitGuard`): a stop that was moved meanwhile can never be moved back.
 */
import { fetchKlines } from '../analysis/KlineService';
import { appendAutonomyRecord } from '../trade/autonomyLedger';
import {
    backgroundCallRefusal, noteProviderError, noteProviderSuccess, recordCall, resolveBackgroundSeat, type BackgroundSeat,
} from '../trade/autonomySettings';
import type { PaperAccount, PaperOrderInput, PaperPosition } from './paperCore';
import { parseSupervisorDecision, validateSupervisorDecision, type SupervisorDecision } from './paperSupervisorDecision';
import {
    emitSupervisorWatchEvent, getBtcMove5mPct, getTrackedLiveMarks, readProfileWatchConfig, registerTradeSupervisorSink,
} from './paperTradeWatchBus';
import { computePositionMetrics, type TradeWatchEvent, type TradeWatchEventKind } from './paperTradeWatchCore';

export interface SupervisorDeps {
    getAccount: (username: string) => Promise<PaperAccount>;
    submitOrder: (
        input: PaperOrderInput,
        username: string,
        opts?: { preCommitGuard?: (account: PaperAccount) => string | null },
    ) => Promise<{ ok: boolean; error?: string; reason?: string }>;
}

// ── which event is reviewed ─────────────────────────────────────────────────

/** Highest first. Events that are not listed are never reviewed. */
const PRIORITY: Partial<Record<TradeWatchEventKind, number>> = {
    sl_proximity: 100,
    btc_shock: 95,
    profit_giveback: 90,
    order_filled: 80,
    tp_proximity: 70,
    r_milestone: 60,
    candle_close: 50,
};
const URGENT: ReadonlySet<TradeWatchEventKind> = new Set(['order_filled', 'sl_proximity', 'profit_giveback', 'btc_shock']);
const URGENT_COOLDOWN_MS = 15_000;

const lastReviewAt = new Map<string, number>();
const underReview = new Set<string>();

const positionKey = (event: TradeWatchEvent): string => `${event.profile.toLowerCase()}:${event.positionId}`;
const priorityOf = (event: TradeWatchEvent): number => PRIORITY[event.kind] ?? 0;

/** Each position's most important event, so that one update asks the model once per position. */
const topEvents = (events: readonly TradeWatchEvent[]): TradeWatchEvent[] => {
    const top = new Map<string, TradeWatchEvent>();
    for (const event of events) {
        if (!event.positionId || priorityOf(event) === 0) continue;
        const best = top.get(positionKey(event));
        if (!best || priorityOf(event) > priorityOf(best)) top.set(positionKey(event), event);
    }
    return [...top.values()];
};

// ── the question ────────────────────────────────────────────────────────────

const SUPERVISOR_SYSTEM_PROMPT = [
    'You are an active live trade supervisor watching ONE open simulated paper perp position in real time.',
    'You receive live mark price, unrealized PnL/R, the trade thesis & cancel-if rule, BTC 5m move, and recent closed 5m candles with taker-buy volume delta.',
    'Respond ONLY with ONE JSON object matching:',
    '{"action":"HOLD"|"TRAIL_BE"|"MODIFY_SL"|"PARTIAL_TP"|"CUT_EARLY","newStopLoss":<optional number>,"closePct":<optional 25-75>,"reason":"<1 concise sentence citing live numbers>"}',
    'Hard rules:',
    '- Default to HOLD when the original thesis is intact and price action is normal noise.',
    '- Use CUT_EARLY ONLY when a completed candle broke the thesis/invalidation, order flow decisively flipped against the position, or an adverse BTC shock invalidated the altcoin setup before SL.',
    '- Use TRAIL_BE only when unrealized gain >= +0.5R and momentum is stalling or a key level is reached.',
    '- Use MODIFY_SL only to TIGHTEN the stop behind a fresh printed swing (NEVER widen SL).',
    '- Use PARTIAL_TP (e.g. closePct 50) only when in profit and opposing absorption/rejection appears near target.',
    '- Cite only numbers present in the payload. Never invent prices.',
].join('\n');

const rounded = (n: number | null, digits: number): number | null => (n === null ? null : Number(n.toFixed(digits)));

/** The last closed 5-minute candles, each with how far buyers outweighed sellers, in percent of its volume. */
const recentCandles = async (symbol: string): Promise<object | null> => {
    const bars = await fetchKlines(symbol, '5m', 10).catch(() => []);
    if (bars.length < 3) return null;
    let netDeltaUsd = 0;
    // The last bar is still open.
    const closedCandles = bars.slice(-7, -1).map(bar => {
        const volume = Number(bar.volume) || 0;
        const bought = Number.isFinite(bar.takerBuyVolume) ? bar.takerBuyVolume as number : volume / 2;
        const delta = 2 * bought - volume;
        netDeltaUsd += delta * bar.close;
        return {
            t: `${new Date(bar.time * 1000).toISOString().slice(11, 16)}Z`,
            o: bar.open, h: bar.high, l: bar.low, c: bar.close,
            deltaPct: volume > 0 ? Number(((delta / volume) * 100).toFixed(1)) : 0,
        };
    });
    const lastDelta = closedCandles[closedCandles.length - 1].deltaPct;
    return {
        closedCandles,
        netDeltaUsdApprox: Math.round(netDeltaUsd),
        lastBarBias: lastDelta >= 10 ? 'buyers' : lastDelta <= -10 ? 'sellers' : 'balanced',
    };
};

const describeTrade = async (event: TradeWatchEvent, position: PaperPosition, mark: number): Promise<string> => {
    const metrics = computePositionMetrics(position, mark);
    const { slDistanceFraction } = metrics;
    return JSON.stringify({
        trigger: { kind: event.kind, severity: event.severity, summary: event.summary },
        position: {
            id: position.id,
            profile: event.profile,
            symbol: position.symbol,
            side: position.side,
            leverage: position.leverage,
            entryPrice: position.entryPrice,
            stopLoss: position.stopLoss,
            takeProfits: position.takeProfits,
            liquidationPrice: position.liquidationPrice,
            markPrice: mark,
            unrealizedPnlUsd: rounded(metrics.unrealizedPnlUsd, 2),
            unrealizedR: rounded(metrics.unrealizedR, 3),
            roePct: rounded(metrics.roePct, 1),
            slBufferRemainingPct: slDistanceFraction === null ? null : Math.round(slDistanceFraction * 100),
            strategy: position.notes?.strategy ?? null,
            thesis: position.thesis ?? null,
            cancelIf: position.notes?.cancelIf ?? null,
        },
        btcMove5mPct: rounded(getBtcMove5mPct(), 3),
        recent5mClosed: await recentCandles(position.symbol),
    });
};

const seatName = ({ config }: BackgroundSeat): string =>
    [config.selectedModel, config.name, config.id].map(name => name?.trim()).find(Boolean) ?? 'AI seat';

/** The model's raw answer, or null when it gave none. An answer counts toward the hourly limit of background calls. */
const askModel = async (seat: BackgroundSeat, question: string, username: string): Promise<string | null> => {
    try {
        const answer = await seat.complete(question, SUPERVISOR_SYSTEM_PROMPT, { maxTokens: 240, temperature: 0.1 });
        await recordCall(username);
        noteProviderSuccess();
        return answer;
    } catch {
        noteProviderError();
        return null;
    }
};

// ── carrying it out ─────────────────────────────────────────────────────────

const orderFor = (decision: SupervisorDecision, position: PaperPosition, event: TradeWatchEvent): PaperOrderInput => {
    const target = { symbol: position.symbol, position_id: position.id };
    if (decision.action === 'PARTIAL_TP') {
        return {
            action: 'close', ...target, close_pct: decision.closePct,
            notes: { closeReason: `Supervisor partial TP: ${decision.reason}`, closedBy: 'agent' },
        };
    }
    if (decision.action === 'CUT_EARLY') {
        return {
            action: 'close', ...target, close_pct: 100,
            notes: {
                closeReason: `Supervisor early cut: ${decision.reason}`,
                lesson: `Live supervisor early cut on ${event.kind}: ${decision.reason}`,
                closedBy: 'agent',
            },
        };
    }
    return { action: 'modify_sl_tp', ...target, stop_loss: decision.newStopLoss };
};

const actionDetail = ({ action, newStopLoss, closePct }: SupervisorDecision): string => {
    if (action === 'PARTIAL_TP') return ` (${closePct}%)`;
    return action === 'CUT_EARLY' ? '' : ` (SL → ${newStopLoss})`;
};

const review = async (event: TradeWatchEvent, deps: SupervisorDeps, nowMs: number): Promise<void> => {
    const { profile } = event;
    if (await backgroundCallRefusal(profile)) return;
    const seat = await resolveBackgroundSeat(profile, 'sentinel');
    if (!seat) return;
    lastReviewAt.set(positionKey(event), nowMs);

    const readPosition = async (): Promise<PaperPosition | undefined> =>
        (await deps.getAccount(profile)).positions.find(p => p.id === event.positionId);
    const asked = await readPosition();
    if (!asked) return;
    const askedAtMark = event.markPrice || asked.entryPrice;
    const answer = await askModel(seat, await describeTrade(event, asked, askedAtMark), profile);
    if (answer === null) return;

    const position = await readPosition();
    if (!position) return;
    const liveMark = (): number => getTrackedLiveMarks()[position.symbol.toUpperCase()] ?? askedAtMark;
    const mark = liveMark();
    const { decision, rejectedReason } = validateSupervisorDecision(parseSupervisorDecision(answer), position, mark);
    const { unrealizedR } = computePositionMetrics(position, mark);
    const report = (executed: boolean, summary: string): void => {
        emitSupervisorWatchEvent({
            profile,
            symbol: position.symbol,
            positionId: position.id,
            action: decision.action,
            executed,
            markPrice: mark,
            ...(unrealizedR !== null ? { unrealizedR: Number(unrealizedR.toFixed(3)) } : {}),
            summary: `[${seatName(seat)}] ${summary}`,
        });
    };

    if (decision.action === 'HOLD') {
        report(false, `HOLD: ${decision.reason}${rejectedReason ? ` (${rejectedReason})` : ''}`);
        return;
    }
    // Read now: the trader may have switched it off while the model was thinking.
    const settings = readProfileWatchConfig(profile);
    if (!settings.enabled || !settings.autoManage) {
        report(false, `${decision.action}: ${decision.reason} [alert-only: not executed]`);
        return;
    }
    const receipt = await deps.submitOrder(orderFor(decision, position, event), profile, {
        preCommitGuard: account => {
            const current = account.positions.find(p => p.id === position.id);
            if (!current) return 'position already closed';
            const check = validateSupervisorDecision(decision, current, liveMark());
            return check.ok ? null : check.rejectedReason ?? 'supervisor safety check rejected';
        },
    });
    if (!receipt.ok) {
        report(false, `${decision.action} refused (${receipt.reason ?? receipt.error ?? 'broker error'}): ${decision.reason}`);
        return;
    }
    report(true, `Executed ${decision.action}${actionDetail(decision)}: ${decision.reason}`);
    appendAutonomyRecord({
        subsystem: 'sentinel',
        summary: `Live supervisor (${profile} · ${position.symbol}): ${decision.action} — ${decision.reason}`.slice(0, 300),
        undo: { kind: 'none' },
    });
};

/** Asks the model about one event, unless its position is being reviewed or was a moment ago. */
export const evaluateTradeSupervisorEvent = async (
    event: TradeWatchEvent,
    deps: SupervisorDeps,
    nowMs: number = Date.now(),
): Promise<void> => {
    if (priorityOf(event) === 0 || !event.positionId) return;
    const settings = readProfileWatchConfig(event.profile);
    if (!settings.enabled) return;
    const key = positionKey(event);
    const cooldownMs = URGENT.has(event.kind) ? URGENT_COOLDOWN_MS : settings.minCooldownSec * 1000;
    if (underReview.has(key) || nowMs - (lastReviewAt.get(key) ?? 0) < cooldownMs) return;
    // Before the first wait, so that a second event cannot start another review.
    underReview.add(key);
    try {
        await review(event, deps, nowMs);
    } catch { /* the next event tries again */ }
    finally { underReview.delete(key); }
};

export const startPaperTradeSupervisor = (deps: SupervisorDeps): void => {
    registerTradeSupervisorSink(events => {
        for (const event of events) {
            if (event.kind === 'position_closed' && !event.partialExit) lastReviewAt.delete(positionKey(event));
        }
        for (const event of topEvents(events)) void evaluateTradeSupervisorEvent(event, deps);
    });
};

export const stopPaperTradeSupervisor = (): void => registerTradeSupervisorSink(null);

export interface TradeSupervisorStatus {
    inAppSeatAvailable: boolean;
    seatLabel: string | null;
    /** Why the model may not be asked now, or null. */
    autonomyRefusal: string | null;
}

export const getTradeSupervisorStatus = async (profile?: string): Promise<TradeSupervisorStatus> => {
    const [autonomyRefusal, seat] = await Promise.all([
        backgroundCallRefusal(profile).catch(() => null),
        resolveBackgroundSeat(profile, 'sentinel').catch(() => null),
    ]);
    return { inAppSeatAvailable: seat !== null, seatLabel: seat && seatName(seat), autonomyRefusal };
};
