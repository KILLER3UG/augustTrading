/**
 * How to ask a provider for its models, and whether the answer is complete. Only a complete list may remove a stored
 * model. Rust has its own version in `august-runtime`, provider/discovery.rs.
 */

import { isLocalBaseUrl } from '../../shared/providerAddress.cjs';
import { OLLAMA_TAGS_PATH } from '../../shared/providerRequestPolicy.cjs';
import { googleModelsUrl } from './googleGeminiFormat';

const isAnthropicHost = (baseUrl: string): boolean => {
    try { return new URL(baseUrl).hostname === 'api.anthropic.com'; } catch { return false; }
};

/** The addresses to try; after a 404 the next. Only Anthropic is asked for 1000 at once, because it sends 20 otherwise. */
export const modelListUrls = (baseUrl: string, isGemini: boolean, apiKey: string): string[] => {
    if (isGemini) return [googleModelsUrl(baseUrl, apiKey)];
    const withoutV1 = baseUrl.endsWith('/v1') ? baseUrl.slice(0, -3) : null;
    const page = isAnthropicHost(baseUrl) ? '?limit=1000' : '';
    const urls = [`${baseUrl}/models${page}`];
    if (withoutV1 === null) urls.push(`${baseUrl}/v1/models${page}`);
    else if (withoutV1) urls.push(`${withoutV1}/models${page}`);
    if (isLocalBaseUrl(baseUrl)) urls.push(`${withoutV1 ?? baseUrl}${OLLAMA_TAGS_PATH}`);
    return [...new Set(urls)];
};

/**
 * Is there more? Services name it differently, so any filled field like "more" or "next" counts. A wrong yes only keeps
 * an old model; a wrong no would delete a good one.
 */
export const isPartOfAList = (answer: unknown): boolean => {
    const saysMore = (part: unknown): boolean => Boolean(part) && typeof part === 'object' && !Array.isArray(part)
        && Object.entries(part as object).some(([key, value]) => /^(has_?more|next.*)$/i.test(key) && Boolean(value));
    return saysMore(answer)
        || (Boolean(answer) && typeof answer === 'object' && !Array.isArray(answer) && Object.values(answer as object).some(saysMore));
};
