/**
 * Limits for a trading day, worked out from the trade log alone: no model and no exceptions in the heat of the moment.
 * A day is a UTC day.
 * Defaults: 2% loss of the account, 2 trades, a pause after 2 losses in a row, and 4 hours of waiting after a loss.
 * FTMO's looser set is below.
 * It warns at 50% of the daily loss, more strongly at 80%, and stops at 100% until the next UTC day.
 */

import { LoggedTrade } from '../../types/trade';
import { TradeOutcome } from '../../types/enums';
import { getActiveUsername } from '../../utils/activeUser';
import { filterTradesBySimulationMode, isSimulatedTrade } from '../tracking/paperExecution';

export interface SessionGuardConfig {
    /** Daily loss limit as a fraction of equity (0.02 = 2%). */
    dailyLossLimitPct: number;
    /** Max trades opened per UTC day. */
    maxTradesPerDay: number;
    /** Consecutive-loss count that triggers a streak pause. */
    lossStreakPause: number;
    /** Post-loss cooldown in minutes. */
    postLossCooldownMin: number;
    /** The risk per trade in percent of the account. Needed for rows that have only a percent and no amount. */
    tradeRiskPercent: number;
}

export const DEFAULT_SESSION_GUARD: SessionGuardConfig = {
    dailyLossLimitPct: 0.02,
    maxTradesPerDay: 2,
    lossStreakPause: 2,
    postLossCooldownMin: 240,
    tradeRiskPercent: 1,
};

/** FTMO's looser limits. */
export const FTMO_SESSION_GUARD: SessionGuardConfig = {
    ...DEFAULT_SESSION_GUARD,
    dailyLossLimitPct: 0.03,
    maxTradesPerDay: 3,
};

/**
 * Profit of a row in dollars. `pnlAmount` wins. `pnlPercent` includes leverage and is a percent of the margin; the
 * margin is `investmentAmount`, or else the planned risk (-200 on a $100 margin is -$200).
 */
export const rowPnlUsd = (
    t: LoggedTrade,
    equityUsd: number,
    tradeRiskPercent = 1,
): number => {
    if (typeof t.pnlAmount === 'number' && Number.isFinite(t.pnlAmount)) return t.pnlAmount;
    if (typeof t.pnlPercent !== 'number' || !Number.isFinite(t.pnlPercent)) return 0;
    const margin = t.investmentAmount && t.investmentAmount > 0
        ? t.investmentAmount
        : equityUsd * (tradeRiskPercent / 100);
    if (margin <= 0) return 0;
    return (t.pnlPercent / 100) * margin;
};

type GuardLevel = 'clear' | 'notice' | 'warning' | 'standdown';

interface SessionGuardVerdict {
    /** The worst active level; sets the colour of the banner. */
    level: GuardLevel;
    /** Realized P&L for the current UTC day, in dollars. */
    dayPnlUsd: number;
    /** Equity fraction the day P&L represents (0 when equity unknown). */
    dayPnlPct: number;
    /** Trades opened in the current UTC day (any non-skipped entry). */
    tradesToday: number;
    /** Consecutive losses ending at the most recent closed trade. */
    lossStreak: number;
    /** True when the daily-loss limit is fully consumed. */
    dailyLossHit: boolean;
    /** True when today's trade count reached the cap. */
    tradeCapHit: boolean;
    /** True when the loss streak reached the pause threshold. */
    streakPauseActive: boolean;
    /** Cooldown end time (ISO) when a post-loss cooldown is running. */
    cooldownActiveUntil?: string;
    /** Human-readable lines for the banner + debate-context block. */
    warnings: string[];
    /** 0-1 usage of the daily loss budget (drives warn/interstitial tiers). */
    lossBudgetUsed: number;
}

/** UTC midnight of the day containing `now` (or the current instant). */
export const utcDayStart = (now: Date = new Date()): Date => {
    const d = new Date(now);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

const isOpenOfDay = (ts: string | undefined, dayStart: number, now: number): boolean => {
    if (!ts) return false;
    const t = Date.parse(ts);
    return Number.isFinite(t) && t >= dayStart && t <= now;
};

/** Today's closed profit in dollars, row by row through `rowPnlUsd`. */
const dayPnl = (trades: LoggedTrade[], dayStart: number, now: number, equityUsd: number, tradeRiskPercent = 1): number => {
    let total = 0;
    for (const t of filterTradesBySimulationMode(trades, 'real')) {
        if (!isOpenOfDay(t.timestamp, dayStart, now)) continue;
        total += rowPnlUsd(t, equityUsd, tradeRiskPercent);
    }
    return total;
};

/** Consecutive losses ending at the most recent CLOSED trade (wins reset). */
const currentLossStreak = (trades: LoggedTrade[], now: number): number => {
    const closed = trades
        .filter(t => t.timestamp && Date.parse(t.timestamp) <= now
            && (t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS))
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    let streak = 0;
    for (let i = closed.length - 1; i >= 0; i--) {
        if (closed[i].outcome === TradeOutcome.LOSS) streak++;
        else break;
    }
    return streak;
};

/**
 * The session-state verdict for right now. `now` and `equityUsd` are
 * parameters (not reads) so tests can pin the UTC boundary.
 */
export const assessSession = (
    allTrades: LoggedTrade[],
    equityUsd: number,
    config: SessionGuardConfig = DEFAULT_SESSION_GUARD,
    now: Date = new Date(),
): SessionGuardVerdict => {
    // Paper rows never consume the LIVE day-loss budget, trade cap or streak
    // pause. One filter here covers every consumer below; the private helpers
    // repeat it so no future caller can reintroduce simulated evidence.
    const trades = filterTradesBySimulationMode(allTrades, 'real');
    // Without an account size there is no loss limit, so the guard can't say "clear". Trades and losses in a row are
    // still counted.
    if (!(equityUsd > 0)) {
        const tradesTodayNoEq = trades.filter(t =>
            isOpenOfDay(t.analysis?.createdAt ?? t.timestamp, utcDayStart(now).getTime(), now.getTime())
            && t.outcome !== TradeOutcome.SKIPPED
            && t.outcome !== TradeOutcome.ENTRY_NOT_HIT,
        ).length;
        return {
            level: 'standdown',
            dayPnlUsd: 0,
            dayPnlPct: 0,
            tradesToday: tradesTodayNoEq,
            lossStreak: currentLossStreak(trades, now.getTime()),
            dailyLossHit: false,
            tradeCapHit: false,
            streakPauseActive: false,
            warnings: ['Equity not set — add your account equity in Settings before trading.'],
            lossBudgetUsed: 0,
        };
    }
    const nowMs = now.getTime();
    const dayStart = utcDayStart(now).getTime();
    const pnl = dayPnl(trades, dayStart, nowMs, equityUsd, config.tradeRiskPercent ?? 1);
    const eq = equityUsd;
    const lossBudgetUsd = eq * config.dailyLossLimitPct;
    // Only losses count. A day in profit never trips it.
    const lossConsumedUsd = Math.min(0, pnl);
    const lossBudgetUsed = lossBudgetUsd > 0 ? Math.min(1, Math.abs(lossConsumedUsd) / lossBudgetUsd) : 0;
    const dayPct = eq > 0 ? pnl / eq : 0;

    const tradesToday = trades.filter(t =>
        // Counted by when the trade was opened. `timestamp` is when the result was written, which can be the next day.
        isOpenOfDay(t.analysis?.createdAt ?? t.timestamp, dayStart, nowMs)
        && t.outcome !== TradeOutcome.SKIPPED
        && t.outcome !== TradeOutcome.ENTRY_NOT_HIT,
    ).length;

    const streak = currentLossStreak(trades, nowMs);
    const dailyLossHit = lossBudgetUsed >= 1;
    const tradeCapHit = tradesToday >= config.maxTradesPerDay;
    // 0 = disabled: a trader (or a risk-change card) that sets the pause to
    // 0 means "no streak pause", not "pause every session".
    const streakPauseActive = config.lossStreakPause > 0 && streak >= config.lossStreakPause;

    // Post-loss cooldown: the most recent CLOSED trade is a loss and it is
    // younger than the cooldown window.
    const closed = trades
        .filter(t => !isSimulatedTrade(t))
        .filter(t => t.timestamp && Date.parse(t.timestamp) <= nowMs
            && (t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS))
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const lastClosed = closed[closed.length - 1];
    let cooldownActiveUntil: string | undefined;
    if (lastClosed?.outcome === TradeOutcome.LOSS && lastClosed.timestamp) {
        const endsAt = Date.parse(lastClosed.timestamp) + config.postLossCooldownMin * 60_000;
        if (endsAt > nowMs) cooldownActiveUntil = new Date(endsAt).toISOString();
    }

    const warnings: string[] = [];
    if (dailyLossHit) {
        warnings.push(`Daily loss limit hit (${Math.abs(dayPct * 100).toFixed(2)}% of equity) — stand down until the next UTC day.`);
    } else if (lossBudgetUsed >= 0.8) {
        warnings.push(`${Math.round(lossBudgetUsed * 100)}% of the daily loss budget used — one more loss trips the limit.`);
    } else if (lossBudgetUsed >= 0.5) {
        warnings.push(`${Math.round(lossBudgetUsed * 100)}% of the daily loss budget used.`);
    }
    if (tradeCapHit) {
        warnings.push(`Trade cap reached (${tradesToday}/${config.maxTradesPerDay} today) — the session is over.`);
    } else if (tradesToday === config.maxTradesPerDay - 1) {
        warnings.push(`${tradesToday}/${config.maxTradesPerDay} trades used today.`);
    }
    if (streakPauseActive) {
        warnings.push(`${streak} losses in a row — streak pause: step back and review before the next trade.`);
    }
    if (cooldownActiveUntil) {
        const mins = Math.ceil((Date.parse(cooldownActiveUntil) - nowMs) / 60_000);
        warnings.push(`Post-loss cooldown active for ~${mins} more minute${mins === 1 ? '' : 's'}.`);
    }

    const level: GuardLevel = dailyLossHit || tradeCapHit
        ? 'standdown'
        : lossBudgetUsed >= 0.8 || streakPauseActive || cooldownActiveUntil
            ? 'warning'
            : lossBudgetUsed >= 0.5 || tradesToday === config.maxTradesPerDay - 1
                ? 'notice'
                : 'clear';

    return {
        level,
        dayPnlUsd: pnl,
        dayPnlPct: dayPct,
        tradesToday,
        lossStreak: streak,
        dailyLossHit,
        tradeCapHit,
        streakPauseActive,
        cooldownActiveUntil,
        warnings,
        lossBudgetUsed,
    };
};

/** Compact block injected into the debate context so the moderator can weigh it. */

/** The next UTC midnight, when a stop ends at the earliest. */

// The limits are enforced: a trade that breaks one is refused, with no way around it in the moment. The trader can
// loosen the limit on a card, which takes two taps. The budget levels and a missing account size only warn.

export interface GuardEnforcement {
    /** Why a new trade is refused now, or null. The card and the journal both read it. */
    block: string | null;
    /** Non-blocking lines the card prints (budget used, equity unset). */
    warnings: string[];
}

// Once the daily loss limit is hit, it stays hit for that UTC day. The risk percent is used to work out losses, so
// lowering it would otherwise shrink today's loss and lift the stop. Only a looser daily loss limit clears it. Stored,
// so a reload changes nothing. `assessSession` doesn't know about it; `applyDailyStanddownLatch` adds it.

const DAY_LATCH_KEY_PREFIX = 'guard_day_latch_v1_';

interface DayLatch { dayStart: number; limitPct: number }

const readDayLatch = (): DayLatch | null => {
    try {
        if (typeof localStorage === 'undefined') return null;
        const raw = localStorage.getItem(`${DAY_LATCH_KEY_PREFIX}${getActiveUsername()}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as DayLatch;
        return parsed && typeof parsed.dayStart === 'number' && typeof parsed.limitPct === 'number' ? parsed : null;
    } catch { return null; }
};

const writeDayLatch = (latch: DayLatch): void => {
    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(`${DAY_LATCH_KEY_PREFIX}${getActiveUsername()}`, JSON.stringify(latch));
    } catch { /* a latch that cannot persist still holds for this session */ }
};

/**
 * Applies the day's stop to a verdict:
 * - The limit is hit: note it for today.
 * - It was hit earlier today and the limit isn't looser now: it stays hit, whatever the loss works out to.
 * - The limit is looser now: forget the note and use the new result.
 */
export const applyDailyStanddownLatch = (
    verdict: SessionGuardVerdict,
    config: SessionGuardConfig,
    now: Date = new Date(),
): SessionGuardVerdict => {
    const dayStart = utcDayStart(now).getTime();
    if (verdict.dailyLossHit) {
        const existing = readDayLatch();
        if (!existing || existing.dayStart !== dayStart || config.dailyLossLimitPct > existing.limitPct) {
            writeDayLatch({ dayStart, limitPct: config.dailyLossLimitPct });
        }
        return verdict;
    }
    const latch = readDayLatch();
    if (!latch || latch.dayStart !== dayStart) return verdict;
    if (config.dailyLossLimitPct > latch.limitPct) {
        // Loosened through the gated path: the standdown lifts.
        clearDailyStanddownLatch();
        return verdict;
    }
    if (verdict.level === 'standdown') return verdict;
    return {
        ...verdict,
        dailyLossHit: true,
        level: 'standdown',
        warnings: [...verdict.warnings, 'The daily loss limit was consumed earlier today — the standdown is latched until the limit is loosened or the UTC day rolls over.'],
    };
};

const clearDailyStanddownLatch = (): void => {
    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.removeItem(`${DAY_LATCH_KEY_PREFIX}${getActiveUsername()}`);
    } catch { /* nothing to clear */ }
};

export const __clearDailyLatchForTests = (): void => { clearDailyStanddownLatch(); };

export const guardEnforcement = (v: SessionGuardVerdict): GuardEnforcement => {
    // One gap is accepted: lowering the risk percent takes one tap and shrinks today's estimated loss for rows without
    // an amount, so it can keep the limit from being reached. Once it was reached, the day's stop holds.
    const block = v.dailyLossHit
        ? `The daily loss limit is consumed (${(v.dayPnlPct * 100).toFixed(2)}% of equity today) — the session stands down until the next UTC day. Loosen the limit through a risk-change card if you mean it.`
        : v.tradeCapHit
            ? `The trade cap is reached (${v.tradesToday} today) — the session stands down. Raise the cap through a risk-change card if you mean it.`
            : v.streakPauseActive
                ? `${v.lossStreak} losses in a row — the streak pause stands the session down until a review.`
                : v.cooldownActiveUntil
                    ? `The post-loss cooldown runs until ${v.cooldownActiveUntil} — no new trade before it lifts.`
                    : null;
    return { block, warnings: block ? [] : v.warnings };
};
