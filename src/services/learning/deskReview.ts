/**
 * deskReview — the desk reviews its own graded record, the way a trader does
 * an end-of-day and an end-of-week review.
 *
 * Every case the desk sees is graded in code (learning/caseBook: signals the
 * resolver settled, skips declineGrading scored, scanner picks candidateLog
 * marked). This pass hands the MODEL that record — a situation table and the
 * newest cases — and asks it what it learned:
 *
 *   - a NOTE for the trader (what worked, what did not, what changes);
 *   - up to 3 LESSONS, each pinned to a situation row that exists in the table
 *     (market knowledge: "short · up · NewYork — fading the open trend fails");
 *   - up to 1 (daily) / 2 (weekly) RULES to shadow-test (learning/deskRules);
 *   - weekly only: rules to RETIRE, with a reason.
 *
 * The model reasons; code checks. A lesson or rule whose situation is not a
 * row of the table is dropped (no situation the record cannot grade), the
 * counts on a lesson come from the table and never from the reply, and a rule
 * goes live only when its shadow test passes. Nothing here can size, place or
 * veto a trade.
 *
 * Delivery: the knowledge block (latest note, lessons, adopted rules) rides
 * every desk turn's context next to the trader-confirmed rules, so the seat
 * opens the next conversation already knowing what the review found — the
 * trader never has to ask for it.
 *
 * Clock: the learning heartbeat calls `runDeskLearningPass` on every sweep.
 * Rule grading is deterministic and runs every time; the model review runs
 * only when due (daily ≥ 20h and ≥ 3 new graded cases; weekly ≥ 6.5 days and
 * ≥ 8 cases in the week) and the autonomy budget allows a background call.
 *
 * STORAGE. `desk_review_v1:<user>` in localStorage.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { readAllCases } from './caseBook/gradedCases';
import { situationTable, type SituationRow } from './caseBook/situationTable';
import { caseSituationKey, type TradeCase } from './caseBook/tradeCase';
import {
    advanceDeskRules, proposeDeskRule, readDeskRules, retireDeskRule, deskRuleLine,
    type DeskRuleAction, type RuleTransition,
} from './deskRules';

export type ReviewKind = 'daily' | 'weekly';

export interface MarketLesson {
    situation: string;
    lesson: string;
    n: number;
    worked: number;
    avgR: number | null;
    at: number;
    kind: ReviewKind;
}

export interface ReviewEntry {
    at: number;
    kind: ReviewKind;
    note: string;
    lessons: number;
    rules: string[];
    retired: string[];
    dropped: string[];
}

interface ReviewEnvelope {
    v: 1;
    lastDailyAt: number;
    lastWeeklyAt: number;
    /** When a model review was last ATTEMPTED — a failed or unparseable
     *  reply backs off instead of retrying on every 15-minute sweep. */
    lastAttemptAt: number;
    reviews: ReviewEntry[];
    lessons: MarketLesson[];
}

export const DAILY_MIN_GAP_MS = 20 * 3_600_000;
export const WEEKLY_MIN_GAP_MS = 6.5 * 86_400_000;
export const DAILY_MIN_NEW_CASES = 3;
export const WEEKLY_MIN_CASES = 8;
export const REVIEW_NOTE_FRESH_MS = 36 * 3_600_000;
export const REVIEW_RETRY_MS = 2 * 3_600_000;
const REVIEWS_CAP = 30;
const LESSONS_CAP = 40;
const TABLE_ROWS = 12;
const NEW_CASE_LINES = 12;

export const deskReviewKey = (user: string): string => `desk_review_v1:${(user || 'default').trim() || 'default'}`;

const emptyEnvelope = (): ReviewEnvelope => ({ v: 1, lastDailyAt: 0, lastWeeklyAt: 0, lastAttemptAt: 0, reviews: [], lessons: [] });

export const readDeskReview = (user: string = getActiveUsername()): ReviewEnvelope => {
    try {
        const raw = globalThis.localStorage?.getItem(deskReviewKey(user));
        if (!raw) return emptyEnvelope();
        const p = JSON.parse(raw) as Partial<ReviewEnvelope>;
        return {
            v: 1,
            lastDailyAt: typeof p.lastDailyAt === 'number' ? p.lastDailyAt : 0,
            lastWeeklyAt: typeof p.lastWeeklyAt === 'number' ? p.lastWeeklyAt : 0,
            lastAttemptAt: typeof p.lastAttemptAt === 'number' ? p.lastAttemptAt : 0,
            reviews: Array.isArray(p.reviews) ? p.reviews : [],
            lessons: Array.isArray(p.lessons) ? p.lessons : [],
        };
    } catch {
        return emptyEnvelope();
    }
};

const writeDeskReview = (env: ReviewEnvelope, user: string): boolean => {
    try {
        globalThis.localStorage?.setItem(deskReviewKey(user), JSON.stringify({
            ...env,
            reviews: env.reviews.slice(0, REVIEWS_CAP),
            lessons: env.lessons.slice(0, LESSONS_CAP),
        }));
        return true;
    } catch {
        return false;
    }
};

const graded = (cases: readonly TradeCase[]) => cases.filter(c => c.worked !== null);

/** Which review (if any) is due. Weekly wins when both are. */
export const reviewDue = (env: ReviewEnvelope, cases: readonly TradeCase[], now: number): ReviewKind | null => {
    const g = graded(cases);
    if (now - env.lastWeeklyAt >= WEEKLY_MIN_GAP_MS
        && g.filter(c => c.at > now - 7 * 86_400_000).length >= WEEKLY_MIN_CASES) return 'weekly';
    if (now - env.lastDailyAt >= DAILY_MIN_GAP_MS
        && g.filter(c => c.at > Math.max(env.lastDailyAt, env.lastWeeklyAt)).length >= DAILY_MIN_NEW_CASES) return 'daily';
    return null;
};

const fmtR = (x: number | null) => (x === null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}R`);
const fmtPct = (x: number | null) => (x === null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`);

const caseLine = (c: TradeCase): string => {
    const res = typeof c.r === 'number' ? fmtR(c.r) : typeof c.movePct === 'number' ? fmtPct(c.movePct) : 'ungraded';
    const verdict = c.kind === 'decline'
        ? (c.worked ? 'SKIPPED A WINNER' : 'skip was right')
        : (c.worked ? 'worked' : 'failed');
    return `- ${new Date(c.at).toISOString().slice(0, 16).replace('T', ' ')} ${c.kind} ${c.coin} [${caseSituationKey(c)}] ${res} ${verdict} — ${c.note}`;
};

/** The review packet: everything the model reads, nothing it has to fetch. */
export const buildReviewPacket = (
    kind: ReviewKind,
    cases: readonly TradeCase[],
    env: ReviewEnvelope,
    user: string,
    now: number,
): { packet: string; table: SituationRow[] } => {
    const windowMs = (kind === 'weekly' ? 90 : 30) * 86_400_000;
    const inWindow = graded(cases).filter(c => c.at > now - windowMs);
    const table = situationTable(inWindow).slice(0, TABLE_ROWS);
    const since = kind === 'weekly' ? now - 7 * 86_400_000 : Math.max(env.lastDailyAt, env.lastWeeklyAt);
    const fresh = graded(cases).filter(c => c.at > since).slice(0, NEW_CASE_LINES);
    const rows = table.length === 0
        ? '(no situation has 4+ graded cases yet — lessons need a row; say what you are watching instead)'
        : table.map(r => `- "${r.key}": n=${r.n}, worked ${r.worked}/${r.n}, avg ${fmtR(r.avgR)}, avg move ${fmtPct(r.avgMovePct)}`).join('\n');
    const lessons = env.lessons.slice(0, 10).map(l => `- "${l.situation}": ${l.lesson}`).join('\n') || '(none yet)';
    const rules = readDeskRules(user).filter(r => r.status !== 'retired').map(r => `- ${deskRuleLine(r)}`).join('\n') || '(none)';
    const packet = [
        `${kind.toUpperCase()} REVIEW — ${new Date(now).toISOString().slice(0, 10)}. Window: last ${kind === 'weekly' ? 90 : 30} days, ${inWindow.length} graded case(s).`,
        'A case is a signal you emitted, a setup you skipped, or a scanner pick — each graded on the tape in code. For a skip, "worked" means the skipped setup would have worked: the skip cost you.',
        '',
        `SITUATION TABLE (direction · regime · session[ · playbook]):\n${rows}`,
        '',
        `NEW SINCE THE LAST REVIEW:\n${fresh.map(caseLine).join('\n') || '(none)'}`,
        '',
        `YOUR CURRENT LESSONS:\n${lessons}`,
        '',
        `YOUR RULES (shadow = being tested, adopted = in force):\n${rules}`,
    ].join('\n');
    return { packet, table };
};

/** Exported for `npm run bench:learning`, which runs the same review on past data. */
export const REVIEW_SYSTEM = [
    'You are the trading desk reviewing your OWN graded record, the way a disciplined trader does an end-of-day or end-of-week review.',
    'Learn from what the tape graded, not from hope. A pattern needs a table row; 2-3 cases are an anecdote — say "watching", do not conclude.',
    'Name what to keep doing, what to stop, and what you will test. Skipped winners count as mistakes as much as failed calls.',
    'Return ONLY one JSON object:',
    '{"note":"<=3 sentences for the trader, plain words","lessons":[{"situation":"<exact table key>","lesson":"<one sentence, a procedure not a feeling>"}],"rules":[{"situation":"<exact table key>","action":"skip"|"take","why":"<one sentence>"}],"retire":[{"id":"<rule id>","why":"..."}]}',
    'situation MUST be copied exactly from the SITUATION TABLE. Empty arrays are a fine answer.',
].join('\n');

interface ParsedReview {
    note: string;
    lessons: { situation: string; lesson: string }[];
    rules: { situation: string; action: DeskRuleAction; why: string }[];
    retire: { id: string; why: string }[];
}

export const parseReviewReply = (raw: string): ParsedReview | null => {
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try {
        const o = JSON.parse(m[0]) as Record<string, unknown>;
        const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : []);
        const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
        return {
            note: str(o.note).slice(0, 600),
            lessons: arr(o.lessons).map(l => ({ situation: str(l.situation), lesson: str(l.lesson).slice(0, 240) })),
            rules: arr(o.rules).map(r => ({ situation: str(r.situation), action: str(r.action).toLowerCase() as DeskRuleAction, why: str(r.why) })),
            retire: arr(o.retire).map(r => ({ id: str(r.id), why: str(r.why) })),
        };
    } catch {
        return null;
    }
};

/** Apply a parsed review: validate against the table, write lessons, stage
 *  rules, retire (weekly). Pure over storage; returns the stored entry. */
export const applyReview = (
    kind: ReviewKind,
    parsed: ParsedReview,
    table: readonly SituationRow[],
    user: string,
    now: number,
): ReviewEntry => {
    const env = readDeskReview(user);
    const rowOf = new Map(table.map(r => [r.key, r]));
    const dropped: string[] = [];
    let lessons = env.lessons;
    let lessonCount = 0;
    for (const l of parsed.lessons.slice(0, 3)) {
        const row = rowOf.get(l.situation);
        if (!row || l.lesson.length < 10) { dropped.push(`lesson "${l.situation}": not a table row`); continue; }
        lessons = [
            { situation: row.key, lesson: l.lesson, n: row.n, worked: row.worked, avgR: row.avgR, at: now, kind },
            ...lessons.filter(x => x.situation !== row.key),
        ];
        lessonCount += 1;
    }
    const ruleIds: string[] = [];
    for (const r of parsed.rules.slice(0, kind === 'weekly' ? 2 : 1)) {
        if (!rowOf.has(r.situation)) { dropped.push(`rule "${r.situation}": not a table row`); continue; }
        const res = proposeDeskRule({ situation: r.situation, action: r.action, why: r.why || 'from review' }, user, now);
        if (res.ok) ruleIds.push(res.rule.id);
        else dropped.push(`rule "${r.situation}": ${res.reason}`);
    }
    const retired: string[] = [];
    if (kind === 'weekly') {
        for (const r of parsed.retire.slice(0, 3)) {
            if (!r.id) continue;
            const out = retireDeskRule(r.id, `weekly review: ${r.why || 'no longer fits'}`, user, now);
            if (out) retired.push(out.id);
        }
    }
    const entry: ReviewEntry = { at: now, kind, note: parsed.note, lessons: lessonCount, rules: ruleIds, retired, dropped };
    writeDeskReview({
        ...env,
        lastDailyAt: now, // a weekly review is also the day's review
        lastWeeklyAt: kind === 'weekly' ? now : env.lastWeeklyAt,
        reviews: [entry, ...env.reviews],
        lessons,
    }, user);
    return entry;
};

export interface DeskLearningDeps {
    /** The model call. Default: the autonomy engine's background seat. */
    complete?: (prompt: string, system: string) => Promise<string>;
    /** Test hook: cases instead of the stores. */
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
        const { appendAutonomyRecord } = await import('../trade/autonomyLedger');
        for (const t of transitions) {
            appendAutonomyRecord({
                subsystem: 'learning',
                summary: t.to === 'adopted'
                    ? `Adopted desk rule: ${t.rule.action.toUpperCase()} ${t.rule.situation} — ${t.reason}.`
                    : `Retired desk rule ${t.rule.action.toUpperCase()} ${t.rule.situation} — ${t.reason}.`,
                undo: { kind: 'none' },
            }, user);
        }
    } catch { /* the ledger never blocks the grading it records */ }
};

let running = false;

/** One learning pass: grade the rules (always), review when due. */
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
            const { isMemoryWriteAllowed } = await import('./memorySwitch');
            if (!(await isMemoryWriteAllowed(user))) return { transitions, review: null, skipped: 'memory_off' };
            const settings = await import('../trade/autonomySettings');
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
            const { appendAutonomyRecord } = await import('../trade/autonomyLedger');
            appendAutonomyRecord({
                subsystem: 'learning',
                summary: `${kind === 'weekly' ? 'Weekly' : 'Daily'} desk review: ${review.lessons} lesson(s), ${review.rules.length} rule(s) to shadow-test${review.retired.length ? `, ${review.retired.length} retired` : ''}. ${review.note}`.slice(0, 300),
                undo: { kind: 'none' },
            }, user);
        } catch { /* ledger is best-effort */ }
        return { transitions, review };
    } finally {
        running = false;
    }
};

/** What the review taught the desk, for every desk turn's context. '' when
 *  there is nothing yet, so a new trader's context stays quiet. */
export const deskKnowledgeBlock = (user: string = getActiveUsername(), now = Date.now()): string => {
    const env = readDeskReview(user);
    const rules = readDeskRules(user);
    const adopted = rules.filter(r => r.status === 'adopted');
    const shadow = rules.filter(r => r.status === 'shadow');
    const latest = env.reviews[0];
    const parts: string[] = [];
    if (latest && latest.note && now - latest.at < REVIEW_NOTE_FRESH_MS) {
        parts.push(`Latest ${latest.kind} review (${new Date(latest.at).toISOString().slice(0, 10)}): ${latest.note}`);
    }
    if (env.lessons.length > 0) {
        parts.push(`Lessons from your graded record:\n${env.lessons.slice(0, 6)
            .map(l => `- ${l.situation}: ${l.lesson} (${l.worked}/${l.n} worked${l.avgR !== null ? `, avg ${fmtR(l.avgR)}` : ''})`).join('\n')}`);
    }
    if (adopted.length > 0) {
        parts.push(`Desk rules in force (adopted after a shadow test; context, not a veto):\n${adopted.slice(0, 6).map(r => `- ${deskRuleLine(r)}`).join('\n')}`);
    }
    if (shadow.length > 0) parts.push(`${shadow.length} rule(s) in shadow test — not in force yet.`);
    if (parts.length === 0) return '';
    return `WHAT YOUR RECORD TAUGHT YOU (desk review; mention a lesson or rule when it bears on the setup):\n${parts.join('\n')}`;
};
