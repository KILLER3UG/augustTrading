/** Time and token limits of a request, and the provider's address. */

import type { ProviderConfig } from '../../../types/provider';
import { claudeOutputCeiling } from '../../../../shared/claudeRequestPolicy.cjs';
import { PROVIDER_REQUEST_TIMEOUT_MS, PROVIDER_STREAM_TIMEOUT_MS } from '../../../../shared/providerRequestPolicy.cjs';
import { resolveModelOverride } from '../catalog/modelSettings';
import type { ChatRequestOptions } from './types';

export const REQUEST_TIMEOUT_MS = PROVIDER_REQUEST_TIMEOUT_MS;
/** In a stream the thinking comes first, so it may take longer. */
export const STREAM_TIMEOUT_MS = PROVIDER_STREAM_TIMEOUT_MS;

/** The caller's stop and the time limit together. Make a new one for each try, so that each gets the full time. */
export function withTimeoutSignal(signal?: AbortSignal, timeoutMs: number = REQUEST_TIMEOUT_MS): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

export const withStreamTimeoutSignal = (signal?: AbortSignal): AbortSignal => withTimeoutSignal(signal, STREAM_TIMEOUT_MS);

const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** The trader's own limit for this model wins over a larger request. */
export function resolveEffectiveMaxTokens(config: ProviderConfig, requested?: number): number {
    const own = resolveModelOverride(config)?.maxOutputTokens;
    if (!isPositive(own)) return requested ?? 4096;
    return isPositive(requested) ? Math.min(Math.floor(requested), Math.floor(own)) : Math.floor(own);
}

/** Claude's thinking counts toward max_tokens, so a limit that fits only the answer is raised here. */
export const withOutputRoom = (config: ProviderConfig, options?: ChatRequestOptions): ChatRequestOptions | undefined => {
    if (config.apiFormat !== 'messages') return options;
    const ceiling = claudeOutputCeiling(config.selectedModel, config.name, options?.maxTokens, options?.reasoningEffort);
    return ceiling === options?.maxTokens ? options : { ...options, maxTokens: resolveEffectiveMaxTokens(config, ceiling) };
};

/** Traders often paste the full address of an endpoint. */
export function normalizeBaseUrl(url: string): string {
    const clean = (url || '').trim().replace(/\/+$/, '');
    const suffix = ['/chat/completions', '/messages', '/responses'].find(s => clean.endsWith(s));
    return suffix ? clean.slice(0, -suffix.length) : clean;
}
