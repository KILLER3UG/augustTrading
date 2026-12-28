/** The `chat_completions` format, which OpenAI and most other providers use, straight from this page. */

import OpenAI from 'openai';
import type { ProviderConfig } from '../../../types/provider';
import { dropUnsupportedClaudeParams } from '../../../../shared/claudeRequestPolicy.cjs';
import {
    extractReasoningFields,
    mergeReasoningParts,
    requestReasoningSideChannel,
} from '../../../../shared/reasoningFields.cjs';
import { normalizeFinishReason, type FinishReason } from '../../../utils/finishReason';
import { createThinkingStreamGate } from '../../../utils/thinkingSplit';
import { applyGatewayChatCompletionsCache, resolveCacheTargets } from '../cachePolicyCore';
import type { WireChatChoice, WireChatMessage } from '../providerWireShapes';
import { applyReasoningToChatParams } from '../reasoningControls';
import { firstAccepted, jsonResponseFormat, requestSteps, streamSteps } from './fallbacks';
import { normalizeBaseUrl, resolveEffectiveMaxTokens, withStreamTimeoutSignal, withTimeoutSignal } from './limits';
import { deltaReasoning, deltaVisibleText, readToolCalls, readWireBody, splitChatContent } from './readAnswer';
import { observeFinishReason, reportFinishReason, reportUsage } from './report';
import { StreamToolCallBuffer } from './streamToolCalls';
import { reasoningPreambleMessages } from './thinking';
import type { ChatMessage, ChatRequestOptions, ChatTurnResult } from './types';

type Completions = OpenAI.Chat.Completions.ChatCompletion;
type CompletionChunks = AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;

const createClient = (config: ProviderConfig): OpenAI => new OpenAI({
    apiKey: config.apiKey?.trim() || 'not-needed',
    baseURL: normalizeBaseUrl(config.baseUrl),
    dangerouslyAllowBrowser: true,
    // The library must not retry by itself, or each of our tries would become several.
    maxRetries: 0,
});

const buildParams = (
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions | undefined,
    streamFields: Record<string, unknown> = {},
): Record<string, unknown> => {
    const cacheTargets = resolveCacheTargets({
        apiFormat: config.apiFormat,
        modelId: config.selectedModel,
        baseUrl: config.baseUrl,
    });
    const responseFormat = jsonResponseFormat(config, options);
    const params: Record<string, unknown> = {
        model: config.selectedModel,
        messages: applyGatewayChatCompletionsCache(reasoningPreambleMessages(config, messages, options), cacheTargets),
        max_tokens: resolveEffectiveMaxTokens(config, options?.maxTokens),
        temperature: options?.temperature ?? 0.7,
        ...streamFields,
        ...(responseFormat ? { response_format: responseFormat } : {}),
        ...(options?.tools?.length ? { tools: options.tools, tool_choice: options.toolChoice ?? 'auto' } : {}),
    };
    requestReasoningSideChannel(config, params, options?.reasoningEffort);
    applyReasoningToChatParams(config, params, options);
    dropUnsupportedClaudeParams(params);
    return params;
};

export async function chatCompletionsTurn(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): Promise<ChatTurnResult> {
    const client = createClient(config);
    const response = await firstAccepted(requestSteps(buildParams(config, messages, options), options), params =>
        client.chat.completions.create(
            params as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
            { signal: withTimeoutSignal(options?.signal) },
        ) as Promise<Completions>);

    const message = response.choices[0]?.message as WireChatMessage | undefined;
    const { text, reasoning: inContent } = splitChatContent(message?.content);
    const reasoning = mergeReasoningParts([extractReasoningFields(message ?? {}), inContent], '\n').trim();
    if (!text && !reasoning && !message?.tool_calls?.length && options?.jsonMode) {
        return chatCompletionsTurn(config, messages, { ...options, jsonMode: false, jsonSchema: undefined });
    }
    if (reasoning) options?.onReasoning?.(reasoning);
    reportUsage(response, options, messages);
    return {
        text,
        reasoning,
        toolCalls: readToolCalls(message?.tool_calls),
        assistantMessage: {
            role: 'assistant',
            content: text,
            // Exactly as they came, because the provider gets them back.
            ...(message?.tool_calls?.length ? { tool_calls: message.tool_calls as ChatMessage['tool_calls'] } : {}),
        },
        ...observeFinishReason(response, options),
    };
}

export async function* chatCompletionsStream(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): AsyncGenerator<string, void, unknown> {
    const client = createClient(config);
    const params = buildParams(config, messages, options, { stream: true, stream_options: { include_usage: true } });
    const stream = await firstAccepted(streamSteps(params, options), candidate =>
        client.chat.completions.create(
            candidate as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
            { signal: withStreamTimeoutSignal(options?.signal) },
        ) as unknown as Promise<CompletionChunks>);

    const gate = createThinkingStreamGate();
    const toolBuf = new StreamToolCallBuffer();
    const takeVisible = (rawText: string): string => {
        const gated = gate.push(rawText);
        if (gated.orphanClose) options?.onOrphanThinkClose?.();
        if (gated.thinking.length > 0) options?.onReasoning?.(gated.thinking);
        return gated.visible;
    };
    // Only the last piece says why the model stopped. A stream that breaks off never does.
    let finish: FinishReason | undefined;
    for await (const chunk of stream) {
        reportUsage(chunk, options, messages);
        const choice = chunk.choices?.[0] as WireChatChoice | undefined;
        if (choice?.finish_reason) finish = normalizeFinishReason(choice.finish_reason);
        const delta = choice?.delta;
        const bufferedMessage = choice?.message;
        let rawText: string;
        if (bufferedMessage && !delta) {
            // This gateway doesn't stream and sent the whole message as one piece.
            const buffered = readWireBody('chat_completions', chunk);
            if (buffered.reasoning) options?.onReasoning?.(buffered.reasoning);
            toolBuf.push({ tool_calls: bufferedMessage.tool_calls });
            rawText = buffered.text;
        } else {
            for (const ready of toolBuf.push(delta)) options?.onStreamToolCallReady?.(ready);
            const reasoning = deltaReasoning(delta);
            if (reasoning.length > 0) options?.onReasoning?.(reasoning);
            rawText = deltaVisibleText(delta);
        }
        const visible = takeVisible(rawText);
        if (visible) yield visible;
    }
    const flushed = gate.flush();
    if (flushed.thinking.length > 0) options?.onReasoning?.(flushed.thinking);
    if (flushed.visible) yield flushed.visible;
    toolBuf.finish(options);
    reportFinishReason(finish ?? 'unknown', options);
}
