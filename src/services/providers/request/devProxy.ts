/** Sends a request through the dev server, because many providers don't allow a browser to call them. */

import type { ProviderConfig } from '../../../types/provider';
import { DEV_PROVIDER_PROXY_PATH } from '../../../../shared/providerRequestPolicy.cjs';
import type { FinishReason } from '../../../utils/finishReason';
import { readAnthropicToolCalls } from '../anthropicRequest';
import type { WireBody } from '../providerWireShapes';
import { parseProviderErrorBody, providerError } from './errors';
import { supportedJsonSchema } from './fallbacks';
import { withStreamTimeoutSignal } from './limits';
import { parseStreamedToolArguments, readToolCalls, readWireBody } from './readAnswer';
import { observeFinishReason, reportFinishReason, reportUsage } from './report';
import { createBrowserSseParser } from './sseParser';
import { reasoningPatchFor, reasoningPreambleMessages } from './thinking';
import type { ChatMessage, ChatRequestOptions, ChatTurnResult } from './types';

/** Only the dev server has this path. The phone app also runs on "localhost", but there the path doesn't exist. */
export const usesDevProxy = (config: ProviderConfig): boolean =>
    config.apiFormat !== 'local_cli'
    // Outside of Vite there is no `env`.
    && Boolean(import.meta.env?.DEV)
    && typeof window !== 'undefined'
    && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

const post = (
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions | undefined,
    signal: AbortSignal,
    extra: Record<string, unknown> = {},
): Promise<Response> => {
    const wireMessages = reasoningPreambleMessages(config, messages, options);
    const reasoningPatch = reasoningPatchFor(config, messages, options);
    const toolChoice = options?.toolChoice ?? (options?.tools?.length ? 'auto' : undefined);
    return fetch(DEV_PROVIDER_PROXY_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            config,
            messages: wireMessages,
            maxTokens: options?.maxTokens,
            temperature: options?.temperature,
            reasoningEffort: options?.reasoningEffort,
            jsonMode: options?.jsonMode,
            jsonSchema: supportedJsonSchema(config, options),
            tools: options?.tools,
            toolChoice: options?.toolChoice,
            tool_choice: toolChoice,
            reasoningPatch,
            ...reasoningPatch,
            ...extra,
        }),
        signal,
    });
};

/** `signal` holds the time limit, because the proxy has none of its own. */
export async function devProxyTurn(
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions | undefined,
    signal: AbortSignal,
): Promise<ChatTurnResult> {
    const response = await post(config, messages, options, signal);
    const result = await response.json() as { ok?: boolean; status?: number; body?: string; reasoning?: string; message?: string };
    if (!response.ok || !result.ok) {
        const reason = result.message || (result.body ? parseProviderErrorBody(result.body) : '');
        throw providerError(reason || `Provider request failed (${result.status || response.status}).`, { status: result.status });
    }
    let data: WireBody;
    try {
        data = result.body ? JSON.parse(result.body) : {};
    } catch (e) {
        const message = e instanceof Error ? e.message : 'Unknown JSON parsing error';
        throw new Error(`Provider proxy returned invalid JSON: ${message}. Body: ${(result.body || '').slice(0, 200)}`, { cause: e });
    }

    const answer = readWireBody(config.apiFormat, data, result.reasoning);
    const text = answer.text || '';
    const reasoning = answer.reasoning.trim();
    if (reasoning) options?.onReasoning?.(reasoning);
    reportUsage(data, options, messages);
    return {
        text,
        reasoning,
        ...readTools(config, data, text),
        ...observeFinishReason(data, options),
    };
}

const readTools = (
    config: ProviderConfig,
    data: WireBody,
    text: string,
): Pick<ChatTurnResult, 'toolCalls' | 'assistantMessage'> => {
    const message = { role: 'assistant', content: text };
    if (config.apiFormat === 'messages') {
        const { toolCalls, assistantFields } = readAnthropicToolCalls(data);
        return { toolCalls, assistantMessage: { ...message, ...assistantFields } };
    }
    if (config.apiFormat !== 'chat_completions') return { toolCalls: [], assistantMessage: message };

    const raw = data.choices?.[0]?.message?.tool_calls;
    const echoed = (raw ?? []).flatMap(call => (typeof call?.id === 'string' && typeof call.function?.name === 'string'
        ? [{
            id: call.id,
            type: 'function' as const,
            function: { name: call.function.name, arguments: call.function.arguments ?? '{}' },
        }]
        : []));
    return {
        toolCalls: readToolCalls(raw),
        assistantMessage: { ...message, ...(echoed.length > 0 ? { tool_calls: echoed } : {}) },
    };
};

/** A gateway that doesn't stream answered with one JSON body. Returns its text. */
const readWholeAnswer = async (
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions | undefined,
    response: Response,
): Promise<string> => {
    const data = await response.json().catch(() => ({}));
    if (data?.error) {
        const { message, code, status } = data.error as { message?: string; code?: unknown; status?: unknown };
        throw providerError(message || 'Provider request failed.', {
            code,
            status: typeof status === 'number' ? status : undefined,
        });
    }
    const { text, reasoning } = readWireBody(config.apiFormat, data);
    if (reasoning.trim()) options?.onReasoning?.(reasoning.trim());
    reportUsage(data, options, messages);
    observeFinishReason(data, options);
    const raw = config.apiFormat === 'messages'
        ? readAnthropicToolCalls(data).assistantFields.tool_calls
        : data?.choices?.[0]?.message?.tool_calls;
    if (Array.isArray(raw)) {
        const calls = raw.map((call: { id?: string; function?: { name?: unknown; arguments?: unknown } } | null, i: number) => ({
            id: call?.id || `call_${i}`,
            name: String(call?.function?.name || ''),
            arguments: parseStreamedToolArguments(String(call?.function?.arguments || '')),
        })).filter(call => call.name);
        if (calls.length > 0) options?.onStreamToolCalls?.(calls);
    }
    return text;
};

/** One try. `withStreamOpenRetry` at the caller tries again, and only before the first text. */
export async function* devProxyStream(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): AsyncGenerator<string, void, unknown> {
    const response = await post(config, messages, options, withStreamTimeoutSignal(options?.signal), { stream: true });
    if (!response.ok || !response.body) {
        const result = await response.json().catch(() => null);
        // Many providers don't repeat the status in their text. Without it a rate limit wouldn't be recognized.
        throw providerError(
            result?.message || `Provider stream failed (${response.status}).`,
            { status: result?.status ?? response.status },
        );
    }
    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
        const text = await readWholeAnswer(config, messages, options, response);
        if (text) yield text;
        return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = createBrowserSseParser(config.apiFormat);
    let finish: FinishReason | undefined;
    try {
        for (let ended = false; !ended;) {
            const { done, value } = await reader.read();
            ended = done;
            const batch = done ? parser.flush(options) : parser.push(decoder.decode(value, { stream: true }));
            if (batch.usagePayload) reportUsage(batch.usagePayload, options, messages);
            if (batch.finishReason) finish = batch.finishReason;
            if (batch.orphanClose) options?.onOrphanThinkClose?.();
            for (const ready of batch.readyToolCalls ?? []) options?.onStreamToolCallReady?.(ready);
            for (const reasoning of batch.reasoningDeltas) options?.onReasoning?.(reasoning);
            for (const text of batch.textDeltas) yield text;
            if (batch.error) throw batch.error;
        }
        reportFinishReason(finish ?? 'unknown', options);
    } finally {
        reader.releaseLock();
    }
}
