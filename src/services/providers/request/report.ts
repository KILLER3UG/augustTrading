/** Tells the caller how many tokens a call used and why the model stopped. */

import { extractFinishReason, recordFinishReason, truncatesOutput, type FinishReason } from '../../../utils/finishReason';
import { observePromptRatio } from '../../../utils/tokenEstimate';
import { extractTokenUsage, type TokenUsage } from '../../../utils/tokenUsage';
import type { ChatMessage, ChatRequestOptions } from './types';

/** With a listener each run counts only its own calls. Without one, the call goes into the shared count. */
export function reportFinishReason(reason: FinishReason, options?: ChatRequestOptions): void {
    if (options?.onFinishReason) options.onFinishReason(reason);
    else recordFinishReason(reason);
}

/** Read the reason from an answer of any format, and report it. */
export function observeFinishReason(
    data: unknown,
    options?: ChatRequestOptions,
): { finishReason: FinishReason; truncated: boolean } {
    const finishReason = extractFinishReason(data) ?? 'unknown';
    reportFinishReason(finishReason, options);
    return { finishReason, truncated: truncatesOutput(finishReason) };
}

/** Characters in the request. An image counts as 1,500 and tool calls as 200, both guesses on the high side. */
const requestLength = (messages: ChatMessage[]): number => messages.reduce((sum, { content, tool_calls }) => {
    const text = typeof content === 'string'
        ? content.length
        : (content ?? []).reduce((chars, part) => chars + (part.type === 'text' ? part.text.length : 1500), 0);
    return sum + text + (tool_calls ? 200 : 0);
}, 0);

const passOn = (usage: TokenUsage, options?: ChatRequestOptions, messages?: ChatMessage[]): void => {
    options?.onUsage?.(usage);
    // Compares the estimate of the tokens with what the provider counted, so that the next estimate is better.
    if (messages?.length && usage.promptTokens > 0) observePromptRatio(usage.promptTokens, requestLength(messages));
};

/** From an answer, or a piece of one. */
export function reportUsage(data: unknown, options?: ChatRequestOptions, messages?: ChatMessage[]): void {
    const usage = extractTokenUsage(data);
    if (usage) passOn(usage, options, messages);
}

/** From the desktop app, which has already read the usage. */
export function reportDesktopUsage(usage: TokenUsage | undefined, options?: ChatRequestOptions, messages?: ChatMessage[]): void {
    if (!usage) return;
    // A missing number would turn the total into NaN, and then the cost limit would never stop a run.
    const promptTokens = Number(usage.promptTokens);
    const completionTokens = Number(usage.completionTokens);
    if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) return;
    const total = Number(usage.totalTokens);
    passOn({
        promptTokens,
        completionTokens,
        totalTokens: Number.isFinite(total) ? total : promptTokens + completionTokens,
    }, options, messages);
}
