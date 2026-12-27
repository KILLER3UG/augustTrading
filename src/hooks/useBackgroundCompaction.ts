/**
 * Writes the summary of a long conversation while nothing else is going on, so that the trader never waits for it. Once
 * per conversation and size. If it fails, the next message is shortened without a summary. The summary isn't shown,
 * only sent with the next request.
 */

import { useEffect, useRef } from 'react';
import type { ChatMessage } from '../services/providers/GenericProviderService';
import {
    canSummarize,
    compactionUsage,
    shouldCompact,
    summarizableSlice,
    summarizeOnce,
} from '../services/trade/contextCompactionJob';
import {
    backgroundCompactionStore,
    shouldStartPrecompute,
} from '../services/providers/backgroundCompaction';

/** One request to a small model. '' when none is set up. */
export type CompactionComplete = (prompt: string) => Promise<string>;

interface BackgroundCompactionOptions {
    /** Conversation the digest belongs to; also the dedupe key. */
    conversationId: string | null;
    messages: readonly ChatMessage[];
    windowTokens: number;
    /** True during an answer; a second request then would only cost. */
    busy: boolean;
    /** With a summary, a new one is made only after the conversation has grown a lot. */
    existingSummary?: string;
    complete: CompactionComplete | null;
    onSummary: (summary: string, conversationId: string) => void;
}

export const useBackgroundCompaction = (options: BackgroundCompactionOptions): void => {
    const { conversationId, messages, windowTokens, busy, complete, onSummary } = options;
    const existing = options.existingSummary ?? '';
    const lastRunTokens = useRef(0);
    const lastResponseAtRef = useRef<number | null>(null);

    useEffect(() => {
        // A new conversation or one that was rewound starts counting again.
        lastRunTokens.current = 0;
    }, [conversationId]);

    useEffect(() => {
        if (!existing) lastRunTokens.current = 0;
    }, [existing]);

    useEffect(() => {
        if (!busy && messages.length > 0) {
            lastResponseAtRef.current = Date.now();
        }
    }, [busy, messages.length]);

    useEffect(() => {
        if (!conversationId || busy || !complete) return;
        const usage = compactionUsage(messages, windowTokens);
        const nowMs = Date.now();
        // `takeReady` uses up what it returns, so check first whether it is needed.
        const readyPrecompute = shouldCompact(usage)
            ? backgroundCompactionStore.takeReady(conversationId, usage.tokens, summarizableSlice(messages).older)
            : null;
        if (readyPrecompute) {
            lastRunTokens.current = usage.tokens;
            onSummary(readyPrecompute.summaryText, conversationId);
            return;
        }
        // A short conversation is no failure; counting it would use up the tries.
        const precomputeDue = canSummarize(messages) && shouldStartPrecompute({
            currentTokens: usage.tokens,
            ceilingTokens: Math.floor(windowTokens * 0.9),
            lastResponseAtMs: lastResponseAtRef.current,
            nowMs,
            failures: backgroundCompactionStore.getFailures(conversationId),
        });
        if (!shouldCompact(usage) && !precomputeDue) return;
        // Only when it grew by another 10% of the window.
        if (existing && usage.tokens - lastRunTokens.current < windowTokens * 0.1) return;

        let cancelled = false;
        const run = (): void => {
            if (cancelled) return;
            if (!shouldCompact(usage) && precomputeDue) {
                const keepId = `len-${messages.length}`;
                backgroundCompactionStore.schedule({
                    sessionId: conversationId,
                    keepId,
                    ceilingTokens: Math.floor(windowTokens * 0.9),
                    currentTokens: usage.tokens,
                    // Only the rows the summary is made from: a later edit of a
                    // recent turn leaves it valid.
                    covered: summarizableSlice(messages).older,
                    summarize: async () => {
                        // A key of its own. Otherwise the part below could get this result, which may contain messages
                        // since removed.
                        const res = await summarizeOnce(`${conversationId}::precompute`, { messages, windowTokens, complete, aheadOfTrigger: true });
                        return res?.summary ?? '';
                    },
                });
                return;
            }
            lastRunTokens.current = usage.tokens;
            void summarizeOnce(conversationId, { messages, windowTokens, complete })
                .then(result => {
                    // A summary that lands after the trader switched conversations
                    // must not be written onto the new one.
                    if (cancelled || !result) return;
                    // This digest supersedes a held precompute; left behind, the
                    // older one would overwrite it at the next trigger.
                    backgroundCompactionStore.clear(conversationId);
                    onSummary(result.summary, conversationId);
                })
                .catch(() => { /* silent by contract */ });
        };

        type IdleDeadline = { timeRemaining: () => number };
        const ric = (window as unknown as {
            requestIdleCallback?: (cb: (d: IdleDeadline) => void, opts?: { timeout: number }) => number;
        }).requestIdleCallback;
        if (typeof ric === 'function') {
            const handle = ric(() => run(), { timeout: 4_000 });
            return () => {
                cancelled = true;
                const cancel = (window as unknown as { cancelIdleCallback?: (h: number) => void }).cancelIdleCallback;
                if (typeof cancel === 'function') cancel(handle);
            };
        }
        // No idle API (Safari, jsdom): a timeout keeps the same promise that
        // this never runs inside a paint.
        const timer = window.setTimeout(run, 1_500);
        return () => { cancelled = true; window.clearTimeout(timer); };
    }, [conversationId, messages, windowTokens, busy, complete, existing, onSummary]);
};
