/** Which models a provider has. */

import { isLocalBaseUrl } from '../../../../shared/providerRequestPolicy.cjs';
import type { ModelCatalogEntry } from '../../../types/provider';
import { isPartOfAList } from '../../../utils/modelListRequest';
import { assertValidProviderUrl } from '../../../utils/providerUrlValidation';
import { normalizeFetchedCatalog } from '../catalog/readCatalog';
import { parseDiscoveredModelIds, parseDiscoveredModelWindows } from './readModelList';
import { type ProviderAddress, type RawAnswer, requestModelList } from './requestModelList';

export interface DiscoveredModelCatalog {
    ids: string[];
    /** Context window in tokens by model. A model without one is missing here: 0 would shorten every chat. */
    windows: Record<string, number>;
    /** Prices, limits and abilities, as far as the provider gave them. */
    entries: ModelCatalogEntry[];
    /** The answer was one page of several, so a missing model proves nothing. */
    partial: boolean;
}

const httpError = ({ status, body }: RawAnswer): Error => {
    let detail = '';
    try {
        const parsed = JSON.parse(body) as { error?: { message?: string }; message?: string } | null;
        detail = (parsed?.error?.message || parsed?.message || '').trim();
    } catch {
        // Not JSON, for example the error page of a gateway.
    }
    return new Error(`Discovery failed (HTTP ${status})${detail ? `: ${detail}` : ' — check the API key and base URL.'}`);
};

/** Throws with a text that can be shown to the trader. */
export async function discoverProviderModelCatalog(config: ProviderAddress): Promise<DiscoveredModelCatalog> {
    if (config.apiFormat === 'local_cli') {
        throw new Error('Local CLI providers use runtime model IDs — enter "default" or any CLI model ID directly.');
    }
    if (!(config.baseUrl || '').trim()) throw new Error('Base URL is required to discover models.');
    if (!(config.apiKey || '').trim() && !isLocalBaseUrl(config.baseUrl)) {
        throw new Error('API key is required to discover models.');
    }
    assertValidProviderUrl(config.baseUrl);

    const answer = await requestModelList(config);
    if (answer.status < 200 || answer.status >= 300) throw httpError(answer);

    let parsed: unknown;
    try {
        parsed = answer.body ? JSON.parse(answer.body) : {};
    } catch {
        throw new Error('The provider returned an unreadable response.');
    }

    const ids = parseDiscoveredModelIds(parsed);
    if (ids.length === 0) {
        throw new Error('The provider returned no models — its /models endpoint may be unsupported.');
    }
    return {
        ids,
        windows: parseDiscoveredModelWindows(parsed),
        entries: normalizeFetchedCatalog(config.apiFormat, parsed),
        partial: isPartOfAList(parsed),
    };
}
