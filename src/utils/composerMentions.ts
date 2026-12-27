/** Reads `/slug` in a message, which names a skill for the model to use. */
interface ComposerIntent {
    skills: string[];
    rest: string;
}

export const parseComposerIntent = (raw: string): ComposerIntent => {
    const skills: string[] = [];
    // `@name` stays in the text as the trader wrote it.
    const rest = raw.replace(/(^|\s)\/([A-Za-z0-9_-]+)/g, (_, sp, slug: string) => {
        if (!skills.includes(slug)) skills.push(slug);
        return sp;
    });
    return { skills, rest: rest.replace(/\s+/g, ' ').trim() };
};

export const formatComposerSteer = (intent: ComposerIntent): string => {
    const bits: string[] = [];
    if (intent.skills.length) bits.push(`Apply notebook skill(s): ${intent.skills.join(', ')}.`);
    if (intent.rest) bits.push(intent.rest);
    return bits.join(' ');
};
