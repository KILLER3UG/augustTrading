/** The formats of Anthropic, OpenAI Responses and Google, straight from this page. None of them streams here. */

import type { ProviderConfig } from '../../../types/provider';
import { ANTHROPIC_API_VERSION } from '../../../../shared/providerRequestPolicy.cjs';
import { chatMessagesToGemini, googleGenerateUrl, parseGeminiResponse } from '../../../utils/googleGeminiFormat';
import { buildAnthropicRequest, readAnthropicToolCalls } from '../anthropicRequest';
import { localCliWebFallbackTransport } from '../localCliProvider';
import { joinSystemMessages, toResponsesInput } from '../providerRequestMappers';
import { buildReasoningPatch } from '../reasoningControls';
import { chatCompletionsTurn } from './chatCompletions';
import { failedResponseError } from './errors';
import { normalizeBaseUrl, resolveEffectiveMaxTokens, withTimeoutSignal } from './limits';
import { extractMessagesThinking, extractResponsesReasoning } from './readAnswer';
import { observeFinishReason, reportUsage } from './report';
import { googleThinking } from './thinking';
import type { ChatMessage, ChatRequestOptions, ChatTurnResult } from './types';

const postJson = async (
    config: ProviderConfig,
    url: string,
    headers: Record<string, string>,
    body: unknown,
    options?: ChatRequestOptions,
) => {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: withTimeoutSignal(options?.signal),
    });
    if (!response.ok) throw await failedResponseError(config, response);
    return response.json();
};

export async function messagesTurn(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): Promise<ChatTurnResult> {
    const { body, audit } = buildAnthropicRequest(config, messages, options, resolveEffectiveMaxTokens(config, options?.maxTokens));
    options?.onWireAudit?.(audit);
    const data = await postJson(config, `${normalizeBaseUrl(config.baseUrl)}/messages`, {
        'x-api-key': config.apiKey,
        'anthropic-version': ANTHROPIC_API_VERSION,
        'anthropic-dangerous-direct-browser-access': 'true',
    }, body, options);

    const reasoning = extractMessagesThinking(data.content);
    if (reasoning) options?.onReasoning?.(reasoning);
    reportUsage(data, options, messages);
    const finish = observeFinishReason(data, options);
    const text: string = Array.isArray(data.content)
        ? data.content
            .filter((block: { type?: unknown }) => block.type === 'text')
            .map((block: { text?: unknown }) => block.text)
            .join('\n')
        : data.text || JSON.stringify(data);
    const { toolCalls, assistantFields } = readAnthropicToolCalls(data);
    return {
        text,
        reasoning,
        toolCalls,
        assistantMessage: { role: 'assistant', content: text, ...assistantFields },
        ...finish,
    };
}

async function responsesCall(config: ProviderConfig, messages: ChatMessage[], options?: ChatRequestOptions): Promise<string> {
    const instructions = joinSystemMessages(messages) || undefined;
    const { patch, audit } = buildReasoningPatch(config, options?.reasoningEffort ?? 'auto');
    options?.onWireAudit?.(audit);
    const data = await postJson(config, `${normalizeBaseUrl(config.baseUrl)}/responses`, {
        'Authorization': `Bearer ${config.apiKey}`,
    }, {
        model: config.selectedModel,
        input: toResponsesInput(messages),
        ...(instructions ? { instructions } : {}),
        max_output_tokens: resolveEffectiveMaxTokens(config, options?.maxTokens),
        ...(patch.reasoning ? {} : { temperature: options?.temperature ?? 0.7 }),
        ...patch,
    }, options);

    const reasoning = extractResponsesReasoning(data.output);
    if (reasoning) options?.onReasoning?.(reasoning);
    reportUsage(data, options, messages);
    observeFinishReason(data, options);
    const texts: string[] = [];
    for (const item of Array.isArray(data.output) ? data.output : []) {
        if (item.type !== 'message' || !item.content) continue;
        for (const block of item.content) {
            if (block.type === 'output_text') texts.push(block.text);
        }
    }
    if (texts.length > 0) return texts.join('\n');
    return data.output_text || JSON.stringify(data);
}

async function googleCall(config: ProviderConfig, messages: ChatMessage[], options?: ChatRequestOptions): Promise<string> {
    const key = (config.apiKey || '').trim();
    const { thinking, audit } = googleThinking(config, options, options?.maxTokens);
    options?.onWireAudit?.(audit);
    const body = chatMessagesToGemini(messages, {
        maxTokens: options?.maxTokens,
        temperature: options?.temperature,
        jsonMode: options?.jsonMode,
        model: config.selectedModel,
        reasoningEffort: options?.reasoningEffort,
    });
    if (thinking) body.generationConfig.thinkingConfig = thinking;
    else delete body.generationConfig.thinkingConfig;
    const url = googleGenerateUrl(normalizeBaseUrl(config.baseUrl), config.selectedModel, key, false);
    const data = await postJson(config, url, { 'x-goog-api-key': key }, body, options);

    const parsed = parseGeminiResponse(data);
    if (parsed.reasoning) options?.onReasoning?.(parsed.reasoning);
    reportUsage(data, options, messages);
    observeFinishReason(data, options);
    return parsed.text;
}

type TextCall = (config: ProviderConfig, messages: ChatMessage[], options?: ChatRequestOptions) => Promise<string>;

/** Which function handles each format. A new format is added here. */
const TEXT_CALLS: Record<ProviderConfig['apiFormat'], TextCall> = {
    chat_completions: async (config, messages, options) => (await chatCompletionsTurn(config, messages, options)).text,
    messages: async (config, messages, options) => (await messagesTurn(config, messages, options)).text,
    responses: responsesCall,
    google: googleCall,
    local_cli: config => localCliWebFallbackTransport(config),
};

export const textCallFor = (format: ProviderConfig['apiFormat']): TextCall => {
    const call = (TEXT_CALLS as Record<string, TextCall | undefined>)[format];
    // An empty answer would look like a model with nothing to say.
    if (!call) throw new Error(`Unknown API format: ${format}`);
    return call;
};
