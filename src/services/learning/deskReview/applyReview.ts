/**
 * Reads the model's answer to a review and saves the parts that hold up.
 *
 * A lesson or rule must name a situation from the table the model was shown, or it is dropped. The counts on a lesson
 * come from that table, never from the model.
 */
import type { SituationRow } from '../caseBook/situationTable';
import { proposeDeskRule, retireDeskRule, type DeskRuleAction } from './deskRules';
import { readDeskReview, writeDeskReview, type ReviewEntry, type ReviewKind } from './reviewRecord';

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

/** At most three lessons. One new rule on a daily review, two on a weekly one. Only a weekly review retires rules. */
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
        // A weekly review also counts as the day's review.
        lastDailyAt: now,
        lastWeeklyAt: kind === 'weekly' ? now : env.lastWeeklyAt,
        reviews: [entry, ...env.reviews],
        lessons,
    }, user);
    return entry;
};
