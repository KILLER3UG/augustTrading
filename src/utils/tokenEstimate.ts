/**
 * Estimates how many tokens a text has. It rather says too many: too few would mean a refused request, too many only a
 * bit of unused room. Chinese and similar characters count as one token each, digits and signs more than letters.
 */

import { DEFAULT_CONTEXT_WINDOW_TOKENS } from './contextWindow';

/**
 * For providers that name no window. This is safe because every part of the prompt also has a fixed limit of its own
 * (tests/contextWindow.test.ts).
 */
export const DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS = DEFAULT_CONTEXT_WINDOW_TOKENS;

/** The estimate is never lower than one token per 4 characters. */
const ASCII_CHARS_PER_TOKEN = 4;

/** A CJK / fullwidth codepoint is very nearly one token on its own. */
const WIDE_CHARS_PER_TOKEN = 1.1;

/** Digits and signs split into more tokens, so they count double. */
const DENSE_CHAR_RE = /[\d{}[\]()/\\"'`.,;:|_#$%&*+=<>?^~/]/;

const isWide = (code: number): boolean =>
    // CJK unified + extensions, kana, hangul, fullwidth forms, CJK punctuation.
    (code >= 0x3000 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20000 && code <= 0x323af);

/** Remembers results, because the same texts come up in every turn. */
const ESTIMATE_CACHE_MAX = 1_024;
const ESTIMATE_CACHE_MAX_CHARS = 8_192;
const estimateCache = new Map<string, number>();

/** Test seam. */
export const resetTokenEstimateCache = (): void => { estimateCache.clear(); };

/** The number of tokens in a text. Goes by whole characters, so an emoji counts once. */
export const estimateTokens = (text: string | null | undefined): number => {
    if (!text) return 0;
    const cached = text.length <= ESTIMATE_CACHE_MAX_CHARS ? estimateCache.get(text) : undefined;
    if (cached !== undefined) return cached;
    let tokens = 0;
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        if (isWide(code)) {
            tokens += 1 / WIDE_CHARS_PER_TOKEN;
        } else if (DENSE_CHAR_RE.test(ch)) {
            // ~2x a letter: digits and punctuation tokenize into more pieces.
            tokens += 1 / 2;
        } else {
            tokens += 1 / ASCII_CHARS_PER_TOKEN;
        }
    }
    // Per-message framing overhead, so a budget of N messages is not N*N.
    const result = Math.ceil(tokens) + 4;
    if (text.length <= ESTIMATE_CACHE_MAX_CHARS) {
        if (estimateCache.size >= ESTIMATE_CACHE_MAX) {
            estimateCache.delete(estimateCache.keys().next().value as string);
        }
        estimateCache.set(text, result);
    }
    return result;
};

/** Always the fixed number. The measured one isn't used, see below. */
const effectiveCharsPerToken = (): number => ASCII_CHARS_PER_TOKEN;
/**
 * The measured ratio is not used. It compares the text of the messages with a token count that also includes the tools,
 * so it is always too low. Using it would shrink the memory in every prompt for the rest of the session. It could be
 * used once both sides count the same text.
 */

/** How many characters surely fit into this many tokens. */
export const charsForTokens = (tokens: number): number =>
    Math.max(0, Math.floor(tokens * effectiveCharsPerToken()));

/** Inverse: how many estimated tokens a character allowance holds. */
export const tokensForChars = (chars: number): number =>
    Math.floor(chars / effectiveCharsPerToken());

// Measured ratio

let measuredCharsPerToken: number | null = null;

/** Notes the ratio a provider reported, within sensible limits. */
export const observePromptRatio = (promptTokens: number, charCount: number): void => {
    if (!Number.isFinite(promptTokens) || !Number.isFinite(charCount)) return;
    if (promptTokens <= 0 || charCount <= 0) return;
    const ratio = charCount / promptTokens;
    if (ratio < 0.5 || ratio > 8) return;
    measuredCharsPerToken = ratio;
};

export const observedCharsPerToken = (): number | null => measuredCharsPerToken;

/** Reset for tests. */
export const resetObservedRatio = (): void => { measuredCharsPerToken = null; };

/** A share of the window with an upper limit: `min(share × window, cap)`. */
export const windowBudgetTokens = (
    fraction: number,
    capTokens: number,
    contextWindowTokens: number = DEFAULT_MODEL_CONTEXT_WINDOW_TOKENS,
): number => Math.max(
    // A floor keeps tiny/legacy windows from switching memory off entirely.
    Math.min(capTokens, 300),
    Math.min(capTokens, Math.floor(contextWindowTokens * fraction)),
);
