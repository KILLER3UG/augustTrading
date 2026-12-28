/**
 * Sends a request the way that works here: through the desktop app, through the dev server, or straight to the
 * provider. Every way gets the same tries, the same count of failures and the same messages for the trader.
 */

import type { ProviderConfig } from '../../../types/provider';
import { withRetry, withStreamOpenRetry, type ProviderName } from '../../../utils/apiErrorUtils';
import { truncatesOutput, type FinishReason } from '../../../utils/finishReason';
import { assertValidProviderUrl } from '../../../utils/providerUrlValidation';
// Must load before the first request: it registers the check that `reasoningControls` uses.
import '../../learning/harnessLessons';
import { recordProviderError, recordProviderSuccess } from '../../infrastructure/ProviderHealthService';
import { retryAttemptsForPolicy } from '../catalog/providerFields';
import { chatCompletionsStream, chatCompletionsTurn } from './chatCompletions';
import { contextRecoveryMessages } from './contextRecovery';
import { assertDesktopChatLoaded, desktopStream, desktopTurn, desktopWithChat } from './desktop';
import { devProxyStream, devProxyTurn, usesDevProxy } from './devProxy';
import { isAbortError, toFriendlyProviderError } from './errors';
import { withOutputRoom, withStreamTimeoutSignal, withTimeoutSignal } from './limits';
import { messagesTurn, textCallFor } from './otherFormats';
import { reasoningPreambleMessages } from './thinking';
import type { ChatMessage, ChatRequestOptions, ChatTurnResult } from './types';

type TextStream = AsyncGenerator<string, void, unknown>;

const prepare = (config: ProviderConfig, options?: ChatRequestOptions) => {
    assertValidProviderUrl(config.baseUrl);
    return {
        config: { ...config, apiKey: config.apiKey?.trim() || 'not-needed' },
        options: withOutputRoom(config, options),
    };
};

/** A stop by the trader is no failure of the provider. */
const recordFailure = (config: ProviderConfig, error: unknown): void => {
    if (!isAbortError(error)) recordProviderError(config.id, error);
};

const retrySettings = (config: ProviderConfig, options?: ChatRequestOptions) => [
    (config.name as ProviderName) || 'Provider',
    retryAttemptsForPolicy(config.retryPolicy),
    options?.signal,
    options?.onRetryAttempt,
] as const;

const callWithRetries = async <T>(
    config: ProviderConfig,
    options: ChatRequestOptions | undefined,
    call: () => Promise<T>,
): Promise<T> => {
    const startedAt = Date.now();
    try {
        const result = await withRetry(call, ...retrySettings(config, options));
        recordProviderSuccess(config.id, Date.now() - startedAt);
        return result;
    } catch (error) {
        recordFailure(config, error);
        throw toFriendlyProviderError(error, `${config.name} · ${config.selectedModel}`);
    }
};

/** Once more with a shorter chat, when the provider said that it was too long. */
const withContextRecovery = async <T>(
    config: ProviderConfig,
    messages: ChatMessage[],
    options: ChatRequestOptions | undefined,
    send: (messages: ChatMessage[]) => Promise<T>,
): Promise<T> => {
    try {
        return await send(messages);
    } catch (error) {
        const shorter = contextRecoveryMessages(config, messages, options, error);
        if (!shorter) throw error;
        return send(shorter);
    }
};

const sendForText = (callerConfig: ProviderConfig, messages: ChatMessage[], callerOptions?: ChatRequestOptions): Promise<string> => {
    const { config, options } = prepare(callerConfig, callerOptions);
    return callWithRetries(config, options, async () => {
        assertDesktopChatLoaded();
        const desktop = desktopWithChat();
        if (desktop) return (await desktopTurn(desktop, config, messages, options)).text;
        if (usesDevProxy(config)) {
            return (await devProxyTurn(config, messages, options, withTimeoutSignal(options?.signal))).text;
        }
        return textCallFor(config.apiFormat)(config, reasoningPreambleMessages(config, messages, options), options);
    });
};

/** `responses` and `google` give only text here. */
const textAsTurn = async (config: ProviderConfig, messages: ChatMessage[], options?: ChatRequestOptions): Promise<ChatTurnResult> => {
    let finishReason: FinishReason = 'unknown';
    const text = await textCallFor(config.apiFormat)(config, messages, {
        ...options,
        onFinishReason: (reason) => {
            finishReason = reason;
            options?.onFinishReason?.(reason);
        },
    });
    return {
        text,
        reasoning: '',
        toolCalls: [],
        finishReason,
        truncated: truncatesOutput(finishReason),
        assistantMessage: { role: 'assistant', content: text },
    };
};

const sendForTurn = (callerConfig: ProviderConfig, messages: ChatMessage[], callerOptions?: ChatRequestOptions): Promise<ChatTurnResult> => {
    const { config, options } = prepare(callerConfig, callerOptions);
    return callWithRetries(config, options, async () => {
        const desktop = desktopWithChat();
        if (desktop) return desktopTurn(desktop, config, messages, options);
        if (usesDevProxy(config)) return devProxyTurn(config, messages, options, withStreamTimeoutSignal(options?.signal));
        if (config.apiFormat === 'chat_completions') return chatCompletionsTurn(config, messages, options);
        if (config.apiFormat === 'messages') return messagesTurn(config, messages, options);
        return textAsTurn(config, messages, options);
    });
};

/** The answer as text. */
export const sendChatRequest = async (
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
): Promise<string> => withContextRecovery(config, messages, options, msgs => sendForText(config, msgs, options));

/** One turn that can call tools, for `chat_completions` and `messages`. The other formats return only text. */
export const sendChatTurn = async (
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions,
): Promise<ChatTurnResult> => withContextRecovery(config, messages, options, msgs => sendForTurn(config, msgs, options));

/** Tries again when a stream fails before its first text. `makeStream` runs for each try, with the full time. */
const streamWithRetries = (config: ProviderConfig, options: ChatRequestOptions | undefined, makeStream: () => TextStream): TextStream =>
    withStreamOpenRetry(makeStream, ...retrySettings(config, options));

/** The desktop app counts its own failures. */
async function* countedStream(config: ProviderConfig, options: ChatRequestOptions | undefined, makeStream: () => TextStream): TextStream {
    const startedAt = Date.now();
    try {
        yield* streamWithRetries(config, options, makeStream);
        recordProviderSuccess(config.id, Date.now() - startedAt);
    } catch (error) {
        recordFailure(config, error);
        throw error;
    }
}

/** For what can't be streamed: the whole answer at once, with its tool calls. */
const wholeAnswer = async (config: ProviderConfig, messages: ChatMessage[], options?: ChatRequestOptions): Promise<string> => {
    const turn = await sendForTurn(config, messages, options);
    if (turn.toolCalls.length > 0) options?.onStreamToolCalls?.(turn.toolCalls);
    return turn.text;
};

async function* streamOnce(callerConfig: ProviderConfig, messages: ChatMessage[], callerOptions?: ChatRequestOptions): TextStream {
    const { config, options } = prepare(callerConfig, callerOptions);
    const isChatCompletions = config.apiFormat === 'chat_completions';
    try {
        const desktop = desktopWithChat();
        if (desktop) {
            // Its stream can't ask for JSON, and older versions have none.
            if (desktop.onProviderChunk && !options?.jsonMode) {
                yield* streamWithRetries(config, options, () => desktopStream(desktop, config, messages, options));
            } else {
                yield await sendForText(config, messages, options);
            }
        } else if (usesDevProxy(config) && (isChatCompletions || !options?.jsonMode)) {
            yield* countedStream(config, options, () => devProxyStream(config, messages, options));
        } else if (!usesDevProxy(config) && isChatCompletions) {
            yield* countedStream(config, options, () => chatCompletionsStream(config, messages, options));
        } else {
            yield await wholeAnswer(config, messages, options);
        }
    } catch (error) {
        throw toFriendlyProviderError(error, config.name);
    }
}

/**
 * A stream from any provider. In a browser only `chat_completions` streams. The other formats give the whole answer at
 * once.
 */
export async function* streamChatRequest(
    config: ProviderConfig,
    messages: ChatMessage[],
    options?: ChatRequestOptions
): TextStream {
    let yielded = false;
    try {
        for await (const delta of streamOnce(config, messages, options)) {
            yielded = true;
            yield delta;
        }
    } catch (error) {
        // A second answer would be written below the first.
        if (yielded) throw error;
        const shorter = contextRecoveryMessages(config, messages, options, error);
        if (!shorter) throw error;
        yield* streamOnce(config, shorter, options);
    }
}
