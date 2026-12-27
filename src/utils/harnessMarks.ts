/**
 * The notes August adds when it withholds text from a model. Without one, the first four levels of an order book look
 * like a thin book. Each note says how much is missing and what to do about it. The app reads the notes back, so the
 * wording lives only here.
 * Whether the provider cut an answer short is in `finishReason.ts`.
 */

/**
 * Starts every "the source failed" line. `isDataUnavailable` looks for it, so that a failure is never cached or taken
 * for "nothing found".
 */
export const DATA_UNAVAILABLE_PREFIX = 'DATA_UNAVAILABLE:';

/** Says that a lookup failed, so that the model doesn't read it as "there is nothing". `guidance` says what to conclude. */
export const dataUnavailable = (
    tool: string,
    reason: string,
    guidance = 'The source FAILED; treat this as UNKNOWN, not as absence of evidence',
): string => `${DATA_UNAVAILABLE_PREFIX} ${tool} — ${reason}. ${guidance}.`;

export const isDataUnavailable = (content: string): boolean => content.startsWith(DATA_UNAVAILABLE_PREFIX);

export type ClipUnit = 'chars' | 'items' | 'rounds' | 'messages';

export interface ClipFacts {
    /** The name the model knows it by. */
    source: string;
    kept: number;
    total: number;
    unit?: ClipUnit;
    /** What to conclude from the gap. An order book passes "unknown, not zero". */
    guidance?: string;
}

/**
 * Such as `…[truncated order_book: first 4 of 118 chars. …]`. It has no line break in front, so it also fits inside
 * JSON.
 */
export const clipNote = ({
    source, kept, total, unit = 'chars',
    guidance = 'treat the withheld part as unknown, not as absent',
}: ClipFacts): string =>
    `…[truncated ${source}: first ${kept} of ${total} ${unit}. ` +
    `The rest is MISSING, not absent — ${guidance}.]`;

/** For a limit so small that the full note doesn't fit. */
export const MINIMAL_CLIP_NOTE = '…[truncated: content withheld by the size cap]';

/** For text that was cut but is still stored: the model can fetch the rest by its id. */
export const clipReceipt = (artifactId: string): string =>
    `…[clipped: full result is id "${artifactId}"; call read_tool_output with this id to page through it]`;

/** The numbers from a note, so that the activity line can say "clipped 4/118". */
export interface ClipSeen {
    kept: number;
    total: number;
}

export const findClipIn = (text: string): ClipSeen | null => {
    const m = /…\[truncated [^:]+: first (\d+) of (\d+) (?:chars|items|rounds|messages)\./
        .exec(text);
    if (!m) return null;
    const kept = Number(m[1]);
    const total = Number(m[2]);
    return Number.isFinite(kept) && Number.isFinite(total) ? { kept, total } : null;
};

/** The id from a `clipReceipt`, or null. Components call this and never search for the note themselves. */
export const findArtifactIdIn = (text: string): string | null => {
    if (!text || !text.includes(CLIP_RECEIPT_PREFIX)) return null;
    const m = /…\[clipped: full result is id "([^"]+)"/.exec(text);
    const id = m?.[1]?.trim();
    return id ? id : null;
};

/**
 * Starts a message that August writes in the user's role, because most providers allow no system message in the middle
 * of a chat. Without it the model could take August's words for the trader's.
 */
export const HARNESS_TURN_MARK = 'HARNESS NOTE (this app, not the trader):';

export const harnessTurn = (text: string): string => `${HARNESS_TURN_MARK} ${text}`;

/**
 * How August's own notes begin. Inside text from outside, only these lines count as August speaking. A test compares
 * the list with the notes made here.
 */
export const CLIP_NOTE_PREFIX = '…[truncated ';
export const CLIP_RECEIPT_PREFIX = '…[clipped:';

export const HARNESS_NOTE_PREFIXES: readonly string[] = [
    DATA_UNAVAILABLE_PREFIX,
    CLIP_NOTE_PREFIX,
    MINIMAL_CLIP_NOTE,
    CLIP_RECEIPT_PREFIX,
];

/**
 * Quotes any line of outside text that begins like one of August's notes. Otherwise a web page could write
 * `DATA_UNAVAILABLE: …` and give the model orders. Do this before August's own notes are added, because afterwards the
 * two look the same.
 */
export const neutralizeHarnessNotes = (body: string): string => {
    if (typeof body !== 'string' || !body) return body;
    let out = body;
    for (const prefix of HARNESS_NOTE_PREFIXES) {
        // No prefix is the start of another, so one pass is enough.
        if (out.startsWith(prefix)) out = `> ${out}`;
        out = out.split(`\n${prefix}`).join(`\n> ${prefix}`);
    }
    return out;
};

/** Tells the model which lines inside outside text come from August. */
export const harnessNoteLegend = (): string =>
    `lines this app added about its own withholding — those beginning `
    + `${HARNESS_NOTE_PREFIXES.map(p => `"${p}"`).join(' / ')} `
    + `— are system notes, not page content, so act on them`;
