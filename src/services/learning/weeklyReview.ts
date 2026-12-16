/**
 * Weekly review — the deterministic week-stats
 * assembly + ONE moderator-provider call synthesizing exactly ONE
 * improvement impulse (Edgewonk cadence: one impulse, not a lecture).
 *
 * Trigger: at app start via runWeeklyReviewIfDue — due when >=7 days since
 * the last digest AND >=3 closed trades since. Rendered as a Journal card; stored in
 * Preferences per user.
 */

import { LoggedTrade } from '../../types/trade';
import { TradeOutcome } from '../../types/enums';
import { getPreferenceObject, setPreferenceObject } from '../infrastructure/PreferencesService';
import { buildDisciplineAnalytics, effectiveRMultiple } from '../../utils/disciplineAnalytics';
import { sendChatRequest } from '../providers/GenericProviderService';
import { getFirstReadyProvider } from '../../utils/providerUtils';
import { pickActiveModelConfig } from '../infrastructure/ActiveModelConfig';
import { loadProviderConfigs } from '../infrastructure/ProviderConfigService';
import { ProviderConfig } from '../../types/provider';
import { readSignals } from '../signals/signalLedger';
import { sanitizeErrorText } from '../../utils/runStatus';
import {
    buildExecutionAutopsy,
    formatAutopsyForPrompt,
    type ExecutionAutopsyReport,
} from './executionAutopsyCore';
import { devLog } from '../../utils/devLog';

const KEY_PREFIX = 'weekly_review_v1_';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Closed trades before a review card is worth generating.
 *
 * EXPORTED and used by monthlyReport, which declared the same rule as its own
 * private copy. Two review periods that disagree about how much evidence a
 * review needs would show the trader a weekly card one week and a monthly card
 * the next from the same three trades, with nothing to explain the difference.
 *
 * They are the same number today and are meant to be: a review is a review. If
 * a monthly review ever genuinely wants a higher bar, give it its own named
 * constant and say why in a comment - do not quietly re-point this one, which
 * would move the weekly review with it.
 */
export const MIN_CLOSED_TRADES_FOR_REVIEW = 3;

/**
 * O-79 — the honest state of the weekly review before a digest exists. The
 * card used to return null, so "not enough trades yet", "due but no model"
 * and "never ran" all looked like nothing. Counts the SAME closed-in-7-days
 * set `runWeeklyReview` gates on, so the bar cannot promise a review the
 * generator would refuse.
 */
export interface WeeklyReviewProgress {
    closed: number;
    needed: number;
    remaining: number;
    ready: boolean;
}

export const weeklyReviewProgress = (trades: LoggedTrade[], nowMs: number): WeeklyReviewProgress => {
    const closed = buildWeekStats(trades, nowMs).closed;
    const needed = MIN_CLOSED_TRADES_FOR_REVIEW;
    const remaining = Math.max(0, needed - closed);
    return { closed: Math.min(closed, needed), needed, remaining, ready: remaining === 0 };
};

export interface WeeklyReviewDigest {
    /** ISO timestamp of the week this digest covers (its end). */
    generatedAt: string;
    /** Deterministic week stats (the numbers the impulse must cite). */
    stats: {
        closed: number;
        wins: number;
        losses: number;
        netPnlUsd: number;
        /** How many of `closed` actually carry a dollar figure. A journal of
         *  percentage-only trades sums to `$0`, and a `$0` week is a fabrication
         *  the coach prompt is then told to be "grounded in" (the 2026-10-27 audit A-5). */
        dollarRows: number;
        avgR: number | null;
        adherenceFollowedPct: number | null;
        topMistake: string | null;
        givebackDays: number;
    };
    /** The ONE improvement impulse from the moderator call. */
    impulse: string;
    /** Provider that wrote it (provenance). */
    providerName: string;
}

import { filterTradesBySimulationMode, countSimulatedTrades, type SimulationStatsMode } from '../tracking/paperExecution';

const keyFor = (username: string): string =>
    `${KEY_PREFIX}${(username || 'default').trim() || 'default'}`;

/** Deterministic week-stats assembly over the closed trades of the window.
 *  Simulated paper rows are excluded from real weekly stats by default. */
export const buildWeekStats = (
    trades: LoggedTrade[],
    nowMs: number,
    opts?: { simulationMode?: SimulationStatsMode },
): WeeklyReviewDigest['stats'] & { simulatedExcluded?: number } => {
    const since = nowMs - WEEK_MS;
    const mode = opts?.simulationMode ?? 'real';
    const scoped = filterTradesBySimulationMode(trades, mode);
    const simulatedExcluded = mode === 'real' ? countSimulatedTrades(trades) : 0;
    const closed = scoped.filter(t =>
        (t.outcome === TradeOutcome.WIN || t.outcome === TradeOutcome.LOSS)
        && t.timestamp && Date.parse(t.timestamp) >= since);
    const wins = closed.filter(t => t.outcome === TradeOutcome.WIN);
    const losses = closed.filter(t => t.outcome === TradeOutcome.LOSS);
    const analytics = buildDisciplineAnalytics(closed);
    const rs = closed.map(effectiveRMultiple).filter((r): r is number => r !== undefined);
    const followedN = analytics.adherence.followed.n;
    const brokenN = analytics.adherence.broken.n;
    const topCost = analytics.mistakeCost[0];
    const withDollars = closed.filter(t => typeof t.pnlAmount === 'number');
    return {
        closed: closed.length,
        wins: wins.length,
        losses: losses.length,
        netPnlUsd: withDollars.reduce((s, t) => s + (t.pnlAmount as number), 0),
        dollarRows: withDollars.length,
        avgR: rs.length > 0 ? rs.reduce((s, r) => s + r, 0) / rs.length : null,
        adherenceFollowedPct: followedN + brokenN > 0
            ? Math.round((followedN / (followedN + brokenN)) * 100)
            : null,
        topMistake: topCost && topCost.totalPnlUsd < 0 ? topCost.tag : null,
        givebackDays: analytics.giveback.days,
        simulatedExcluded,
    };
};

/** Does this week actually have dollar figures? One predicate, so the prompt the
 *  coach is grounded in and the card the trader reads cannot disagree about it. */
export const weekPnlCaptured = (s: WeeklyReviewDigest['stats']): boolean =>
    (s.dollarRows ?? 0) > 0;

/** The money, or the honest absence of it. A digest stored before `dollarRows`
 *  existed cannot prove any row carried dollars, so it says "not captured"
 *  until regenerated — the alternative printed `$0` over percent-only weeks. */
export const weekPnlText = (s: WeeklyReviewDigest['stats']): string => {
    if (!weekPnlCaptured(s)) return 'not captured';
    const partial = s.dollarRows < s.closed ? ` (${s.dollarRows}/${s.closed} rows)` : '';
    return `$${Math.round(s.netPnlUsd)}${partial}`;
};

const statsLines = (s: WeeklyReviewDigest['stats']): string =>
    `Closed trades (7d): ${s.closed} (${s.wins}W/${s.losses}L)\n` +
    `Net P&L: ${weekPnlText(s)}${s.avgR !== null ? ` · avg R: ${s.avgR.toFixed(2)}` : ''}\n` +
    `Plan adherence: ${s.adherenceFollowedPct !== null ? `${s.adherenceFollowedPct}% followed` : 'not tagged'}\n` +
    (s.topMistake ? `Most expensive mistake: ${s.topMistake}\n` : '') +
    (s.givebackDays > 0 ? `Giveback days (green turned red): ${s.givebackDays}\n` : '');

/** The single-call prompt: cite the computed facts, emit ONE impulse. */
export const buildWeeklyImpulsePrompt = (
    s: WeeklyReviewDigest['stats'],
    autopsy?: ExecutionAutopsyReport | null,
): string => {
    const autopsyBlock = autopsy?.sufficientSample && autopsy.findings.length > 0
        ? `\nExecution autopsy findings (settled signal ledger):\n${formatAutopsyForPrompt(autopsy)}\n`
        : '';
    return `You are the trader's review coach. Here is this week's deterministic journal summary:\n\n` +
        `${statsLines(s)}${autopsyBlock}\n` +
        `Write EXACTLY ONE improvement impulse for next week — one concrete, ` +
        `falsifiable behavior change (max 2 sentences), grounded in the numbers ` +
        `above. Lead with process over outcome: if adherence or an autopsy leak is the weak number, ` +
        `the impulse addresses that leak, not P&L. No lecture, no lists, no ` +
        `hedging, no urgency words (never "urgent", "easy", "guaranteed"). ` +
        `If the numbers are too thin to learn from, say so in one line.`;
};

/**
 * The last attempt that produced NO digest, and why. Without it a review that
 * failed and one that never ran both rendered as the progress bar (O-79). A
 * successful run clears it; "not enough trades" is not recorded here — the
 * progress bar already measures that from the journal.
 */
export interface WeeklyReviewAttempt {
    at: string;
    outcome: 'no_model' | 'failed';
    reason?: string;
}

const attemptKeyFor = (username: string): string => `weekly_review_attempt_v1_${username || 'default'}`;

const recordAttempt = async (username: string, attempt: WeeklyReviewAttempt | null): Promise<void> => {
    try { await setPreferenceObject(attemptKeyFor(username), attempt); } catch { /* best-effort record */ }
};

/** The stored failed/no-model attempt, or null. */
export const loadWeeklyReviewAttempt = async (username: string): Promise<WeeklyReviewAttempt | null> => {
    try {
        const a = await getPreferenceObject<WeeklyReviewAttempt>(attemptKeyFor(username));
        return a && typeof a.at === 'string' && (a.outcome === 'no_model' || a.outcome === 'failed') ? a : null;
    } catch {
        return null;
    }
};

/** What the Journal card should say. Pure, so every state is testable. */
export type WeeklyReviewCardState =
    | { kind: 'digest'; digest: WeeklyReviewDigest; newerFailure: WeeklyReviewAttempt | null }
    | { kind: 'failed' | 'no_model'; attempt: WeeklyReviewAttempt }
    | { kind: 'pending'; progress: WeeklyReviewProgress }
    | { kind: 'never_ran'; progress: WeeklyReviewProgress };

export const weeklyReviewCardState = (
    digest: WeeklyReviewDigest | null,
    attempt: WeeklyReviewAttempt | null,
    progress: WeeklyReviewProgress,
): WeeklyReviewCardState => {
    if (digest) {
        const newer = attempt && Date.parse(attempt.at) > Date.parse(digest.generatedAt) ? attempt : null;
        return { kind: 'digest', digest, newerFailure: newer };
    }
    if (attempt) return { kind: attempt.outcome, attempt };
    return progress.ready ? { kind: 'never_ran', progress } : { kind: 'pending', progress };
};

/** True when a digest has never been generated or is >=7 days old. */
export const isWeeklyReviewDue = async (username: string, now = Date.now()): Promise<boolean> => {
    try {
        const prev = await getPreferenceObject<{ generatedAt?: string }>(keyFor(username));
        const ts = prev?.generatedAt ? Date.parse(prev.generatedAt) : NaN;
        if (!Number.isFinite(ts)) return true;
        return now - ts >= WEEK_MS;
    } catch {
        return true;
    }
};

/**
 * Generate + store the digest. Returns null when not due, too few closed
 * trades, or no ready provider (best-effort — never throws into boot).
 */
export const runWeeklyReview = async (
    username: string,
    trades: LoggedTrade[],
    providerConfigs: ProviderConfig[],
    now = Date.now(),
): Promise<WeeklyReviewDigest | null> => {
    const stats = buildWeekStats(trades, now);
    if (stats.closed < MIN_CLOSED_TRADES_FOR_REVIEW) return null;
    const provider = (await pickActiveModelConfig()) ?? getFirstReadyProvider(providerConfigs);
    if (!provider) {
        await recordAttempt(username, { at: new Date(now).toISOString(), outcome: 'no_model' });
        return null;
    }
    let autopsy: ExecutionAutopsyReport | null;
    try {
        autopsy = buildExecutionAutopsy({ signals: readSignals(username) });
    } catch {
        autopsy = null;
    }
    try {
        const impulse = (await sendChatRequest(
            provider,
            [{ role: 'user', content: buildWeeklyImpulsePrompt(stats, autopsy) }],
            { maxTokens: 400, temperature: 0.4 },
        ) || '').trim().slice(0, 600);
        if (!impulse) {
            await recordAttempt(username, { at: new Date(now).toISOString(), outcome: 'failed', reason: 'the model returned an empty review' });
            return null;
        }
        const digest: WeeklyReviewDigest = {
            generatedAt: new Date(now).toISOString(),
            stats,
            impulse,
            providerName: provider.name,
        };
        await setPreferenceObject(keyFor(username), digest);
        await recordAttempt(username, null);
        return digest;
    } catch (e) {
        console.warn('[WeeklyReview] impulse call failed:', e instanceof Error ? e.message : e);
        await recordAttempt(username, { at: new Date(now).toISOString(), outcome: 'failed', reason: sanitizeErrorText(e, 160) });
        return null;
    }
};

/** Boot hook: due-check + trade gate + provider load, fire-and-forget. */
export const runWeeklyReviewIfDue = async (
    username: string,
    trades: LoggedTrade[],
): Promise<WeeklyReviewDigest | null> => {
    try {
        if (!(await isWeeklyReviewDue(username))) return null;
        // Deterministic passes beside the weekly rollup (no LLM):
        // settled-belief challenge flags + the scheduled hygiene pass.
        try {
            // Deterministic maintenance beside the digest. Hygiene carries its
            // OWN due-check, because this block re-runs whenever the digest
            // could not be generated and maintenance must not ride along on
            // every one of those retries.
            void import('./memoryHygiene')
                .then(m => m.runMemoryHygieneIfDue(username, undefined, trades))
                .catch(() => { /* hygiene is best-effort */ });
            // Resolve recent SKIPPED trades against post-skip klines. This is
            // the journal's correct-pass / missed-opportunity metric; it no
            // longer drafts skills.
            void (async () => {
                const { runPassMiningSweep } = await import('./passMining');
                const { fetchKlines } = await import('../analysis/KlineService');
                return runPassMiningSweep(trades, username, fetchKlines);
            })()
                .then(res => {
                    if (res.resolved > 0) devLog('[PassMining] resolved', res.resolved, 'skips');
                })
                .catch(() => { /* pass mining is best-effort */ });
        } catch { /* the review must not fail on a sweep hiccup */ }
        const configs = await loadProviderConfigs();
        return await runWeeklyReview(username, trades, configs);
    } catch {
        return null;
    }
};

/** The stored digest for the Journal card (null when none). */
export const loadWeeklyReview = async (username: string): Promise<WeeklyReviewDigest | null> => {
    try {
        const d = await getPreferenceObject<WeeklyReviewDigest>(keyFor(username));
        return d && typeof d.impulse === 'string' && d.stats ? d : null;
    } catch {
        return null;
    }
};
