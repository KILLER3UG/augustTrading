/**
 * The weekly review: the week's numbers, and one thing to improve next week, written by the model.
 *
 * It runs when the app starts, if the last one is a week old and enough trades have closed since.
 */
import type { ProviderConfig } from '../../../types/provider';
import type { LoggedTrade } from '../../../types/trade';
import { devLog } from '../../../utils/devLog';
import { getFirstReadyProvider } from '../../../utils/providerUtils';
import { sanitizeErrorText } from '../../../utils/runStatus';
import { fetchKlines } from '../../analysis/KlineService';
import { pickActiveModelConfig } from '../../infrastructure/ActiveModelConfig';
import { getPreferenceObject, setPreferenceObject } from '../../infrastructure/PreferencesService';
import { loadProviderConfigs } from '../../infrastructure/ProviderConfigService';
import { sendChatRequest } from '../../providers/GenericProviderService';
import { readSignals } from '../../signals/signalLedger';
import { formatAutopsyForPrompt } from '../executionAutopsy/autopsyFindings';
import type { ExecutionAutopsyReport } from '../executionAutopsy/autopsyReport';
import { buildExecutionAutopsy } from '../executionAutopsy/buildAutopsy';
import {
    buildWeekStats, MIN_CLOSED_TRADES_FOR_REVIEW, WEEK_MS, weekPnlText, type WeeklyReviewProgress, type WeekStats,
} from './weekStats';

export interface WeeklyReviewDigest {
    generatedAt: string;
    stats: WeekStats;
    /** The one thing to improve, in the model's words. */
    impulse: string;
    providerName: string;
}

/** The last try that gave no review, and why. Without it, a failed review looks like one that never ran. */
export interface WeeklyReviewAttempt {
    at: string;
    outcome: 'no_model' | 'failed';
    reason?: string;
}

const keyFor = (username: string): string => `weekly_review_v1_${(username || 'default').trim() || 'default'}`;

const attemptKeyFor = (username: string): string => `weekly_review_attempt_v1_${username || 'default'}`;

const recordAttempt = async (username: string, attempt: WeeklyReviewAttempt | null): Promise<void> => {
    try { await setPreferenceObject(attemptKeyFor(username), attempt); } catch { /* only the reason on the card is missing */ }
};

export const loadWeeklyReviewAttempt = async (username: string): Promise<WeeklyReviewAttempt | null> => {
    try {
        const a = await getPreferenceObject<WeeklyReviewAttempt>(attemptKeyFor(username));
        return a && typeof a.at === 'string' && (a.outcome === 'no_model' || a.outcome === 'failed') ? a : null;
    } catch {
        return null;
    }
};

export const loadWeeklyReview = async (username: string): Promise<WeeklyReviewDigest | null> => {
    try {
        const d = await getPreferenceObject<WeeklyReviewDigest>(keyFor(username));
        return d && typeof d.impulse === 'string' && d.stats ? d : null;
    } catch {
        return null;
    }
};

/** What the card on the Journal page shows. */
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

const statsLines = (s: WeekStats): string =>
    `Closed trades (7d): ${s.closed} (${s.wins}W/${s.losses}L)\n` +
    `Net P&L: ${weekPnlText(s)}${s.avgR !== null ? ` · avg R: ${s.avgR.toFixed(2)}` : ''}\n` +
    `Plan adherence: ${s.adherenceFollowedPct !== null ? `${s.adherenceFollowedPct}% followed` : 'not tagged'}\n` +
    (s.topMistake ? `Most expensive mistake: ${s.topMistake}\n` : '') +
    (s.givebackDays > 0 ? `Giveback days (green turned red): ${s.givebackDays}\n` : '');

export const buildWeeklyImpulsePrompt = (
    s: WeekStats,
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

const isWeeklyReviewDue = async (username: string, now = Date.now()): Promise<boolean> => {
    try {
        const prev = await getPreferenceObject<{ generatedAt?: string }>(keyFor(username));
        const ts = prev?.generatedAt ? Date.parse(prev.generatedAt) : NaN;
        if (!Number.isFinite(ts)) return true;
        return now - ts >= WEEK_MS;
    } catch {
        return true;
    }
};

/** Null when there are too few trades, no model is set up, or the model failed. */
const runWeeklyReview = async (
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

/** Two background jobs that go with the weekly review. Neither may hold it up. */
const runWeeklyUpkeep = (username: string, trades: LoggedTrade[]): void => {
    // It checks for itself whether it is due, because this runs again each time a review fails.
    void import('../memoryHygiene')
        .then(m => m.runMemoryHygieneIfDue(username))
        .catch(() => { /* tried again next time */ });
    // Looks up what price did after recent skipped trades.
    void import('../passMining')
        .then(m => m.runPassMiningSweep(trades, username, fetchKlines))
        .then(res => {
            if (res.resolved > 0) devLog('[PassMining] resolved', res.resolved, 'skips');
        })
        .catch(() => { /* tried again next time */ });
};

export const runWeeklyReviewIfDue = async (
    username: string,
    trades: LoggedTrade[],
): Promise<WeeklyReviewDigest | null> => {
    try {
        if (!(await isWeeklyReviewDue(username))) return null;
        runWeeklyUpkeep(username, trades);
        const configs = await loadProviderConfigs();
        return await runWeeklyReview(username, trades, configs);
    } catch {
        return null;
    }
};
