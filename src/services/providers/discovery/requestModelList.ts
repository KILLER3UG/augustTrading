/** Asks a provider for its list of models and returns the raw answer. */

import { normalizeProviderUrl } from '../../../../shared/providerAddress.cjs';
import {
    ANTHROPIC_API_VERSION,
    DEV_PROVIDER_PROXY_PATH,
    PROVIDER_DISCOVERY_TIMEOUT_MS,
} from '../../../../shared/providerRequestPolicy.cjs';
import type { ApiFormat } from '../../../types/provider';
import { usesGoogleGeminiDiscovery } from '../../../utils/googleGeminiFormat';
import { modelListUrls } from '../../../utils/modelListRequest';
import { assertValidProviderUrl } from '../../../utils/providerUrlValidation';

export interface ProviderAddress {
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiFormat;
}

export interface RawAnswer { status: number; body: string }

const UNREACHABLE = 'Could not reach the provider — check the base URL and your network.';

const isDevPage = (): boolean => Boolean(import.meta.env.DEV)
    && !import.meta.env.VITEST
    && typeof window !== 'undefined'
    && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

const askThroughDevProxy = async (config: ProviderAddress): Promise<RawAnswer> => {
    const response = await fetch(DEV_PROVIDER_PROXY_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ discover: true, config }),
    });
    const result = await response.json() as { status?: number; body?: string; message?: string };
    if (typeof result.body !== 'string') throw new Error(result.message || UNREACHABLE);
    return { status: result.status ?? response.status, body: result.body };
};

/** Gemini takes its key in the address, see `modelListUrls`. */
const requestHeaders = (apiFormat: ApiFormat, isGemini: boolean, key: string): Record<string, string> => {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (isGemini) return headers;
    if (apiFormat === 'messages') {
        headers['x-api-key'] = key;
        headers['anthropic-version'] = ANTHROPIC_API_VERSION;
    } else if (key && key !== 'not-needed') {
        headers.Authorization = `Bearer ${key}`;
    }
    return headers;
};

/** Tries each address the list can be at. Only "not found" or no answer goes on to the next one. */
const askDirectly = async (config: ProviderAddress): Promise<RawAnswer> => {
    assertValidProviderUrl(config.baseUrl);
    const base = normalizeProviderUrl(config.baseUrl);
    const key = (config.apiKey || '').trim();
    const isGemini = usesGoogleGeminiDiscovery(base, config.apiFormat);
    const headers = requestHeaders(config.apiFormat, isGemini, key);
    let last: RawAnswer = { status: 0, body: '' };
    let timedOut = false;

    for (const url of modelListUrls(base, isGemini, key)) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), PROVIDER_DISCOVERY_TIMEOUT_MS);
        try {
            const response = await fetch(url, { headers, signal: controller.signal });
            last = { status: response.status, body: await response.text() };
            if (last.status !== 404) return last;
        } catch (error) {
            if ((error as Error)?.name === 'AbortError') timedOut = true;
            last = { status: 0, body: (error as Error)?.message || '' };
        } finally {
            clearTimeout(timer);
        }
    }

    if (timedOut) throw new Error('Model discovery timed out — check the base URL.');
    if (last.status === 0 && !last.body) throw new Error(UNREACHABLE);
    return last;
};

/** Through the desktop app or the dev server where there is one, because browsers block most providers (CORS). */
export const requestModelList = async (config: ProviderAddress): Promise<RawAnswer> => {
    const desktop = typeof window !== 'undefined' ? window.electronAPI : undefined;
    if (desktop?.isElectron && desktop.discoverModels) {
        const result = await desktop.discoverModels(config);
        if (typeof result?.body !== 'string') throw new Error(result?.message || UNREACHABLE);
        return { status: result.status ?? (result.ok ? 200 : 0), body: result.body };
    }
    return isDevPage() ? askThroughDevProxy(config) : askDirectly(config);
};
