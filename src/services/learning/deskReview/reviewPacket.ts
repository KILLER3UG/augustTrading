/** Decides when a review is due, and writes what the model reads in it. */
import { situationTable, type SituationRow } from '../caseBook/situationTable';
import { caseSituationKey, type TradeCase } from '../caseBook/tradeCase';
import { deskRuleLine, readDeskRules } from './deskRules';
import type { ReviewEnvelope, ReviewKind } from './reviewRecord';

const DAILY_MIN_GAP_MS = 20 * 3_600_000;
const WEEKLY_MIN_GAP_MS = 6.5 * 86_400_000;
const DAILY_MIN_NEW_CASES = 3;
const WEEKLY_MIN_CASES = 8;
const TABLE_ROWS = 12;
const NEW_CASE_LINES = 12;

const graded = (cases: readonly TradeCase[]) => cases.filter(c => c.worked !== null);

/** When both are due, the weekly one wins. */
export const reviewDue = (env: ReviewEnvelope, cases: readonly TradeCase[], now: number): ReviewKind | null => {
    const g = graded(cases);
    if (now - env.lastWeeklyAt >= WEEKLY_MIN_GAP_MS
        && g.filter(c => c.at > now - 7 * 86_400_000).length >= WEEKLY_MIN_CASES) return 'weekly';
    if (now - env.lastDailyAt >= DAILY_MIN_GAP_MS
        && g.filter(c => c.at > Math.max(env.lastDailyAt, env.lastWeeklyAt)).length >= DAILY_MIN_NEW_CASES) return 'daily';
    return null;
};

export const fmtR = (x: number | null) => (x === null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}R`);
const fmtPct = (x: number | null) => (x === null ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`);

const caseLine = (c: TradeCase): string => {
    const res = typeof c.r === 'number' ? fmtR(c.r) : typeof c.movePct === 'number' ? fmtPct(c.movePct) : 'ungraded';
    const verdict = c.kind === 'decline'
        ? (c.worked ? 'SKIPPED A WINNER' : 'skip was right')
        : (c.worked ? 'worked' : 'failed');
    return `- ${new Date(c.at).toISOString().slice(0, 16).replace('T', ' ')} ${c.kind} ${c.coin} [${caseSituationKey(c)}] ${res} ${verdict} — ${c.note}`;
};

/** Everything the model needs, because it can't look anything up during a review. */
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

/** `npm run bench:learning` runs this same prompt on past data. */
export const REVIEW_SYSTEM = [
    'You are the trading desk reviewing your OWN graded record, the way a disciplined trader does an end-of-day or end-of-week review.',
    'Learn from what the tape graded, not from hope. A pattern needs a table row; 2-3 cases are an anecdote — say "watching", do not conclude.',
    'Name what to keep doing, what to stop, and what you will test. Skipped winners count as mistakes as much as failed calls.',
    'Return ONLY one JSON object:',
    '{"note":"<=3 sentences for the trader, plain words","lessons":[{"situation":"<exact table key>","lesson":"<one sentence, a procedure not a feeling>"}],"rules":[{"situation":"<exact table key>","action":"skip"|"take","why":"<one sentence>"}],"retire":[{"id":"<rule id>","why":"..."}]}',
    'situation MUST be copied exactly from the SITUATION TABLE. Empty arrays are a fine answer.',
].join('\n');
