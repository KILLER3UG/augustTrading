/** Finds the lesson of a trade review in one sentence, for the diary. */

const MAX_CHARS = 200;
const LESSON = /(?:key\s+)?(?:lesson|lesson\s+learned|takeaway|actionable\s+takeaway|key\s+insight|what\s+(?:should|to)\s+(?:i\s+)?do\s+(?:differently\s+)?(?:next|next\s+time)?)\s*[:\-–]\s*([^\n]{10,})/i;
const LESSON_LABEL = /^(?:key\s+)?(?:lesson(?:\s+learned)?|takeaway|actionable\s+takeaway|key\s+insight)\s*[:\-–]/i;
const TITLE_START = /^(loss forensic|forensic analysis|key takeaway|post[- ]?mortem)/i;

/** Whether a text is a title, such as "LOSS FORENSIC ANALYSIS", and not a sentence. */
const isTitle = (text: string): boolean => {
    const words = text.match(/[A-Za-z]{2,}/g) ?? [];
    return TITLE_START.test(text) || (words.length >= 2 && words.every(w => w === w.toUpperCase()));
};

/** The text after "Lesson:" or a similar label. A heading or a line in bold is a title, so the lesson itself is further down. */
const labelledLesson = (line: string): string | null => {
    const isHeading = /^#{1,6}\s/.test(line) || (line.startsWith('**') && line.endsWith('**'));
    const found = isHeading ? null : line.match(LESSON);
    if (!found) return null;
    const lesson = found[1].replace(/^[\s*_\-–:：]+/, '').replace(/[*_]+/g, '').replace(/\s+/g, ' ').trim();
    return lesson.length < 10 || isTitle(lesson) ? null : lesson;
};

const isSentence = (line: string): boolean => line.length > 20 && !/^(#|-|\*|>)/.test(line) && !LESSON_LABEL.test(line);

/** The labelled lesson, or else the first full sentence. Empty when there is neither. */
export const extractLessonFromPostMortem = (postMortem: string): string => {
    const lines = (postMortem || '').split('\n').map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
        const lesson = labelledLesson(line);
        if (lesson) return lesson.slice(0, MAX_CHARS);
    }
    return (lines.find(isSentence) ?? '').replace(/\s+/g, ' ').slice(0, MAX_CHARS);
};
