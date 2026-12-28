/** Finds the review in what a model wrote. Some models think first, and their thinking must never be saved as memory. */

const FIRST_HEADING = 'Executive Summary';
const LAST_HEADING = 'Conclusion';

export const REVIEW_HEADINGS: readonly string[] = [
    FIRST_HEADING,
    'Missed Win Analysis',
    'Extended SL Zone Breach Analysis',
    'Pattern Family Performance',
    'Confidence Calibration',
    'Winning Patterns',
    'Failure Patterns',
    'Behavioral Biases',
    'Statistical Tendencies',
    'Actionable Rules',
    LAST_HEADING,
];

/** Besides the first one. Thinking only mentions the headings inside a sentence. */
const MIN_OTHER_HEADINGS = 3;

/** Without markdown marks and numbers. */
const plainLine = (line: string): string =>
    line
        .replace(/^[\s#>*_\-~`"'«»]+/, '')
        .replace(/^\d+[.)]?\s*/, '')
        .replace(/[\s#>*_\-~`"'«»]+$/, '')
        .trim()
        .toLowerCase();

/** Alone on its line, or followed by a colon. */
const isHeading = (plain: string, heading: string): boolean =>
    plain === heading.toLowerCase() || plain.startsWith(`${heading.toLowerCase()}:`);

/** The part from the last line with the first heading, when it is a whole review. Null without one. */
export const extractReview = (answer: string): string | null => {
    const lines = answer.split('\n');
    const plain = lines.map(plainLine);
    // From the end, because the review comes after the thinking.
    for (let start = lines.length - 1; start >= 0; start--) {
        if (!isHeading(plain[start], FIRST_HEADING)) continue;
        const part = plain.slice(start);
        const found = REVIEW_HEADINGS.slice(1).filter(heading => part.some(line => isHeading(line, heading)));
        if (found.length < MIN_OTHER_HEADINGS) continue;
        // Without text in the last section it is only a list of the headings.
        const last = part.map(line => isHeading(line, LAST_HEADING)).lastIndexOf(true);
        const hasLastSection = last >= 0 && lines.slice(start + last + 1).some(line => line.trim());
        if (hasLastSection) return lines.slice(start).join('\n').trim();
    }
    return null;
};
