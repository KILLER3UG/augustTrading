import { clipNote, findArtifactIdIn } from '../../../utils/harnessMarks';

/** The start of a text. It ends at a line break when one is near, because half a row of a table reads like data. */
export const headOf = (text: string, maxChars: number): string => {
    if (text.length <= maxChars) return text;
    const head = text.slice(0, maxChars);
    const lineBreak = head.lastIndexOf('\n');
    return lineBreak > maxChars * 0.5 ? head.slice(0, lineBreak) : head;
};

/** The start of a text, and a note for the model on how to read the rest. */
export const shortenedText = (label: string, text: string, maxChars: number): string => {
    const head = headOf(text, maxChars);
    const artifactId = findArtifactIdIn(text);
    return `${head}\n${clipNote({
        source: label,
        kept: head.length,
        total: text.length,
        guidance: artifactId
            ? `this result was compacted to save context, but the full copy is still paged — call read_tool_output with id "${artifactId}"`
            : 'it was compacted to save context, not because it was empty — call the tool again if you need it',
    })}`;
};
