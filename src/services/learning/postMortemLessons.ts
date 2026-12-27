/**
 * Turns lessons from finished trades into memory, but only once the same lesson has come up often enough. One
 * bad trade is not a pattern.
 */
import { getActiveUsername } from '../../utils/activeUser';
import { appendAutonomyRecord, type AutonomyUndo } from '../trade/autonomyLedger';
import {
    checkProfileBiasPromotionEligibility,
    MIN_PROFILE_BIAS_EVIDENCE,
    MIN_PROFILE_BIAS_SESSIONS,
} from './tradeRules/promotionChecks';
import { isMemoryWriteAllowed } from './memorySwitch';

export interface PostMortemLesson {
    tradeId: string;
    lesson: string;
    when: string;
    action: string;
    source: string;
    createdAt: string;
}

/** Lessons seen so far, by pattern. Kept in memory only, so counting starts again when the app restarts. */
const lessonsByPattern = new Map<string, PostMortemLesson[]>();

const patternOf = ({ source, when }: PostMortemLesson): string =>
    `${source}:${when.slice(0, 60).toLowerCase().replace(/\s+/g, ' ').trim()}`;

const record = (summary: string, undo: AutonomyUndo = { kind: 'none' }): void => {
    appendAutonomyRecord({ subsystem: 'memory', summary, undo });
};

const saveAsMemory = async (pattern: string, latest: PostMortemLesson, trades: number, sessions: number): Promise<void> => {
    const [{ rememberWithConsolidation }, { getProfileMemory }] = await Promise.all([
        import('./facts/consolidateFacts'),
        import('./facts/readFacts'),
    ]);
    const slug = `pm-${pattern.replace(/[^a-z0-9]+/g, '-').slice(0, 48)}-${sessions}`;
    const previous = getProfileMemory(slug);
    const saved = await rememberWithConsolidation({
        slug,
        name: slug,
        title: `Lesson: ${latest.when.slice(0, 40)}`.trim(),
        description: latest.lesson.slice(0, 150),
        kind: 'feedback',
        body: `${latest.lesson}\n\nWhen: ${latest.when}\nAction: ${latest.action}\nEvidence: ${trades} settled trades across ${sessions} sessions.`,
        source: 'auto',
        tag: 'inferred',
    });
    if (!saved.ok || 'conflict' in saved.result || saved.result.persisted === false) return;
    record(
        `Promoted post-mortem pattern to memory "${slug}" (${trades} evidence, ${sessions} sessions).`,
        previous
            ? { kind: 'memory-update', slug, previous: { description: previous.description, body: previous.body, title: previous.title, version: previous.version } }
            : { kind: 'memory-forget', slug },
    );
};

const considerLesson = async (lesson: PostMortemLesson): Promise<void> => {
    if (!(await isMemoryWriteAllowed(getActiveUsername()))) return;
    const pattern = patternOf(lesson);
    const lessons = lessonsByPattern.get(pattern) ?? [];
    if (!lessons.some(l => l.tradeId === lesson.tradeId)) lessons.push(lesson);
    lessonsByPattern.set(pattern, lessons);

    const text = `${lesson.lesson}\n${lesson.when}\n${lesson.action}`;
    const sessionIds = [...new Set(lessons.map(l => l.createdAt.slice(0, 10)))];
    const promotion = checkProfileBiasPromotionEligibility({
        evidenceIds: lessons.map(l => l.tradeId),
        sessionIds,
        biasStatement: text,
        knowableAtEntry: [lesson.when].filter(Boolean),
    });
    if (!promotion.ok) {
        record(`Post-mortem lesson from ${lesson.tradeId} held as a candidate (${lessons.length}/${MIN_PROFILE_BIAS_EVIDENCE} evidence, ${sessionIds.length}/${MIN_PROFILE_BIAS_SESSIONS} sessions)${promotion.requiresTraderConfirmation ? ' — needs trader confirmation' : ''}.`);
        return;
    }
    // Risk limits are the trader's to set, so a lesson about them is only mentioned.
    if (/\b(risk|stop|size|sizing|leverage|max loss|guardrail)\b/i.test(text)) {
        record(`Post-mortem pattern on ${lesson.source} looks risk-shaped — logged as a recommendation only; the trader owns risk rules.`);
        return;
    }
    await saveAsMemory(pattern, lesson, lessons.length, sessionIds.length);
    lessonsByPattern.delete(pattern);
};

/** Counts one lesson, and saves its pattern as a memory when enough trades on enough days support it. */
export const notePostMortemLesson = (lesson: PostMortemLesson): Promise<void> =>
    considerLesson(lesson).catch(() => { /* a lesson that cannot be saved must not fail the diagnosis */ });

export const __resetPostMortemLessonsForTests = (): void => lessonsByPattern.clear();
