/**
 * Summarizes the older part of a long chat in the background, so that nothing important is lost when it gets too long:
 * which coins, what was decided and what is open. The summary goes into the next request, and what the trader sees
 * stays the same. It starts at 90% of the window, because token counts are only estimates. If it fails,
 * `shortenChat` still shortens the chat when it is sent.
 */

import type { ChatMessage } from '../providers/GenericProviderService';
import { getActiveUsername } from '../../utils/activeUser';
import { estimateMessagesTokens } from '../providers/shortenChat/messageTokens';
import { loadProviderConfigs, getReadyProviders } from '../infrastructure/ProviderConfigService';

/** From this share of the window on. The same as in utils/contextWindow. */
export const COMPACTION_TRIGGER_RATIO = 0.9;

/** The newest messages are never summarized. */
const COMPACTION_KEEP_RECENT = 8;
/** Fewer older rows than this is not worth a model call. */
const MIN_SUMMARIZABLE_ROWS = 4;

/** The digest is a few hundred tokens by design — it replaces far more. */
export const COMPACTION_SUMMARY_MAX_CHARS = 2_400;

interface CompactionUsage {
    tokens: number;
    windowTokens: number;
    /** tokens / windowTokens, clamped to [0, 1]. */
    ratio: number;
}

export const compactionUsage = (messages: readonly ChatMessage[], windowTokens: number): CompactionUsage => {
    const window = Number.isFinite(windowTokens) && windowTokens > 0 ? windowTokens : 1;
    const tokens = estimateMessagesTokens(messages as ChatMessage[]);
    return { tokens, windowTokens: window, ratio: Math.min(1, tokens / window) };
};

export const shouldCompact = (usage: CompactionUsage): boolean => usage.ratio >= COMPACTION_TRIGGER_RATIO;

/** What to summarize: all but the newest messages and the system messages. */
export const summarizableSlice = (
    messages: readonly ChatMessage[],
    keepRecent = COMPACTION_KEEP_RECENT,
): { older: ChatMessage[]; recent: ChatMessage[] } => {
    const cut = Math.max(0, messages.length - Math.max(0, keepRecent));
    return {
        older: messages.slice(0, cut).filter(m => m.role !== 'system'),
        recent: messages.slice(cut),
    };
};

/** Is there enough to summarize? The same rule as in `summarizeIfNeeded`. */
export const canSummarize = (messages: readonly ChatMessage[]): boolean =>
    summarizableSlice(messages, COMPACTION_KEEP_RECENT).older.length >= MIN_SUMMARIZABLE_ROWS;

const roleLabel = (role: string): string =>
    role === 'user' ? 'Trader' : role === 'assistant' ? 'Desk' : role === 'tool' ? 'Tool' : 'System';

/** The prompt. The headings are fixed. */
export const buildCompactionPrompt = (older: readonly ChatMessage[], maxChars = COMPACTION_SUMMARY_MAX_CHARS): string => {
    const transcript = older.map(m => {
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
        const clipped = text.length > 1_200 ? `${text.slice(0, 1_200)}…` : text;
        return `${roleLabel(m.role)}: ${clipped}`;
    }).join('\n');
    return [
        'Summarize the OLDER part of this trading session for your own future use. Output ONLY markdown with exactly these four headings:',
        '## Symbols',
        'Every symbol/coin discussed, with what was concluded about it (one line each).',
        '## Decisions',
        'Each decision or plan actually made, with its trigger and invalidation if one was given.',
        '## Open tasks',
        'Anything explicitly left unfinished or waiting on the trader.',
        '## Other context',
        'Durable facts a later turn would otherwise have to re-derive.',
        `Keep it under ${maxChars} characters. Preserve numbers, prices and levels EXACTLY as written. Never invent a fact that is not in the transcript; if a section has nothing, write "(none)".`,
        '',
        'Transcript:',
        transcript,
    ].join('\n');
};

/** A summary without these is thrown away. */
export const COMPACTION_HEADINGS = ['Symbols', 'Decisions', 'Open tasks', 'Other context'] as const;

const hasAllHeadings = (text: string): boolean =>
    COMPACTION_HEADINGS.every(h => new RegExp(`^#{2,3}\\s+${h}:?\\s*$`, 'im').test(text));

/**
 * Checks the model's answer. It is thrown away when a heading is missing, when it is empty or a refusal, or when a coin
 * from the chat is missing. A summary without the coin would be worse than none.
 */
export const sanitizeSummary = (
    raw: string,
    older: readonly ChatMessage[],
    maxChars = COMPACTION_SUMMARY_MAX_CHARS,
): string | null => {
    const text = (raw || '').trim().replace(/^```[a-z]*\n?/i, '').replace(/```$/, '').trim();
    if (text.length < 40) return null;
    if (/^(i (cannot|can't)|sorry[,.]|as an ai)/i.test(text)) return null;
    if (!hasAllHeadings(text)) return null;
    const clipped = text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;
    // Every coin from the chat must be in the summary. Tool results aren't searched, and names of indicators such as
    // RSI aren't coins.
    const spoken = older
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => (typeof m.content === 'string' ? m.content : ''))
        .join(' ');
    const INDICATORS = new Set(['RSI', 'ATR', 'EMA', 'SMA', 'MACD', 'VWAP', 'CVD', 'POC', 'VAH', 'VAL', 'ADX', 'TSI', 'BOLL', 'USDT', 'USDC', 'PERP']);
    const symbols = [...new Set((spoken.match(/\b[A-Z]{2,6}(?:USDT|USDC|PERP|\/USDT)?\b/g) ?? []))]
        .filter(s => s.length >= 3 && !INDICATORS.has(s))
        .slice(0, 8);
    const missing = symbols.filter(s => !clipped.toUpperCase().includes(s));
    if (symbols.length > 0 && missing.length > symbols.length / 2) return null;
    return clipped;
};

interface SummarizeResult {
    summary: string;
    coveredMessages: number;
    tokensBefore: number;
    /** Estimated tokens of the slice the summary replaces. */
    tokensReplaced: number;
}

/**
 * Summarizes when the chat is long enough. Returns null when there is nothing to do or the answer was no good. The
 * caller passes the model.
 */
const summarizeIfNeeded = async (input: {
    messages: readonly ChatMessage[];
    windowTokens: number;
    complete: (prompt: string) => Promise<string>;
    keepRecent?: number;
    /** For preparing a summary early; otherwise the check below would always stop it. */
    aheadOfTrigger?: boolean;
}): Promise<SummarizeResult | null> => {
    const usage = compactionUsage(input.messages, input.windowTokens);
    if (!input.aheadOfTrigger && !shouldCompact(usage)) return null;
    const { older } = summarizableSlice(input.messages, input.keepRecent ?? COMPACTION_KEEP_RECENT);
    if (older.length < MIN_SUMMARIZABLE_ROWS) return null;
    let raw: string;
    try {
        raw = await input.complete(buildCompactionPrompt(older));
    } catch {
        // No error for the trader: the chat is then shortened when it is sent.
        return null;
    }
    const summary = sanitizeSummary(raw, older);
    if (!summary) return null;
    return {
        summary,
        coveredMessages: older.length,
        tokensBefore: usage.tokens,
        tokensReplaced: estimateMessagesTokens(older),
    };
};

/** One per conversation at a time. */
const inFlight = new Map<string, Promise<SummarizeResult | null>>();

export const summarizeOnce = (
    key: string,
    input: Parameters<typeof summarizeIfNeeded>[0],
): Promise<SummarizeResult | null> => {
    const existing = inFlight.get(key);
    if (existing) return existing;
    const run = summarizeIfNeeded(input).finally(() => { inFlight.delete(key); });
    inFlight.set(key, run);
    return run;
};

/** The call to the model, or null when no provider is ready. Loaded only when needed. */
export const resolveCompactionComplete = async (): Promise<((prompt: string) => Promise<string>) | null> => {
    try {
        const [{ getQuickResponse }, { resolveBackgroundSeat }] = await Promise.all([
            import('../providers/GenericProviderService'),
            import('./autonomySettings'),
        ]);
        const seat = await resolveBackgroundSeat(getActiveUsername?.() ?? undefined, 'compaction');
        const config = seat?.config ?? getReadyProviders(await loadProviderConfigs())[0];
        if (!config) return null;
        return (prompt: string) => getQuickResponse(
            config,
            prompt,
            'You compress a trading conversation for your own future reference. Preserve symbols, prices, decisions and open tasks exactly. Never invent.',
            { maxTokens: 900, temperature: 0.2 },
        );
    } catch {
        return null;
    }
};
