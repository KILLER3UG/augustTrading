/**
 * Thinking and tool lines are shown as plain text, so markdown marks are removed here. Single underscores stay, because
 * tool names have them.
 */

/** Goes first, so that `**Note:` isn't taken for a list item. */
const EMPHASIS_PAIRS: Array<[RegExp, string]> = [
    [/\*\*([^*]+)\*\*/g, '$1'],
    [/__([^_]+)__/g, '$1'],
    [/\*([^*\s][^*]*)\*/g, '$1'],
];

/** A mark without its partner is removed too. It happens when a stream is cut. */
export const stripTraceMarkers = (text: string): string => {
    let out = text
        .replace(/<\/?(?:think|thinking|thought|reasoning|REASONING_SCRATCHPAD|redacted_thinking)\b[^>]*>/gi, '')
        .replace(/<\|(?:begin_of_thought|end_of_thought|\/?think|\/?thought)\|>/gi, '')
        .replace(/◁\/?think▷/gi, '')
        .replace(/```[a-z]*/gi, '');
    for (const [re, to] of EMPHASIS_PAIRS) out = out.replace(re, to);
    return out
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(/^[ \t]*[-*•·][ \t]+/gm, '')
        .replace(/^[ \t]*\d{1,2}[.)][ \t]+/gm, '')
        .replace(/`/g, '')
        .replace(/\*\*|__/g, '')
        .replace(/^[_*~\-—]{3,}\s*$/gm, '')
        .replace(/[ \t]+$/gm, '');
};

/**
 * Some providers send the thinking encrypted, as one long run of letters and digits. This finds such a run by its
 * start, a `+` or `/`, or its length. Addresses, prices and coin names don't match.
 */
const OPAQUE_PREFIX = /^[a-z]{1,4}\d+\.\d+\.\S/;
export const isOpaqueReasoningToken = (run: string): boolean => {
    if (run.length < 16 || !/^[A-Za-z0-9+/=._-]+$/.test(run)) return false;
    if (!/[A-Z]/.test(run) || !/[a-z]/.test(run) || !/\d/.test(run)) return false;
    if (OPAQUE_PREFIX.test(run)) return true;
    if (run.length < 40) return false;
    return run.length >= 64 || /[+/]/.test(run);
};

/** The thinking without encrypted parts. Empty when nothing else was sent. */
export const readableReasoning = (text: string): string => {
    if (!text || !/\S{16,}/.test(text)) return text;
    const out = text.replace(/\S{16,}/g, run => (isOpaqueReasoningToken(run) ? '' : run));
    return out === text
        ? text
        : out.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
};

/** Splits the thinking at the `[Desk tools]` lines, so each part can be shown between the tools it belongs to. */
export const splitReasoningAroundTools = (reasoning: string): string[] =>
    reasoning.split(/\s*\[Desk tools\][^\n]*\n?/g);

/**
 * All thinking of a message as one text. Older saved messages also have it in `reasoningProcesses`, which nothing
 * writes any more.
 */
export const messageTraceText = (m: {
    thoughtProcesses?: Record<string, string>;
}): string => {
    const legacy = Object.values(
        (m as { reasoningProcesses?: Record<string, string> }).reasoningProcesses ?? {},
    );
    const live = Object.values(m.thoughtProcesses ?? {});
    return [...legacy, ...live]
        .filter(t => !!t && t.trim().length > 0)
        .join('\n\n');
};
