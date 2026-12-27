/**
 * Messages for provider errors, and the loops that try again. Which errors are worth another try is decided in
 * `retryPolicyCore.ts`.
 */

import { isRecord } from './isRecord';
import {
    RetryAttemptInfo,
    classifyTransientProviderError,
    computeRetryDelayMs,
    transientErrorLabel,
} from './retryPolicyCore';

// The trader names the providers, so this is any text.
export type ProviderName = string;

interface ParsedAPIError {
    type: 'rate_limit' | 'quota_exceeded' | 'invalid_key' | 'network' | 'timeout' | 'server' | 'unknown';
    message: string;
    retryAfterSeconds?: number;
    provider: ProviderName;
}

/** Only the message for the trader. Don't decide about another try from it. */
export const parseAPIError = (error: unknown, provider: ProviderName): ParsedAPIError => {
    const err = isRecord(error) ? error : {};
    const response = isRecord(err.response) ? err.response : {};
    const errorMessage = typeof err.message === 'string' ? err.message.toLowerCase() : '';
    // Some gateways send the status as text.
    const errorStatus = Number(err.status || response.status);

    if (errorStatus === 429 || errorMessage.includes('rate limit') || errorMessage.includes('too many requests')) {
        // Without a readable `Retry-After`, a short wait.
        const headers = err.headers;
        const headerRaw = !isRecord(headers) ? undefined
            : typeof headers.get === 'function' ? (headers as { get(name: string): unknown }).get('retry-after')
            : headers['retry-after'];
        const headerParsed = parseInt(String(headerRaw), 10);
        const retryAfterSeconds = Number.isFinite(headerParsed) && headerParsed >= 0 ? headerParsed : 1;
        return {
            type: 'rate_limit',
            message: `${provider} rate limit reached. Retrying in ${retryAfterSeconds}s...`,
            retryAfterSeconds,
            provider
        };
    }

    if (errorStatus === 403 || errorMessage.includes('quota') || errorMessage.includes('billing') || errorMessage.includes('exceeded')) {
        return {
            type: 'quota_exceeded',
            message: `${provider} quota exceeded. Try switching to another AI provider in Settings.`,
            provider
        };
    }

    if (errorStatus === 401 || errorMessage.includes('api key') || errorMessage.includes('unauthorized') || errorMessage.includes('authentication')) {
        return {
            type: 'invalid_key',
            message: `${provider} API key is invalid or expired. Check your API key in Settings → Providers.`,
            provider
        };
    }

    // A request that used up its whole time isn't tried again, so this must not count as a network error.
    if (
        err.name === 'TimeoutError'
        || errorMessage.includes('timed out')
        || errorMessage.includes('timeout')
        || errorMessage.includes('the operation was aborted')
    ) {
        return {
            type: 'timeout',
            message: `${provider} request timed out. The provider may be overloaded — try again shortly.`,
            provider
        };
    }

    if (
        errorMessage.includes('network')
        || errorMessage.includes('fetch')
        || errorMessage.includes('econnrefused')
        || errorMessage.includes('enotfound')
        || errorMessage.includes('failed to connect')
        || errorMessage.includes('certificate')
        || errorMessage.includes('tls')
    ) {
        return {
            type: 'network',
            message: `Network error connecting to ${provider}. Check your internet connection.`,
            provider
        };
    }

    if (errorStatus >= 500) {
        return {
            type: 'server',
            message: `${provider} server error. The service may be temporarily unavailable.`,
            provider
        };
    }

    // The raw text may hold addresses, the request or parts of the answer.
    return {
        type: 'unknown',
        message: `${provider} request failed. Check the provider settings and try again.`,
        provider
    };
};

/** Ends early when the signal is aborted. */
const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
            return;
        }

        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('The operation was aborted.', 'AbortError'));
        };

        const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);

        signal?.addEventListener('abort', onAbort, { once: true });
    });
};

/**
 * Tries a request again after a rate limit, a server fault or a lost connection. Other errors are thrown at once, and a
 * stop ends the wait. `maxAttempts` includes the first try. `onRetryAttempt` runs before each wait, so that the chat
 * can show the progress.
 */
export const withRetry = async <T>(
    fn: () => Promise<T>,
    provider: ProviderName,
    maxAttempts: number = 4,
    signal?: AbortSignal,
    onRetryAttempt?: (info: RetryAttemptInfo) => void
): Promise<T> => {
    let lastError: unknown = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted) {
            throw new DOMException('The operation was aborted.', 'AbortError');
        }

        try {
            return await fn();
        } catch (error) {
            lastError = error;

            if (signal?.aborted) {
                throw new DOMException('The operation was aborted.', 'AbortError');
            }

            const classified = classifyTransientProviderError(error);
            if (!classified.retryable || attempt === maxAttempts - 1) {
                throw error;
            }

            const delay = computeRetryDelayMs({
                attempt: attempt + 1,
                retryAfterMs: classified.retryAfterMs,
            });
            onRetryAttempt?.({
                attempt: attempt + 1,
                maxRetries: maxAttempts - 1,
                delayMs: delay,
                reason: transientErrorLabel(error, classified.kind),
            });
            console.warn(
                `[${provider}] Attempt ${attempt + 1}/${maxAttempts} failed (${classified.kind}): ` +
                `retrying in ${Math.round(delay / 100) / 10}s...`
            );

            await abortableSleep(delay, signal);
        }
    }

    throw lastError;
};

/**
 * Tries again when a stream fails before its first text. After that the error is passed on, because a second answer
 * would be written below the first.
 */
export async function* withStreamOpenRetry<T>(
    makeStream: () => AsyncGenerator<T, void, unknown>,
    provider: ProviderName,
    maxAttempts: number,
    signal: AbortSignal | undefined,
    onRetryAttempt?: (info: RetryAttemptInfo) => void
): AsyncGenerator<T, void, unknown> {
    let retries = 0;
    for (;;) {
        let painted = false;
        try {
            for await (const delta of makeStream()) {
                painted = true;
                yield delta;
            }
            return;
        } catch (error) {
            if (painted) throw error;
            if (signal?.aborted) {
                throw new DOMException('The operation was aborted.', 'AbortError');
            }
            const classified = classifyTransientProviderError(error);
            retries += 1;
            if (!classified.retryable || retries > maxAttempts - 1) throw error;

            const delay = computeRetryDelayMs({
                attempt: retries,
                retryAfterMs: classified.retryAfterMs,
            });
            onRetryAttempt?.({
                attempt: retries,
                maxRetries: maxAttempts - 1,
                delayMs: delay,
                reason: transientErrorLabel(error, classified.kind),
            });
            console.warn(
                `[${provider}] Stream open failed (${classified.kind}), retry ` +
                `${retries}/${maxAttempts - 1} in ${Math.round(delay / 100) / 10}s...`
            );
            await abortableSleep(delay, signal);
        }
    }
}
