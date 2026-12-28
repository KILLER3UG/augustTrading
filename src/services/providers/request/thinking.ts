/** How a request asks the model to think. The rules per provider are in reasoningControls. */

import type { ProviderConfig, WireAuditEntry } from '../../../types/provider';
import { geminiThinkingParams } from '../../../../shared/providerRequestPolicy.cjs';
import { REASONING_CHANNEL_PROMPT } from '../../../constants/prompts/chatPrompts';
import { anthropicWireAudit } from '../anthropicRequest';
import { buildReasoningPatch } from '../reasoningControls';
import type { ChatMessage, ChatRequestOptions } from './types';

/** Gemini's setting, or null for none, and the entry that says which. */
export const googleThinking = (config: ProviderConfig, options: ChatRequestOptions | undefined, maxTokens: number | undefined) => {
    const effort = options?.reasoningEffort ?? 'auto';
    const thinking = geminiThinkingParams(options?.jsonMode, config.selectedModel || '', options?.reasoningEffort, maxTokens);
    let reason = 'google generateContent: no thinkingConfig for this model';
    if (thinking) reason = `thinkingConfig.thinkingBudget=${thinking.thinkingBudget}`;
    else if (options?.jsonMode) reason = 'google generateContent: JSON mode sends no thinkingConfig';
    else if (effort === 'off') reason = 'google generateContent: effort=off suppresses thinkingConfig';
    const audit: WireAuditEntry = { route: thinking ? 'gemini-thinking' : 'none', effort, applied: Boolean(thinking), reason };
    return { thinking, audit };
};

/** The fields for the thinking level. Undefined when it is left to the provider. */
export const reasoningPatchFor = (
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
): Record<string, unknown> | undefined => {
    if (config.apiFormat === 'messages') {
        options?.onWireAudit?.(anthropicWireAudit(config, messages, options));
        return undefined;
    }
    if (config.apiFormat === 'google') {
        options?.onWireAudit?.(googleThinking(config, options, options?.maxTokens ?? 4096).audit);
        return undefined;
    }
    if (!options?.reasoningEffort || options.reasoningEffort === 'auto') return undefined;
    const { patch, audit } = buildReasoningPatch(config, options.reasoningEffort);
    options?.onWireAudit?.(audit);
    return Object.keys(patch).length > 0 ? patch : undefined;
};

/**
 * Some gateways send no thinking when a long prompt goes straight to tool calls. This separate message at the start
 * asks for it.
 */
export const reasoningPreambleMessages = (
    config: Pick<ProviderConfig, 'id' | 'baseUrl' | 'apiFormat' | 'selectedModel'>,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
): ChatMessage[] => {
    if (config.apiFormat !== 'chat_completions' || !options?.tools?.length) return messages;
    const { audit } = buildReasoningPatch(config, options.reasoningEffort ?? 'auto');
    if (audit.route !== 'custom-effort' || !audit.applied) return messages;
    if (messages[0]?.role === 'system' && messages[0].content === REASONING_CHANNEL_PROMPT) return messages;
    return [{ role: 'system', content: REASONING_CHANNEL_PROMPT }, ...messages];
};
