import type { SkillWriteReview } from '../../../learning/skills/writeSkill';

/**
 * Which skills the model has read so far, from the text of the conversation. Works for models that call tools in plain text
 * too, since it reads the replies of `skill_index` and `skill_view`, whose shape it depends on.
 */
export const skillReviewFromTranscript = (
    messages: Array<{ content?: unknown }>,
): SkillWriteReview => {
    let indexVersion: string | undefined;
    const opened = new Map<string, string>();
    for (const m of messages) {
        const text = typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
                ? m.content
                    .map(part => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string')
                        ? (part as { text: string }).text
                        : '')
                    .join('\n')
                : '';
        if (!text) continue;
        const index = /"skills":\[[\s\S]*?"version":"([0-9a-f]{8})"/.exec(text);
        if (index) indexVersion = index[1];
        for (const read of text.matchAll(/^# (\S+)\nName: [^\n]*\nDescription: [^\n]*\nVersion: ([0-9a-f]{8})\b/gm)) {
            opened.set(read[1], read[2]);
        }
    }
    return { indexVersion, opened };
};
