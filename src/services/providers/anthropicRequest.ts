/**
 * The Anthropic `messages` request as this renderer sends it, and the parts of
 * the answer the other wire formats do not have. The rules are the shared
 * policy's (shared/claudeRequestPolicy.cjs, shared/anthropicMessages.cjs); this
 * module only applies them to a ProviderConfig. GenericProviderService owns the
 * call itself.
 */

import type { ProviderConfig, WireAuditEntry } from '../../types/provider';
import type { ChatMessage, ChatRequestOptions, ChatTurnResult } from './GenericProviderService';
import { anthropicConversation, anthropicToolCalls } from '../../../shared/anthropicMessages.cjs';
import {
    anthropicCachedSystem,
    anthropicThinkingFields,
    canForceToolCall,
    MIN_EFFECTIVE_THINKING_TOKENS,
} from '../../../shared/claudeRequestPolicy.cjs';
import { applyAnthropicCacheBreakpoints, resolveCacheTargets } from './cachePolicyCore';
import { joinSystemMessages } from './providerRequestMappers';

type ThinkingFields = ReturnType<typeof anthropicThinkingFields>;

const conversationFor = (config: ProviderConfig, messages: ChatMessage[], options?: ChatRequestOptions) =>
    anthropicConversation({
        messages,
        tools: options?.tools,
        toolChoice: options?.toolChoice,
        canForceTool: canForceToolCall(config.selectedModel || '', config.name, config.thinkingCapable),
    });

const thinkingFieldsFor = (
    config: ProviderConfig,
    options: ChatRequestOptions | undefined,
    maxTokens: number,
    toolContinuation: boolean,
): ThinkingFields => anthropicThinkingFields({
    modelId: config.selectedModel || '',
    displayName: config.name,
    capabilityOverride: config.thinkingCapable,
    maxTokens,
    temperature: options?.temperature,
    jsonMode: options?.jsonMode,
    reasoningEffort: options?.reasoningEffort,
    toolContinuation,
});

/** What the run log says about the request's thinking: the settings that were
 *  sent, or why none were. */
function thinkingAudit(
    config: ProviderConfig,
    options: ChatRequestOptions | undefined,
    maxTokens: number,
    toolContinuation: boolean,
    fields: ThinkingFields,
): WireAuditEntry {
    const effort = options?.reasoningEffort ?? 'auto';
    const applied = Boolean(fields.thinking);
    const sentEffort = fields.output_config ? `, output_config.effort=${fields.output_config.effort}` : '';
    let reason: string;
    if (fields.thinking?.type === 'enabled') {
        reason = `thinking budget_tokens=${fields.thinking.budget_tokens} (effort ${effort})`;
    } else if (applied) {
        reason = `adaptive thinking${sentEffort} (effort ${effort})`;
    } else {
        reason = `no thinking block: ${config.thinkingCapable === false ? 'thinkingCapable override = off'
            : options?.jsonMode ? 'jsonMode excludes thinking'
                : effort === 'off' ? 'effort = off'
                    : maxTokens <= MIN_EFFECTIVE_THINKING_TOKENS ? 'maxTokens below the 1024 thinking floor'
                        : toolContinuation ? 'this model needs its earlier thinking back to think between tool calls'
                            : 'model id not recognized as thinking-capable (set the override in Settings)'}${sentEffort}`;
    }
    return { route: applied ? 'anthropic-thinking' : 'none', effort, applied, reason };
}

/** The audit line for the transports that build the body out of process. */
export function anthropicWireAudit(config: ProviderConfig, messages: ChatMessage[], options?: ChatRequestOptions): WireAuditEntry {
    const maxTokens = options?.maxTokens ?? 4096;
    const { toolContinuation } = conversationFor(config, messages, options);
    return thinkingAudit(config, options, maxTokens, toolContinuation, thinkingFieldsFor(config, options, maxTokens, toolContinuation));
}

/** The complete `/v1/messages` body, plus its audit line. */
export function buildAnthropicRequest(
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions | undefined,
    maxTokens: number,
): { body: Record<string, unknown>; audit: WireAuditEntry } {
    const systemText = joinSystemMessages(messages);
    const conversation = conversationFor(config, messages, options);
    // Tools go in before the cache policy runs: the last definition is one of
    // its breakpoints (system + last tool + trailing message).
    const body = applyAnthropicCacheBreakpoints(
        {
            model: config.selectedModel,
            max_tokens: maxTokens,
            ...conversation.fields,
            ...(systemText ? { system: anthropicCachedSystem(systemText) } : {}),
        },
        resolveCacheTargets({ apiFormat: 'messages', modelId: config.selectedModel, baseUrl: config.baseUrl }),
    );
    const fields = thinkingFieldsFor(config, options, maxTokens, conversation.toolContinuation);
    return {
        // JSON.stringify leaves the undefined fields out of the request.
        body: { ...body, ...fields },
        audit: thinkingAudit(config, options, maxTokens, conversation.toolContinuation, fields),
    };
}

/** The tool calls of an Anthropic response body: parsed for the tool loop, and
 *  OpenAI-shaped for the assistant row that goes back into the history. */
export function readAnthropicToolCalls(data: unknown): {
    toolCalls: ChatTurnResult['toolCalls'];
    assistantFields: Pick<ChatMessage, 'tool_calls'>;
} {
    const raw = anthropicToolCalls((data as { content?: unknown } | null | undefined)?.content);
    return {
        toolCalls: raw.map(call => ({
            id: call.id,
            name: call.function.name,
            arguments: JSON.parse(call.function.arguments) as Record<string, unknown>,
        })),
        assistantFields: raw.length > 0 ? { tool_calls: raw } : {},
    };
}
