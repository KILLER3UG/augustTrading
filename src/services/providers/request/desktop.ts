/** Sends a request through the desktop app, which has no trouble with CORS. */

import type { ProviderConfig } from '../../../types/provider';
import type { DesktopBridge } from '../../../bridge/desktopBridge';
import { mergeReasoningParts } from '../../../../shared/providerRequestPolicy.cjs';
import { normalizeFinishReason, truncatesOutput } from '../../../utils/finishReason';
import { createThinkingStreamGate, extractAndStripThinkBlocks } from '../../../utils/thinkingSplit';
import { providerError } from './errors';
import { supportedJsonSchema } from './fallbacks';
import { REQUEST_TIMEOUT_MS, STREAM_TIMEOUT_MS } from './limits';
import { reportDesktopUsage, reportFinishReason } from './report';
import { reasoningPatchFor, reasoningPreambleMessages } from './thinking';
import type { ChatMessage, ChatRequestOptions, ChatTurnResult } from './types';

type DesktopWithChat = DesktopBridge & Required<Pick<DesktopBridge, 'providerChat'>>;

const NOT_LOADED = 'Desktop provider bridge is not loaded. Fully quit and restart the Electron app.';

const isDesktop = (): boolean => typeof window !== 'undefined' && Boolean(window.electronAPI?.isElectron);

/** The desktop app, or null in a browser and in a desktop app that can't talk to providers. */
export const desktopWithChat = (): DesktopWithChat | null =>
    (isDesktop() && window.electronAPI?.providerChat ? window.electronAPI as DesktopWithChat : null);

export const assertDesktopChatLoaded = (): void => {
    if (isDesktop() && !window.electronAPI?.providerChat) throw new Error(NOT_LOADED);
};

/** Passes a stop on to the desktop app, and stops after `timeoutMs`, because it has no time limit of its own. */
const openRequest = (desktop: DesktopWithChat, signal: AbortSignal | undefined, timeoutMs: number) => {
    const requestId = `provider-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const cancel = (): void => { void desktop.cancelProviderChat?.(requestId); };
    signal?.addEventListener('abort', cancel, { once: true });
    // A stop from before now wouldn't be heard.
    if (signal?.aborted) cancel();
    const timeout = window.setTimeout(cancel, timeoutMs);
    return {
        requestId,
        close: (): void => {
            window.clearTimeout(timeout);
            signal?.removeEventListener('abort', cancel);
        },
    };
};

export async function desktopTurn(
    desktop: DesktopWithChat,
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
): Promise<ChatTurnResult> {
    const request = openRequest(desktop, options?.signal, REQUEST_TIMEOUT_MS);
    try {
        const result = await desktop.providerChat({
            config,
            messages: reasoningPreambleMessages(config, messages, options),
            requestId: request.requestId,
            maxTokens: options?.maxTokens,
            temperature: options?.temperature,
            reasoningEffort: options?.reasoningEffort,
            jsonMode: options?.jsonMode,
            jsonSchema: supportedJsonSchema(config, options),
            tools: options?.tools,
            toolChoice: options?.toolChoice,
            reasoningPatch: reasoningPatchFor(config, messages, options),
        });
        if (!result.ok) throw providerError(result.message || 'Provider request failed.', result);

        const { visible, leaked } = extractAndStripThinkBlocks(result.text || '');
        const reasoning = mergeReasoningParts([result.reasoning || '', leaked], '\n\n');
        if (reasoning) options?.onReasoning?.(reasoning);
        reportDesktopUsage(result.usage, options, messages);
        const finishReason = normalizeFinishReason(result.finishReason);
        reportFinishReason(finishReason, options);
        return {
            text: visible,
            reasoning,
            toolCalls: result.toolCalls || [],
            finishReason,
            truncated: truncatesOutput(finishReason),
            assistantMessage: { role: 'assistant', ...result.assistantMessage, content: visible },
        };
    } finally {
        request.close();
    }
}

/** The thinking that was not streamed. A provider that doesn't stream gives all of it at the end. */
export function unstreamedReasoningTail(streamed: string, settled?: string): string {
    const full = settled ?? '';
    if (!full || full === streamed) return '';
    return full.startsWith(streamed) ? full.slice(streamed.length) : full;
}

/**
 * The app sends the text in pieces, and thinking goes to `onReasoning`. Tool calls are handed over at the end. When
 * nothing was streamed, the whole answer comes at once.
 */
export async function* desktopStream(
    desktop: DesktopWithChat,
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
): AsyncGenerator<string, void, unknown> {
    const request = openRequest(desktop, options?.signal, STREAM_TIMEOUT_MS);
    const queue: string[] = [];
    let yielded = '';
    let sawTextChunk = false;
    let streamedReasoning = '';
    let settled = false;
    let wake: (() => void) | null = null;
    const notify = (): void => { wake?.(); wake = null; };
    // Some models write their thinking into the answer.
    const gate = createThinkingStreamGate();

    const unsubscribe = desktop.onProviderChunk?.((chunk) => {
        if (!chunk || chunk.requestId !== request.requestId) return;
        if (chunk.type === 'reasoning') {
            streamedReasoning += chunk.delta;
            options?.onReasoning?.(chunk.delta);
            return;
        }
        sawTextChunk = true;
        const gated = gate.push(chunk.delta);
        if (gated.orphanClose) {
            // First, so that the text shown until now moves to the thinking before the waiting pieces do.
            options?.onOrphanThinkClose?.();
            if (queue.length > 0) {
                options?.onReasoning?.(queue.join(''));
                queue.length = 0;
            }
        }
        if (gated.thinking.length > 0) options?.onReasoning?.(gated.thinking);
        if (gated.visible) queue.push(gated.visible);
        notify();
    });

    const answer = desktop.providerChat({
        config,
        messages: reasoningPreambleMessages(config, messages, options),
        requestId: request.requestId,
        stream: true,
        maxTokens: options?.maxTokens,
        temperature: options?.temperature,
        reasoningEffort: options?.reasoningEffort,
        tools: options?.tools,
        toolChoice: options?.toolChoice,
        reasoningPatch: reasoningPatchFor(config, messages, options),
    }).catch((err: unknown): Awaited<ReturnType<DesktopWithChat['providerChat']>> => ({
        ok: false,
        message: err instanceof Error ? err.message : 'Provider bridge call failed.',
    })).finally(() => { settled = true; notify(); });

    try {
        for (;;) {
            while (queue.length > 0) {
                const delta = queue.shift() as string;
                yielded += delta;
                yield delta;
            }
            if (settled) break;
            await new Promise<void>(resolve => { wake = resolve; });
        }
        const result = await answer;
        // Before the check below, or held-back text would appear twice.
        const flushed = gate.flush();
        if (flushed.thinking.length > 0) options?.onReasoning?.(flushed.thinking);
        if (flushed.visible) { yielded += flushed.visible; yield flushed.visible; }
        if (!result.ok) throw providerError(result.message || 'Provider request failed.', result);

        const reasoningTail = unstreamedReasoningTail(streamedReasoning, result.reasoning);
        if (reasoningTail) options?.onReasoning?.(reasoningTail);
        if (result.toolCalls?.length) options?.onStreamToolCalls?.(result.toolCalls);
        reportDesktopUsage(result.usage, options, messages);
        reportFinishReason(normalizeFinishReason(result.finishReason), options);
        // Adds what the stream missed, but only when it really continues the text. The full text can hold thinking that
        // was already taken out, so counting characters would repeat some of it.
        if (!sawTextChunk && !yielded && result.text) {
            const { visible, leaked } = extractAndStripThinkBlocks(result.text);
            if (leaked) options?.onReasoning?.(leaked);
            if (visible) yield visible;
        } else if (result.text && result.text.startsWith(yielded) && result.text.length > yielded.length) {
            yield result.text.slice(yielded.length);
        }
    } finally {
        request.close();
        if (typeof unsubscribe === 'function') unsubscribe();
    }
}
