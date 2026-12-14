/**
 * Trace-text presentation helpers. Thinking rows and tool-activity rows
 * render model chain-of-thought and harness event lines as PLAIN
 * transcript chrome (no markdown pass), so the emphasis markers models
 * lean on in their scratchpads must be peeled, not escaped. The strip is
 * deliberately conservative: paired ** / __ / * emphasis, headers,
 * leading list bullets/numbers, code fences and backticks. Single
 * underscores survive — they light up tool names like `scan_setups`.
 */

/** Paired emphasis first, so a leading `**Note:` stops looking like a
 *  bullet before the list-marker strip runs. */
const EMPHASIS_PAIRS: Array<[RegExp, string]> = [
    [/\*\*([^*]+)\*\*/g, '$1'],
    [/__([^_]+)__/g, '$1'],
    [/\*([^*\s][^*]*)\*/g, '$1'],
];

/** Peel markdown markers from trace text (multiline-safe). Unpaired
 *  orphan `**`/`__` runs — common when a stream is cut mid-emphasis —
 *  are dropped after the paired pass. */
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
 * Is this whitespace-free run an OPAQUE reasoning token rather than words?
 *
 * Some gateways return the model's reasoning ENCRYPTED (a signed blob such as
 * `rt1.0.r4+oFSKFd0ioDq…`) in the same field other providers fill with prose.
 * Shown as thinking it is a line of noise with a scrollbar under it. A token
 * is opaque when it is long, uses only the base64/url-safe alphabet, mixes
 * upper case, lower case and digits, and either carries a versioned prefix
 * (`rt1.0.`), a `+` or `/`, or runs past 64 characters. URLs (`:`), paths
 * with spaces, tickers, prices and lower-case hex ids are none of those.
 */
const OPAQUE_PREFIX = /^[a-z]{1,4}\d+\.\d+\.\S/;
export const isOpaqueReasoningToken = (run: string): boolean => {
    if (run.length < 16 || !/^[A-Za-z0-9+/=._-]+$/.test(run)) return false;
    if (!/[A-Z]/.test(run) || !/[a-z]/.test(run) || !/\d/.test(run)) return false;
    if (OPAQUE_PREFIX.test(run)) return true;
    if (run.length < 40) return false;
    return run.length >= 64 || /[+/]/.test(run);
};

/** The readable part of a reasoning trace: opaque encrypted runs removed, the
 *  blank lines they leave collapsed. Tool mirrors (`[Desk tools] …`) and every
 *  word of real prose pass through unchanged. Empty when the provider sent
 *  nothing but ciphertext — the row then says so instead of printing it. */
export const readableReasoning = (text: string): string => {
    if (!text || !/\S{16,}/.test(text)) return text;
    const out = text.replace(/\S{16,}/g, run => (isOpaqueReasoningToken(run) ? '' : run));
    return out === text
        ? text
        : out.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
};

/** Non-empty, marker-stripped lines of a trace — one bullet each. */
export const traceLines = (text: string): string[] =>
    text.split('\n')
        .map(line => stripTraceMarkers(line).trim())
        .filter(Boolean);

/**
 * The desk-tool loop mirrors every tool event into the reasoning stream as
 * a `[Desk tools] …` line — those mirrors are the CUT POINTS of the
 * ZCode-style work timeline: thinking segments interleave with the tool
 * events that interrupted them. Returns the reasoning split into segments
 * where segment i is separated from segment i+1 by tool event i (so
 * segments.length - 1 === number of interleaved tool events, in order).
 */
export const splitReasoningAroundTools = (reasoning: string): string[] =>
    reasoning.split(/\s*\[Desk tools\][^\n]*\n?/g);

/**
 * Every trace a message carries, as one string — the Thinking row's text.
 *
 * `thoughtProcesses` is the LIVE map. `reasoningProcesses` was the DELETED
 * debate engine's own lane, and the two used to be joined at every read
 * site, which is how a dead field stayed alive for years: three readers, no
 * writer. The key is off the `Message` type now, so nothing may write it —
 * but rows persisted before the engine was deleted still carry the
 * moderator's trace in it, and dropping it unread would blank the Thinking
 * row on those old transcripts. So it is read HERE, once, and folded in.
 *
 * The legacy lane is read through a cast, deliberately: a field nobody may
 * write is a field nobody may depend on, and the cast keeps that promise
 * local to this function instead of spreading a second vocabulary.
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
