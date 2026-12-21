/**
 * contextCompactionJob — the SILENT 80% summarizer.
 *
 * `contextCompact` already fits an outbound array to a ceiling, but it only runs
 * when the ceiling is already crossed, on the send path, and it is structural:
 * it clips tool payloads and drops whole turns. The trader sees a "COMPACTED
 * FOR THE CONTEXT WINDOW" line after the fact, and the dropped turns are gone
 * with no account of what they said.
 *
 * This module is the other half. Once a conversation reaches 90% of the model's
 * window it summarizes the OLDER turns in the background — off the send path,
 * during idle — into a short digest that keeps the three things a later turn
 * actually needs: which symbols were in play, what was decided, and what is
 * still open. Nothing the trader sees is blocked, cleared, or re-ordered: the
 * summary is stored on the conversation and injected into the NEXT request (as
 * a system message after the standing instructions), so a turn never waits for
 * it and a failure just means the next turn compacts the old way.
 *
 * Why 90% and not 100%: the estimate is a heuristic and the provider's own
 * tokenizer is the authority, so the last 10% is the margin in which a real
 * request still fits. Compacting AT the ceiling is compacting after the request
 * that needed it has already been rejected. The SAME ratio governs the wire
 * compactor's ceiling (`utils/contextWindow.COMPACTION_TRIGGER_RATIO`), so the
 * background summarizer and the send path fire at one threshold — the
 * live-tested 2026-11-23 thrash came from the two disagreeing with the window
 * itself.
 */

import type { ChatMessage } from '../providers/GenericProviderService';
import { getActiveUsername } from '../../utils/activeUser';
import { estimateMessagesTokens } from '../providers/contextCompact';
import { loadProviderConfigs, getReadyProviders } from '../infrastructure/ProviderConfigService';

/** Start summarizing at this share of the window — 90%, the same trigger the
 *  wire compactor uses (`utils/contextWindow.COMPACTION_TRIGGER_RATIO`), so
 *  both halves of compaction agree on when "getting full" begins. */
export const COMPACTION_TRIGGER_RATIO = 0.9;

/** Older turns this many messages back are never summarized away: they are what
 *  the next reply is most likely to be about. */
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

/** The slice a summary covers: everything except the recent tail and any system
 *  message (the system block is not history, and folding it into a digest would
 *  silently drop the standing instructions). */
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

/** Whether the thread has enough older rows to be worth summarizing: the
 *  same rule `summarizeIfNeeded` applies, so a precompute is never scheduled
 *  just to be declined. */
export const canSummarize = (messages: readonly ChatMessage[]): boolean =>
    summarizableSlice(messages, COMPACTION_KEEP_RECENT).older.length >= MIN_SUMMARIZABLE_ROWS;

const roleLabel = (role: string): string =>
    role === 'user' ? 'Trader' : role === 'assistant' ? 'Desk' : role === 'tool' ? 'Tool' : 'System';

/** The prompt. The three headings are the contract the owner asked for; the
 *  "do not invent" line is what stops a summary from becoming a story. */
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

/** The four headings the prompt demands. A summary without them is not the
 *  contract the owner approved, and a heading-less blob is exactly the shape a
 *  later turn cannot reliably scan. */
export const COMPACTION_HEADINGS = ['Symbols', 'Decisions', 'Open tasks', 'Other context'] as const;

const hasAllHeadings = (text: string): boolean =>
    COMPACTION_HEADINGS.every(h => new RegExp(`^#{2,3}\\s+${h}:?\\s*$`, 'im').test(text));

/**
 * Clean a model answer into a digest that is safe to inject.
 *
 * The four headings are a CONTRACT, not a suggestion: a summary missing any of
 * them is discarded, because the next turn is supposed to scan it by section.
 * One that is empty, obviously a refusal, or missing every symbol mentioned in
 * the slice is also discarded. A summary that silently drops the symbol the
 * trader is asking about is worse than no summary: the next turn reasons
 * confidently without it.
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
    // Coverage check: the symbols named in the slice must survive. Only tokens
    // that look like a pair (BTCUSDT, BTC/USDT, ETH) are checked, against the
    // user/assistant turns only — tool payloads are full of market shorthand.
    // Indicator acronyms are excluded: RSI/ATR/VWAP are not symbols, and
    // counting them lets a summary pass while dropping the actual coin.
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
 * Summarize if the conversation has crossed the trigger. Returns null when
 * nothing should be written — under the trigger, nothing old enough, no model,
 * or an answer that failed sanitization.
 *
 * `complete` is injected so this module never imports a provider itself: the
 * caller owns which model is used, exactly like the memory consolidation pass.
 */
const summarizeIfNeeded = async (input: {
    messages: readonly ChatMessage[];
    windowTokens: number;
    complete: (prompt: string) => Promise<string>;
    keepRecent?: number;
    /** A precompute runs BEFORE the trigger by definition; without this the
     *  gate below answers null every time and each attempt counts as a failure. */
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
        // A background summary that fails is not an error the trader should
        // meet: the send path still compacts structurally, as it always did.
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

/** One in-flight summary per conversation. Two renders inside the same turn
 *  must not spend two model calls on the same bytes. */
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

/** Test hook. */

/**
 * The provider-backed `complete` for callers that do not already own one.
 *
 * Deliberately lazy and deliberately NOT exported from a provider module: the
 * summarizer must stay importable (and contract-testable) without pulling the
 * provider stack, and the caller must be able to skip the whole feature when no
 * provider is ready. Reuses the SAME plumbing as the memory consolidation pass —
 * first ready provider, one non-streaming call, no model hardcoded.
 */
export const resolveCompactionComplete = async (): Promise<((prompt: string) => Promise<string>) | null> => {
    try {
        const [{ getQuickResponse }, engine] = await Promise.all([
            import('../providers/GenericProviderService'),
            import('./../trade/autonomyEngine'),
        ]);
        // Per-role routing: the compaction summarizer runs on the role seat
        // when one is configured (a fast/local seat keeps this cheap), else
        // the first ready provider as before.
        const seat = await engine.resolveBackgroundSeat(getActiveUsername?.() ?? undefined, 'compaction');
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
