/**
 * How many tokens of text a model can take, and how much of that one request may use.
 * The window comes from the best source: the number typed in Settings, then a limit that the provider stated when it
 * refused a request, then the default. The window that a provider lists in `/models` is not used here, because August
 * can't check it.
 */

import type { ProviderConfig } from '../types/provider';

/** The owner's choice for a model with an unknown window. */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 1_000_000;

/** Kept free for what the estimate can't see: the provider's own template and the tool descriptions. */
export const WIRE_FRAMING_SAFETY_TOKENS = 4_096;

/** What a request asks for when the caller names no output size. The request builders use the same number. */
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 4_096;

/** The newest messages that are never summarized: the question, the answer and the tool results behind it. */
export const MIN_KEEP_MESSAGES = 6;

export type ContextWindowSource = 'user' | 'measured' | 'default';

export interface ResolvedContextWindow {
    tokens: number;
    source: ContextWindowSource;
    /** Tells the trader where the number comes from, so an assumed window never looks measured. */
    label: string;
}

export type ContextWindowInput = Pick<
    ProviderConfig,
    'contextWindowTokens' | 'modelContextWindows' | 'selectedModel' | 'modelOverrides'
> & { id?: string; name?: string };

const positiveInt = (v: unknown): number | null => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null;
    return Math.floor(v);
};

/**
 * The limit each provider stated, by provider and model. Forgotten at a restart, because a provider can change it.
 * Learning it again costs one repeated request.
 */
const measuredWindows = new Map<string, number>();

const measurementKey = (providerId: string, modelId: string): string =>
    `${providerId}::${modelId}`;

/**
 * Remembers a limit that the provider stated. Numbers that make no sense are ignored: a window of 4 tokens would shrink
 * every later request to nothing.
 */
export const recordMeasuredContextWindow = (
    providerId: string,
    modelId: string,
    tokens: number,
): void => {
    if (!modelId || !Number.isFinite(tokens)) return;
    const n = Math.floor(tokens);
    if (n < 512 || n > 100_000_000) return;
    measuredWindows.set(measurementKey(providerId || '', modelId), n);
};

export const measuredContextWindow = (providerId: string, modelId: string): number | null => {
    if (!modelId) return null;
    return measuredWindows.get(measurementKey(providerId || '', modelId)) ?? null;
};

export const resetMeasuredContextWindows = (): void => { measuredWindows.clear(); };

/** The window for a request, and where the number comes from. */
export const resolveContextWindow = (config: ContextWindowInput): ResolvedContextWindow => {
    const perModelOverride = config.selectedModel
        ? positiveInt(config.modelOverrides?.[config.selectedModel]?.contextWindow)
        : null;
    if (perModelOverride) {
        return {
            tokens: perModelOverride,
            source: 'user',
            label: `model override · ${perModelOverride.toLocaleString()} tokens`,
        };
    }
    const override = positiveInt(config.contextWindowTokens);
    if (override) {
        return { tokens: override, source: 'user', label: `your override · ${override.toLocaleString()} tokens` };
    }
    const measured = measuredContextWindow(config.id ?? '', config.selectedModel);
    if (measured) {
        return {
            tokens: measured,
            source: 'measured',
            label: `stated by ${config.name ?? 'the provider'} in a rejected request · ${measured.toLocaleString()} tokens`,
        };
    }
    return {
        tokens: DEFAULT_CONTEXT_WINDOW_TOKENS,
        source: 'default',
        label: `assumed · ${DEFAULT_CONTEXT_WINDOW_TOKENS.toLocaleString()} tokens (this model has not stated one)`,
    };
};

/**
 * Older messages are summarized when a request fills this share of the window. The rest is a margin, because the token
 * count is an estimate. The owner chose 90%.
 */
export const COMPACTION_TRIGGER_RATIO = 0.9;

/**
 * The largest prompt for one request: 90% of the window, or what is left after the output and the template when that is
 * less. Never below 1,024, because a request must hold something.
 */
export const promptTokenCeiling = (
    windowTokens: number,
    outputReserveTokens: number,
): number => {
    const w = positiveInt(windowTokens) ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    const r = positiveInt(outputReserveTokens) ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
    const wireFit = w - r - WIRE_FRAMING_SAFETY_TOKENS;
    const trigger = Math.floor(w * COMPACTION_TRIGGER_RATIO);
    return Math.max(1_024, Math.min(trigger, wireFit));
};

/** The output tokens that still fit after this prompt. 0 means that the request can't be sent as it is. */
export const outputTokenBudget = (
    windowTokens: number,
    promptTokens: number,
    framingTokens = WIRE_FRAMING_SAFETY_TOKENS,
): number => {
    const w = positiveInt(windowTokens) ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    const p = Math.max(0, Math.floor(Number.isFinite(promptTokens) ? promptTokens : 0));
    const f = positiveInt(framingTokens) ?? WIRE_FRAMING_SAFETY_TOKENS;
    return Math.max(0, w - p - f);
};

/**
 * How the providers state their limit. Each pattern catches the limit and not the prompt size: "200000 tokens > 128000
 * maximum" holds both.
 */
const LIMIT_PATTERNS: RegExp[] = [
    // OpenAI and most gateways that copy its format.
    /maximum context length is\s*\(?([\d,]+)\)?\s*tokens?/i,
    /max(?:imum)? context length of\s*\(?([\d,]+)\)?\s*tokens?/i,
    /context length is\s*\(?([\d,]+)\)?\s*tokens?/i,
    // "prompt is too long: 210000 tokens > 200000 maximum" (Anthropic).
    />\s*([\d,]+)\s*maximum/i,
    /prompt is too long[^0-9]*([\d,]+)\s*(?:tokens?|characters?).*?max/i,
    // llama.cpp, vLLM, Ollama and Gemini. The gap allows "is", "=" or "length (".
    /(?:n_ctx|context[\s_]+(?:size|window|length)|max[\s_]+context[\s_]+length|model[\s_]+context[\s_]+window|max[\s_]+model[\s_]+len|input[\s_]+token[\s_]+limit)\D{0,12}([\d,]+)/i,
    /(?:context window|context of)\D{0,20}([\d,]+)\s*tokens?/i,
    /\b(?:exceeds?|over|beyond)\b[^0-9]{0,30}?(?:context|input|token)[^0-9]{0,20}([\d,]+)/i,
];

const toNumber = (raw: string): number => Number(raw.replace(/,/g, ''));

/**
 * For wordings that no pattern catches: the smallest number that could be a window, preferably next to one of these
 * words.
 */
const LIMIT_KEYWORD_RE = /\b(?:maximum|max|limit|window|context)\b/gi;
const fallbackLimitFromError = (text: string): number | null => {
    const numbers = [...text.matchAll(/\d[\d,]*/g)]
        .map(m => ({ value: toNumber(m[0]), index: m.index ?? 0, width: m[0].length }))
        .filter(n => Number.isFinite(n.value) && n.value >= 512 && n.value <= 100_000_000);
    if (numbers.length === 0) return null;
    const keywords = [...text.matchAll(LIMIT_KEYWORD_RE)].map(m => ({
        start: m.index ?? 0,
        end: (m.index ?? 0) + m[0].length,
    }));
    const adjacent = numbers.filter(n => keywords.some(k =>
        k.end >= n.index - 32 && k.start <= n.index + n.width + 32));
    const pool = adjacent.length > 0 ? adjacent : numbers;
    return Math.min(...pool.map(n => Math.floor(n.value)));
};

/**
 * The limit that an error text states, or null. Tiny and huge numbers are ignored, since the caller remembers the
 * result.
 */
export const contextLengthLimitFromError = (message: string | null | undefined): number | null => {
    const text = (message || '').toString();
    if (!text) return null;
    if (!isContextLengthError(text)) return null;
    for (const pattern of LIMIT_PATTERNS) {
        const m = pattern.exec(text);
        const n = m ? toNumber(m[1]) : NaN;
        if (Number.isFinite(n) && n >= 512 && n <= 100_000_000) return Math.floor(n);
    }
    return fallbackLimitFromError(text);
};

/**
 * Whether the prompt was too long. Rate limits and file size errors also say "too long", but a shorter history doesn't
 * help there.
 */
export const isContextLengthError = (message: string | null | undefined): boolean =>
    /context[\s_]+(?:length|size|window|token)|maximum context|prompt is too long|too many tokens|token count|context overflow|input is too long|request payload too large|invalid_request.{0,80}token/i
        .test((message || '').toString());
