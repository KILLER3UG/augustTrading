/**
 * How a bot says which part of its answer is a lesson to remember: a line `LESSON: … <-- LEARN`. The bots'
 * instructions, the learner and the chat all use this one definition. Without the marks, ordinary sentences would be
 * saved as lessons.
 */

const LESSON_TOKEN_PREFIX = 'LESSON:';

/** Without this ending the line is an ordinary sentence. */
const LESSON_TOKEN_SENTINEL = '<-- LEARN';

/** Shown in the bots' instructions. */
const LESSON_TOKEN_EXAMPLE = `${LESSON_TOKEN_PREFIX} wait for the 15m reclaim before adding ${LESSON_TOKEN_SENTINEL}`;

/** Removes list marks and bold marks around the line. */
const stripLineNoise = (raw: string): string => raw
    .replace(/^\s*[-*>+\d.)\s]+/, '')
    .replace(/\*\*|__|`/g, '')
    .trim();

/** The reader and the chat use the same pattern, so a line that is hidden in the chat was also read as a lesson. */
const LESSON_TOKEN_LINE_RE = /^lesson\s*[:\-–]\s*(.+?)\s*<--\s*learn\s*$/i;

/** The lesson without its marks, or null. The caller checks the length. */
export const parseLessonToken = (reply: string): string | null => {
    if (!reply) return null;
    for (const rawLine of reply.split('\n')) {
        const line = stripLineNoise(rawLine);
        const match = line.match(LESSON_TOKEN_LINE_RE);
        if (!match) continue;
        const body = match[1].trim();
        if (body) return body;
    }
    return null;
};

/**
 * The spellings that models use for a label. The colon or dash is required, so "I learned nothing from this" doesn't
 * match.
 */
const LESSON_LABEL_RE = /(?:key\s+|what\s+(?:i|we)\s+|i\s+)?(?:lessons?\s+learned|lesson|takeaway|learning|learned|correction|next\s+time)\s*[:\-–]/i;

/** Whether the answer labels a lesson anywhere. */
export const hasLessonLabel = (reply: string): boolean =>
    Boolean(reply) && LESSON_LABEL_RE.test(reply);

/** The same labels at the start of a line, so that they can be removed. */
const LEADING_LABEL_RE = /^(?:key\s+|what\s+(?:i|we)\s+|i\s+)?(?:lessons?\s+learned|lesson|takeaway|learning|learned|correction|next\s+time)\s*[:\-–]\s*/i;

export const stripLessonLabel = (line: string): string =>
    line.trim().replace(LEADING_LABEL_RE, '').trim();

/** For the instructions of the bots, in a chat and in a room. */
export const lessonTokenInstruction =
    `To save a durable lesson into your own notes, end your reply with one line: \`${LESSON_TOKEN_EXAMPLE}\` — one line only, everything else you say is conversation.`;

/**
 * Hides the lesson line in the chat. An ordinary "Lesson:" line stays visible, because the learner may save it. An
 * answer that is nothing but the line keeps it.
 */
export const stripLessonToken = (text: string): string => {
    const kept = text.split('\n').filter(line => !LESSON_TOKEN_LINE_RE.test(stripLineNoise(line)));
    const out = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return out || text.trim();
};
