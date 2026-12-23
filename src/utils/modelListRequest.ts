/**
 * modelListRequest — how a provider is asked for its model list, and whether
 * its answer is the whole list. One source for the renderer and the Vite dev
 * proxy; the desktop shell's port is `august-runtime` › provider.rs.
 *
 * Only a whole list may remove a saved model: on one page of several, a model
 * that is merely on the next page looks exactly like one that is gone.
 */

import { isLocalBaseUrl, OLLAMA_TAGS_PATH } from '../../shared/providerRequestPolicy.cjs';
import { googleModelsUrl } from './googleGeminiFormat';

const isAnthropicHost = (baseUrl: string): boolean => {
    try { return new URL(baseUrl).hostname === 'api.anthropic.com'; } catch { return false; }
};

/** The addresses to try for a provider's list, in order; a 404 moves to the
 *  next. Anthropic answers 20 models a page unless asked for more (1000 is its
 *  ceiling); no other host is sent the parameter. */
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

/** Whether a list answer says there is more of it. Gateways spell that many
 *  ways (`has_more`, `nextPageToken`, `next_cursor`, `links.next`), so any
 *  filled "more" or "next" field counts, beside the list or one level down. A
 *  wrong yes only keeps an old model; a wrong no would delete a good one. */
export const isPartOfAList = (answer: unknown): boolean => {
    const saysMore = (part: unknown): boolean => Boolean(part) && typeof part === 'object' && !Array.isArray(part)
        && Object.entries(part as object).some(([key, value]) => /^(has_?more|next.*)$/i.test(key) && Boolean(value));
    return saysMore(answer)
        || (Boolean(answer) && typeof answer === 'object' && !Array.isArray(answer) && Object.values(answer as object).some(saysMore));
};
