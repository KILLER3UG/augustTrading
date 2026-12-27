/**
 * Removes internal text before a message is shown. The model gets blocks such as `[LIVE CHART CONTEXT …]` or `[PRICES
 * …]` and notes from the app; if an answer repeats them, the trader shouldn't see them. All chat views use this.
 */

/**
 * A block that starts with one of these is internal. It is removed up to its matching bracket, also with other brackets
 * inside.
 */
const INTERNAL_MARK_STARTERS: readonly string[] = [
    '[LIVE CHART CONTEXT',
    '[PRICE STAMP',
    '[LIVE CANDLE',
    '[PRICES',
    '[ON SCREEN',
    '[APPROVAL RECEIPT',
    '[HARNESS',
];

/** The mark of a note from the app (utils/harnessMarks.ts), in any case. */
const HARNESS_MARK_RE = /^harness note \(this app, not the trader\):\s*/i;

/** Remove the app's internal bracket groups from displayed text. */
export const stripInternalContextMarks = (text: string): string => {
    if (!text || text.indexOf('[') === -1) return text;
    let out = '';
    let i = 0;
    while (i < text.length) {
        if (text[i] === '[') {
            const rest = text.slice(i);
            const marker = INTERNAL_MARK_STARTERS.find(m => rest.startsWith(m));
            if (marker) {
                // Skip to THIS group's matching close bracket.
                let depth = 0;
                let j = i;
                for (; j < text.length; j += 1) {
                    if (text[j] === '[') depth += 1;
                    else if (text[j] === ']') {
                        depth -= 1;
                        if (depth === 0) break;
                    }
                }
                i = j + 1;
                if (text[i] === ' ') i += 1; // one seam space, not two
                continue;
            }
        }
        out += text[i];
        i += 1;
    }
    return out.replace(/ {2,}/g, ' ').trim();
};

/**
 * A note from the app, without its marks, as a line for the trader. A receipt for an approval becomes one short
 * sentence.
 */
export const harnessNoticeDisplay = (raw: string): string => {
    let out = (raw ?? '').trim();
    out = out.replace(HARNESS_MARK_RE, '');
    // The tag repeats the mark; the sentence after it is what counts.
    out = out.replace(/^\[[^\]]*\]\s*/, '');
    out = out.replace(/^⚡\s*/, '');
    const cleaned = stripInternalContextMarks(out);
    if (/the trader approved your plan/i.test(cleaned)) return 'Plan approved — logged & monitoring';
    if (/undid the approval|approval undone/i.test(cleaned)) return 'Plan approval undone';
    return cleaned;
};
