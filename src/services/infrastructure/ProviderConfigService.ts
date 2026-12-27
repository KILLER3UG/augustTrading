/** The AI providers the trader set up: load, save, change, and ask a provider for its models. */

import {
    ProviderConfig,
    ApiFormat,
    ModelCatalogEntry,
    ModelOverride,
    ProviderRetryPolicy,
    parseApiFormat,
} from '../../types/provider';
import {
    normalizeFetchedCatalog,
    parseModelOverrides,
    parseRetryPolicy,
    sanitizeProviderId,
} from '../providers/modelCatalogCore';
import { getPreferenceObject, setPreferenceObject } from './PreferencesService';
import { assertValidProviderUrl } from '../../utils/providerUrlValidation';
import { usesGoogleGeminiDiscovery } from '../../utils/googleGeminiFormat';
import { isPartOfAList, modelListUrls } from '../../utils/modelListRequest';
import {
    ANTHROPIC_API_VERSION,
    DEV_PROVIDER_PROXY_PATH,
    isLocalBaseUrl,
    normalizeProviderUrl,
    PROVIDER_DISCOVERY_TIMEOUT_MS,
} from '../../../shared/providerRequestPolicy.cjs';
import { isProviderReady } from '../../utils/providerUtils';

const STORAGE_KEY = 'provider_configs_v1';

// On the desktop, keys are encrypted with the system's keyring and start with "enc:v1:". The web and Capacitor builds
// have no bridge and store plain text.

interface CryptoBridge {
    encryptSecret: (plaintext: string) => Promise<string | null>;
    decryptSecret: (payload: string) => Promise<string | null>;
}

function getCryptoBridge(): CryptoBridge | null {
    if (typeof window === 'undefined') return null;
    const api = window.electronAPI;
    // The global electronAPI type carries the optional crypto members; narrow
    // across the presence check and hand back a required-members view so the
    // rest of this file never re-casts.
    if (api && typeof api.encryptSecret === 'function' && typeof api.decryptSecret === 'function') {
        return { encryptSecret: api.encryptSecret, decryptSecret: api.decryptSecret };
    }
    return null;
}

const isEncrypted = (value: string): boolean => value.startsWith('enc:v1:');

/**
 * Encrypts a key for storage. Without a working keyring (for example Linux without gnome-keyring) the key is stored as
 * plain text, and `plaintext` says so, so that Settings doesn't call it encrypted.
 */
async function encryptKey(apiKey: string): Promise<{ value: string; plaintext: boolean }> {
    if (!apiKey || isEncrypted(apiKey)) return { value: apiKey, plaintext: false };
    const bridge = getCryptoBridge();
    // No bridge at all: the web and Capacitor builds have never encrypted.
    if (!bridge) return { value: apiKey, plaintext: true };
    const encrypted = await bridge.encryptSecret(apiKey);
    if (!encrypted) {
        // Failing here would make every save fail on such a system.
        console.warn('[ProviderConfigService] safeStorage unavailable — storing API key as plaintext.');
        return { value: apiKey, plaintext: true };
    }
    return { value: encrypted, plaintext: false };
}

async function decryptKey(stored: string): Promise<string> {
    if (!stored || !isEncrypted(stored)) return stored;
    const bridge = getCryptoBridge();
    // The web and Capacitor builds store plain text.
    if (!bridge) return stored;
    // The keyring refused. The encrypted text must never go out as a key, so the key is empty. The provider then counts
    // as not ready, and the trader is asked for the key again.
    try {
        const decrypted = await bridge.decryptSecret(stored);
        if (decrypted) return decrypted;
        console.warn('[ProviderConfigService] Failed to decrypt stored API key (OS keychain unavailable or rotated). Provider marked not ready — re-enter the key in Settings → Providers.');
        return '';
    } catch (error) {
        console.warn('[ProviderConfigService] API key decryption threw; provider marked not ready — re-enter the key in Settings → Providers.', error);
        return '';
    }
}

export function getDefaultConfigs(): ProviderConfig[] {
    return [];
}

// Encrypted keys that couldn't be opened in this session, by provider id. The stored text is the only copy of such a
// key, and the keyring may refuse only for a while. Saving therefore writes it back, unless the trader entered a new
// key.
const undecryptableCiphertexts = new Map<string, string>();

/**
 * Load all provider configs. Returns empty array if none configured.
 * API keys are decrypted transparently when the desktop bridge is available.
 */
/** A stored rate: any finite non-negative number, `0` included (a free model is
 *  a real price). Anything else is "not set", never a silent 0. */
function nonNegativeNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** A whole number above zero, as a context window must be. */
function positiveNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** `undefined` means "decide by detection", so any other stored value must not become `true`. */
function triState(value: unknown): boolean | undefined {
    return value === true ? true : value === false ? false : undefined;
}

/** id → window, keeping only plausible entries. A corrupt map must not take the
 *  provider row down with it. */
function parseModelContextWindows(value: unknown): Record<string, number> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const out: Record<string, number> = {};
    for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
        const tokens = positiveNumber(raw);
        if (id && tokens) out[id] = tokens;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

export async function loadProviderConfigs(): Promise<ProviderConfig[]> {
    const saved = await getPreferenceObject<ProviderConfig[]>(STORAGE_KEY);
    if (!Array.isArray(saved)) return getDefaultConfigs();

    const configs = await Promise.all(saved.map(async (raw) => {
        const config = raw as Partial<ProviderConfig>;
        const apiFormat: ApiFormat = parseApiFormat(config.apiFormat);
        const models = Array.isArray(config.models)
            ? config.models.filter((model): model is string => typeof model === 'string' && model.trim().length > 0)
            // Configs without a list get the placeholder 'default'. An empty list stays empty: a made-up model would
            // fail on every call.
            : ['default'];
        const selectedModel = typeof config.selectedModel === 'string' && models.includes(config.selectedModel)
            ? config.selectedModel
            : models[0];
        const id = typeof config.id === 'string' ? config.id : `legacy-${Date.now()}`;

        const storedKey = typeof config.apiKey === 'string' ? config.apiKey : '';
        const decryptedKey = await decryptKey(storedKey);
        // Record the failure so a later save can re-persist the ciphertext
        // instead of the empty stand-in (see undecryptableCiphertexts).
        if (!decryptedKey && isEncrypted(storedKey)) {
            undecryptableCiphertexts.set(id, storedKey);
        } else if (decryptedKey) {
            undecryptableCiphertexts.delete(id);
        }

        return {
            id,
            name: typeof config.name === 'string' ? config.name : 'Unnamed provider',
            apiKey: decryptedKey,
            // Whether the STORED key is in the clear: no OS keyring on this
            // machine, so the key was stored as plaintext. The UI shows it.
            apiKeyPlaintext: storedKey ? !isEncrypted(storedKey) : undefined,
            baseUrl: typeof config.baseUrl === 'string' ? config.baseUrl : '',
            apiFormat,
            isEnabled: config.isEnabled === true,
            isBuiltIn: config.isBuiltIn === true,
            models,
            selectedModel,
            // A field missing here is lost at every start, even though saving still writes it.
            inputUsdPer1k: nonNegativeNumber(config.inputUsdPer1k),
            outputUsdPer1k: nonNegativeNumber(config.outputUsdPer1k),
            thinkingCapable: triState(config.thinkingCapable),
            jsonSchemaCapable: triState(config.jsonSchemaCapable),
            contextWindowTokens: positiveNumber(config.contextWindowTokens),
            modelContextWindows: parseModelContextWindows(config.modelContextWindows),
            modelOverrides: parseModelOverrides(config.modelOverrides),
            retryPolicy: parseRetryPolicy(config.retryPolicy),
            providerPreset: typeof config.providerPreset === 'string' && config.providerPreset.trim()
                ? config.providerPreset.trim()
                : undefined,
        } satisfies ProviderConfig;
    }));
    // `ensembleModels` no longer exists. A stored row that has it is saved once without it.
    if (saved.some((raw) => raw && typeof raw === 'object' && 'ensembleModels' in raw)) {
        await saveProviderConfigs(configs).catch(() => undefined);
    }
    return configs;
}

/**
 * Persist all provider configs. API keys are encrypted at rest on desktop.
 */
export async function saveProviderConfigs(configs: ProviderConfig[]): Promise<void> {
    const encrypted = await Promise.all(configs.map(async c => {
        // The key couldn't be opened, so its stored text is written back. Encrypting '' would destroy the key.
        const preserved = c.apiKey ? undefined : undecryptableCiphertexts.get(c.id);
        if (preserved !== undefined) return { ...c, apiKey: preserved };
        const { value: apiKey, plaintext } = await encryptKey(c.apiKey || '');
        // A new key replaces the kept text.
        undecryptableCiphertexts.delete(c.id);
        // The record says whether the key it holds is encrypted at rest, so
        // the Settings surface can say so instead of assuming it.
        return { ...c, apiKey, apiKeyPlaintext: plaintext || undefined };
    }));
    await setPreferenceObject(STORAGE_KEY, encrypted);
    // Drop ciphertexts for providers that no longer exist.
    const savedIds = new Set(encrypted.map(c => c.id));
    for (const id of undecryptableCiphertexts.keys()) {
        if (!savedIds.has(id)) undecryptableCiphertexts.delete(id);
    }
}

// Changes run one after another. Each one loads the list, changes it and saves it, so two at once would lose the first.
let providerWriteChain: Promise<unknown> = Promise.resolve();
function runExclusiveProviderWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = providerWriteChain.then(fn, fn);
    providerWriteChain = run.catch(() => {});
    return run;
}

/**
 * Update a single provider config by ID.
 */
export async function updateProviderConfig(
    id: string,
    updates: Partial<Omit<ProviderConfig, 'id' | 'isBuiltIn'>>
): Promise<ProviderConfig[]> {
    return runExclusiveProviderWrite(async () => {
        const configs = await loadProviderConfigs();
        const updated = configs.map(c => {
            if (c.id !== id) return c;
            const next = { ...c, ...updates };
            if (updates.baseUrl !== undefined) {
                next.baseUrl = assertValidProviderUrl(updates.baseUrl);
            }
            return next;
        });
        await saveProviderConfigs(updated);
        return updated;
    });
}

/**
 * Add a custom provider.
 */
export async function addCustomProvider(provider: {
    id?: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiFormat;
    models?: string[];
    selectedModel?: string;
    modelOverrides?: Record<string, ModelOverride>;
    retryPolicy?: ProviderRetryPolicy;
    providerPreset?: string;
}): Promise<ProviderConfig[]> {
    return runExclusiveProviderWrite(async () => {
        const configs = await loadProviderConfigs();
        // No placeholder model: the provider would look ready and then fail on every call. It is not ready until a real
        // model is picked.
        const firstModel = provider.selectedModel || provider.models?.[0] || '';
        let resolvedId = provider.id?.trim() ? sanitizeProviderId(provider.id) : `custom-${Date.now()}`;
        if (configs.some(c => c.id === resolvedId)) {
            resolvedId = `${resolvedId}-${Date.now().toString(36).slice(-4)}`;
        }
        const newConfig: ProviderConfig = {
            id: resolvedId,
            name: provider.name,
            apiKey: provider.apiKey,
            baseUrl: assertValidProviderUrl(provider.baseUrl),
            apiFormat: provider.apiFormat,
            isEnabled: true,
            isBuiltIn: false,
            models: provider.models ?? [],
            selectedModel: firstModel,
            modelOverrides: parseModelOverrides(provider.modelOverrides),
            retryPolicy: parseRetryPolicy(provider.retryPolicy),
            providerPreset: provider.providerPreset?.trim() || undefined,
        };
        const updated = [...configs, newConfig];
        await saveProviderConfigs(updated);
        return updated;
    });
}

/**
 * Remove a provider (custom or built-in).
 */
export async function removeCustomProvider(id: string): Promise<ProviderConfig[]> {
    return runExclusiveProviderWrite(async () => {
        const configs = await loadProviderConfigs();
        const updated = configs.filter(c => c.id !== id);
        await saveProviderConfigs(updated);
        return updated;
    });
}

/**
 * Add a model ID to a provider's model list.
 */
export async function addModelToProvider(providerId: string, modelId: string): Promise<ProviderConfig[]> {
    const trimmed = modelId.trim();
    if (!trimmed) return await loadProviderConfigs();
    return runExclusiveProviderWrite(async () => {
        const configs = await loadProviderConfigs();
        const updated = configs.map(c => {
            if (c.id === providerId) {
                const models = c.models.includes(trimmed) ? c.models : [...c.models, trimmed];
                const selectedModel = c.selectedModel ? c.selectedModel : trimmed;
                return { ...c, models, selectedModel };
            }
            return c;
        });
        await saveProviderConfigs(updated);
        return updated;
    });
}

/**
 * Remove a model ID from a provider's model list.
 */
export async function removeModelFromProvider(providerId: string, modelId: string): Promise<ProviderConfig[]> {
    return runExclusiveProviderWrite(async () => {
        const configs = await loadProviderConfigs();
        const updated = configs.map(c => {
            if (c.id === providerId) {
                const models = c.models.filter(m => m !== modelId);
                const selectedModel = c.selectedModel === modelId ? (models[0] || '') : c.selectedModel;
                let modelOverrides = c.modelOverrides;
                if (modelOverrides && modelId in modelOverrides) {
                    const copy = { ...modelOverrides };
                    delete copy[modelId];
                    modelOverrides = Object.keys(copy).length > 0 ? copy : undefined;
                }
                return { ...c, models, selectedModel, modelOverrides };
            }
            return c;
        });
        await saveProviderConfigs(updated);
        return updated;
    });
}

/**
 * Update/rename a model ID in a provider's model list.
 */
export async function updateModelInProvider(providerId: string, oldModelId: string, newModelId: string): Promise<ProviderConfig[]> {
    const trimmed = newModelId.trim();
    if (!trimmed) return await loadProviderConfigs();
    return runExclusiveProviderWrite(async () => {
        const configs = await loadProviderConfigs();
        const updated = configs.map(c => {
            if (c.id === providerId) {
                const models = c.models.map(m => m === oldModelId ? trimmed : m);
                const selectedModel = c.selectedModel === oldModelId ? trimmed : c.selectedModel;
                let modelOverrides = c.modelOverrides;
                if (modelOverrides && oldModelId in modelOverrides && oldModelId !== trimmed) {
                    const copy = { ...modelOverrides };
                    copy[trimmed] = copy[oldModelId];
                    delete copy[oldModelId];
                    modelOverrides = copy;
                }
                return { ...c, models, selectedModel, modelOverrides };
            }
            return c;
        });
        await saveProviderConfigs(updated);
        return updated;
    });
}

/**
 * The providers that can be used: enabled, with a model, and with a key or a local address (Ollama and LM Studio need
 * no key).
 */
export function getReadyProviders(configs: ProviderConfig[]): ProviderConfig[] {
    return configs.filter(isProviderReady);
}

/**
 * Asks a provider for its models:
 * - OpenAI-compatible: `GET {baseUrl}/models` with a bearer key.
 * - Anthropic: the same with `x-api-key` and `anthropic-version`.
 * - Gemini: `GET {baseUrl}/models?key=…`; the "models/" in front of each name is removed.
 * The ids come back without duplicates, in the provider's order. Errors have texts that can be shown.
 */
function parseDiscoverErrorBody(raw: string): string {
    try {
        const parsed = raw ? JSON.parse(raw) as { error?: { message?: string }; message?: string } : {};
        return (parsed?.error?.message || parsed?.message || '').trim();
    } catch {
        return '';
    }
}

function extractModelId(item: unknown): string | null {
    if (typeof item === 'string') {
        const trimmed = item.trim();
        return trimmed ? trimmed.replace(/^models\//, '') : null;
    }
    if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const candidate = obj.id ?? obj.name ?? obj.model ?? obj.model_name ?? obj.value;
        if (typeof candidate === 'string') {
            const trimmed = candidate.trim();
            return trimmed ? trimmed.replace(/^models\//, '') : null;
        }
    }
    return null;
}

export function parseDiscoveredModelIds(body: unknown): string[] {
    const ids: string[] = [];

    // 1. Direct top-level array: ["model1", "model2"] or [{ id: "model1" }, ...]
    if (Array.isArray(body)) {
        for (const item of body) {
            const id = extractModelId(item);
            if (id) ids.push(id);
        }
        return [...new Set(ids)];
    }

    if (body && typeof body === 'object') {
        const dict = body as Record<string, unknown>;

        // 2. Standard wrapper properties: data (OpenAI/Anthropic), models (Gemini/Ollama), result, model_list, items, list
        const candidateArrays = [
            dict.data,
            dict.models,
            dict.result,
            dict.model_list,
            dict.items,
            dict.list,
        ];

        for (const arr of candidateArrays) {
            if (Array.isArray(arr)) {
                for (const item of arr) {
                    const id = extractModelId(item);
                    if (id) ids.push(id);
                }
                if (ids.length > 0) {
                    return [...new Set(ids)];
                }
            }
        }
    }

    return [...new Set(ids)];
}

/**
 * The address to ask: checked (a bad one throws) and without the path of an endpoint at its end. The rules are the
 * shared ones.
 */
export function normalizeBaseUrlForModels(rawUrl: string): string {
    // assertValidProviderUrl first so the caller gets the specific
    // "must use HTTPS" / "cannot include credentials" message, as before.
    assertValidProviderUrl(rawUrl);
    return normalizeProviderUrl(rawUrl);
}

function throwDiscoverHttpError(status: number, rawBody: string): never {
    const detail = parseDiscoverErrorBody(rawBody);
    throw new Error(
        detail
            ? `Discovery failed (HTTP ${status}): ${detail}`
            : `Discovery failed (HTTP ${status}) — check the API key and base URL.`
    );
}

/**
 * `GET {baseUrl}/models` through the desktop app or the dev proxy. From the page itself, most providers would be
 * blocked by CORS.
 */
async function fetchDiscoverPayload(config: {
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiFormat;
}): Promise<{ status: number; body: string }> {
    const electronAPI = typeof window !== 'undefined' ? window.electronAPI : undefined;
    if (electronAPI?.isElectron && electronAPI.discoverModels) {
        const result = await electronAPI.discoverModels(config);
        if (typeof result?.body === 'string') {
            return { status: result.status ?? (result.ok ? 200 : 0), body: result.body };
        }
        throw new Error(result?.message || 'Could not reach the provider — check the base URL and your network.');
    }

    const useDevProxy = Boolean(import.meta.env.DEV)
        && !import.meta.env.VITEST
        && typeof window !== 'undefined'
        && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
    if (useDevProxy) {
        const response = await fetch(DEV_PROVIDER_PROXY_PATH, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ discover: true, config }),
        });
        const result = await response.json() as { ok?: boolean; status?: number; body?: string; message?: string };
        if (typeof result.body === 'string') {
            return { status: result.status ?? response.status, body: result.body };
        }
        throw new Error(result.message || 'Could not reach the provider — check the base URL and your network.');
    }

    const base = normalizeBaseUrlForModels(config.baseUrl);
    if (config.apiFormat === 'local_cli') {
        throw new Error('Local CLI providers use runtime model IDs — enter "default" or any CLI model ID directly.');
    }
    const key = (config.apiKey || '').trim();
    const isGemini = usesGoogleGeminiDiscovery(base, config.apiFormat);
    const isAnthropic = config.apiFormat === 'messages' && !isGemini;
    const headers: Record<string, string> = {
        Accept: 'application/json',
    };
    if (isAnthropic) {
        headers['x-api-key'] = key;
        headers['anthropic-version'] = ANTHROPIC_API_VERSION;
    } else if (!isGemini && key && key !== 'not-needed') {
        headers.Authorization = `Bearer ${key}`;
    }

    const candidateUrls = modelListUrls(base, isGemini, key);
    let lastResult = { status: 0, body: '' };
    let timedOut = false;

    for (const candidateUrl of candidateUrls) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), PROVIDER_DISCOVERY_TIMEOUT_MS);
        try {
            const res = await fetch(candidateUrl, { headers, signal: controller.signal });
            const body = await res.text();
            lastResult = { status: res.status, body };
            // Success or explicit auth/validation error: stop and return.
            // Only retry candidate URLs if the endpoint was Not Found (404).
            if ((res.status >= 200 && res.status < 300) || res.status !== 404) {
                return lastResult;
            }
        } catch (e) {
            // One address that hangs must not stop the others from being tried.
            if ((e as Error)?.name === 'AbortError') timedOut = true;
            lastResult = { status: 0, body: (e as Error)?.message || '' };
        } finally {
            clearTimeout(timer);
        }
    }

    if (timedOut) {
        throw new Error('Model discovery timed out — check the base URL.');
    }
    if (lastResult.status === 0 && !lastResult.body) {
        throw new Error('Could not reach the provider — check the base URL and your network.');
    }
    return lastResult;
}

export async function discoverProviderModels(config: {
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiFormat;
}): Promise<string[]> {
    return (await discoverProviderModelCatalog(config)).ids;
}

/** Model ids PLUS rich hydrated catalog entries & context windows. */
export interface DiscoveredModelCatalog {
    ids: string[];
    /**
     * Context window in tokens by model, only where the provider gave one. Zero would mean a tiny window and shorten
     * every chat.
     */
    windows: Record<string, number>;
    /** Rich normalized catalog entries hydrated from the `/models` payload. */
    entries?: ModelCatalogEntry[];
    /** The answer was one page of several, so a missing id proves nothing. */
    partial: boolean;
}

/**
 * The provider's models and their context windows. The field has a different name at each gateway: `context_length`
 * (OpenRouter, Together, llama.cpp, Ollama), `context_window` (Groq), `max_model_len` (vLLM), `inputTokenLimit`
 * (Gemini). OpenAI, DeepSeek and Anthropic give none.
 */
export async function discoverProviderModelCatalog(config: {
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiFormat;
}): Promise<DiscoveredModelCatalog> {
    if (config.apiFormat === 'local_cli') {
        throw new Error('Local CLI providers use runtime model IDs — enter "default" or any CLI model ID directly.');
    }
    const key = (config.apiKey || '').trim();
    if (!(config.baseUrl || '').trim()) throw new Error('Base URL is required to discover models.');
    // Local servers need no key.
    if (!key && !isLocalBaseUrl(config.baseUrl)) throw new Error('API key is required to discover models.');
    assertValidProviderUrl(config.baseUrl);

    const { status, body } = await fetchDiscoverPayload(config);
    if (status < 200 || status >= 300) throwDiscoverHttpError(status, body);

    let parsed: unknown;
    try {
        parsed = body ? JSON.parse(body) : {};
    } catch {
        throw new Error('The provider returned an unreadable response.');
    }

    const ids = parseDiscoveredModelIds(parsed);
    if (ids.length === 0) {
        throw new Error('The provider returned no models — its /models endpoint may be unsupported.');
    }
    const entries = normalizeFetchedCatalog(config.apiFormat, parsed);
    return { ids, windows: parseDiscoveredModelWindows(parsed), entries, partial: isPartOfAList(parsed) };
}

/**
 * Where the context window can be, the most specific first. `max_tokens` and `total_tokens` are left out: they limit an
 * answer or a request, not the window.
 */
const WINDOW_KEYS = [
    'context_length',
    'context_window',
    'context_size',
    'max_context_length',
    'model_context_window',
    'max_model_len',
    // Google spells its two camelCase; llama.cpp and the OpenAI-compat gateways
    // snake. A list that covers one family silently reports "unknown" for the
    // other, and unknown means the app goes back to the assumed 1M default.
    'inputTokenLimit',
    'input_token_limit',
] as const;

const readWindow = (source: Record<string, unknown> | undefined): number | null => {
    if (!source) return null;
    for (const key of WINDOW_KEYS) {
        const v = source[key];
        if (typeof v === 'number' && Number.isFinite(v) && v >= 512 && v <= 100_000_000) {
            return Math.floor(v);
        }
    }
    // Nested shapes: { limits: { context_length } } (NVIDIA NIM),
    // { limit: { context_length } } (some proxies), { details: { ... } }.
    for (const bag of ['limits', 'limit', 'details', 'metadata', 'model_limits']) {
        const nested = source[bag];
        if (nested && typeof nested === 'object') {
            const found = readWindow(nested as Record<string, unknown>);
            if (found) return found;
        }
    }
    return null;
};

/** id → window, from any /models body shape `parseDiscoveredModelIds` reads. */
export function parseDiscoveredModelWindows(body: unknown): Record<string, number> {
    const out: Record<string, number> = {};
    const items: unknown[] = Array.isArray(body)
        ? body
        : body && typeof body === 'object'
            ? (['data', 'models', 'result', 'model_list', 'items', 'list']
                .map(k => (body as Record<string, unknown>)[k])
                .find(Array.isArray) ?? [])
            : [];
    for (const item of items) {
        const id = extractModelId(item);
        if (!id) continue;
        const window = readWindow(item && typeof item === 'object' ? item as Record<string, unknown> : undefined);
        if (window) out[id] = window;
    }
    return out;
}
