import { isMeaningfulLabel } from './meaningfulLabel';

/** A lesson from a trade: when it applies, and what to do. Older notes with IF and THEN can still be read. */
export interface LessonClause {
    when: string;
    action: string;
}

const clean = (value: string): string =>
    value.replace(/^[\s*•\-–:：]+/, '').replace(/\s+/g, ' ').trim();

/**
 * Finds lessons in a text: `When <trigger>, do <action>.`, and the older `IF … THEN …` and `When …, then …`. Each half
 * has at most 240 letters. Empty words such as "not applicable" are left out.
 */
export const parseLessonClauses = (text: string): LessonClause[] => {
    if (!text || text.length < 12) return [];
    const found: LessonClause[] = [];
    const push = (rawWhen: string, rawAction: string): void => {
        const when = clean(rawWhen).slice(0, 240);
        const action = clean(rawAction).slice(0, 240);
        if (when.length < 8 || action.length < 8) return;
        if (!isMeaningfulLabel(when) || !isMeaningfulLabel(action)) return;
        if (found.some(x => x.when.toLowerCase() === when.toLowerCase())) return;
        found.push({ when, action });
    };

    // Current: "When <trigger>, do <action>."
    const whenDo = /When\s+([^,\n]{8,160}),?\s+do\s+([^\n.]{8,200})/gi;
    let match: RegExpExecArray | null;
    while ((match = whenDo.exec(text)) !== null) push(match[1], match[2]);

    // Legacy: "IF <trigger> THEN <action>." — stored notes only.
    const ifThen = /(?:New\s+IF\/THEN\s+Rule\s*[:\-–]?\s*)?IF\s+(.+?)\s+THEN\s+(.+?)(?:[.!\n]|$)/gi;
    while ((match = ifThen.exec(text)) !== null) push(match[1], match[2]);

    // Legacy: "When <trigger>, then|should|must <action>."
    const whenThen = /When\s+([^,\n]{8,120}),?\s*(?:then|should|must)\s+([^\n.]{8,200})/gi;
    while ((match = whenThen.exec(text)) !== null) push(match[1], match[2]);

    return found.slice(0, 3);
};

export const formatSkillProcedure = (clause: LessonClause): string =>
    [
        `**When:** ${clause.when}`,
        `**What I do:** ${clause.action}`,
        '**Stands until:** the trigger no longer holds, or the regime/family is different.',
    ].join('\n');

