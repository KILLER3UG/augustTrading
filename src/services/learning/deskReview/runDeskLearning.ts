/** August's review of its own calls, run in the background by the learning heartbeat. */
import { getActiveUsername } from '../../../utils/activeUser';
import { readAllCases } from '../caseBook/gradedCases';
import type { TradeCase } from '../caseBook/tradeCase';
import { applyReview, parseReviewReply } from './applyReview';
import { advanceDeskRules, type RuleTransition } from './gradeDeskRules';
import { buildReviewPacket, REVIEW_SYSTEM, reviewDue } from './reviewPacket';
import { readDeskReview, writeDeskReview, type ReviewEntry } from './reviewRecord';

/** Wait this long after a try before the next one. */
const REVIEW_RETRY_MS = 2 * 3_600_000;

export interface DeskLearningDeps {
    /** Asks the model. Normally the model set for background work. */
    complete?: (prompt: string, system: string) => Promise<string>;
    /** For tests, in place of the stored calls. */
    cases?: TradeCase[];
}

export interface DeskLearningResult {
    transitions: RuleTransition[];
    review: ReviewEntry | null;
    skipped?: string;
}

const recordTransitions = async (transitions: readonly RuleTransition[], user: string): Promise<void> => {
    if (transitions.length === 0) return;
    try {
        const { appendAutonomyRecord } = await import('../../trade/autonomyLedger');
        for (const t of transitions) {
            appendAutonomyRecord({
                subsystem: 'learning',
                summary: t.to === 'adopted'
                    ? `Adopted desk rule: ${t.rule.action.toUpperCase()} ${t.rule.situation} — ${t.reason}.`
                    : `Retired desk rule ${t.rule.action.toUpperCase()} ${t.rule.situation} — ${t.reason}.`,
                undo: { kind: 'none' },
            }, user);
        }
    } catch { /* the rules are already saved, only the activity note is missing */ }
};

let running = false;

/** Grades the rules every time. Asks the model for a review only when one is due and the budget allows it. */
export const runDeskLearningPass = async (
    user: string = getActiveUsername(),
    now = Date.now(),
    deps: DeskLearningDeps = {},
): Promise<DeskLearningResult> => {
    if (running) return { transitions: [], review: null, skipped: 'running' };
    running = true;
    try {
        const cases = deps.cases ?? await readAllCases(user);
        const transitions = advanceDeskRules(cases, user, now);
        await recordTransitions(transitions, user);

        const env = readDeskReview(user);
        const kind = reviewDue(env, cases, now);
        if (!kind) return { transitions, review: null, skipped: 'not_due' };
        if (now - env.lastAttemptAt < REVIEW_RETRY_MS) return { transitions, review: null, skipped: 'cooldown' };

        let complete = deps.complete;
        if (!complete) {
            const { isMemoryWriteAllowed } = await import('../memorySwitch');
            if (!(await isMemoryWriteAllowed(user))) return { transitions, review: null, skipped: 'memory_off' };
            const settings = await import('../../trade/autonomySettings');
            const refusal = await settings.backgroundCallRefusal(user, now);
            if (refusal) return { transitions, review: null, skipped: refusal };
            const seat = await settings.resolveBackgroundSeat(user, 'maintenance');
            if (!seat) return { transitions, review: null, skipped: 'no_seat' };
            complete = async (prompt, system) => {
                try {
                    const out = await seat.complete(prompt, system, { maxTokens: 700, temperature: 0.2 });
                    await settings.recordCall(user, now);
                    return out;
                } catch (e) {
                    settings.noteProviderError();
                    throw e;
                }
            };
        }
        const { packet, table } = buildReviewPacket(kind, cases, env, user, now);
        writeDeskReview({ ...env, lastAttemptAt: now }, user);
        const parsed = parseReviewReply(await complete(packet, REVIEW_SYSTEM));
        if (!parsed) return { transitions, review: null, skipped: 'unparseable' };
        const review = applyReview(kind, parsed, table, user, now);
        try {
            const { appendAutonomyRecord } = await import('../../trade/autonomyLedger');
            appendAutonomyRecord({
                subsystem: 'learning',
                summary: `${kind === 'weekly' ? 'Weekly' : 'Daily'} desk review: ${review.lessons} lesson(s), ${review.rules.length} rule(s) to shadow-test${review.retired.length ? `, ${review.retired.length} retired` : ''}. ${review.note}`.slice(0, 300),
                undo: { kind: 'none' },
            }, user);
        } catch { /* the review is already saved, only the activity note is missing */ }
        return { transitions, review };
    } finally {
        running = false;
    }
};
