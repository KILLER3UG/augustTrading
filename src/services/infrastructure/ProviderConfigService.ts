/** The AI providers the trader set up: load, save and change them. Keys: `providerKeys.ts`. */

import {
    type ApiFormat,
    type ModelOverride,
    parseApiFormat,
    type ProviderConfig,
    type ProviderRetryPolicy,
} from '../../types/provider';
import { isProviderReady } from '../../utils/providerUtils';
import { assertValidProviderUrl } from '../../utils/providerUrlValidation';
import { parseModelOverrides } from '../providers/catalog/modelSettings';
import { parseRetryPolicy, sanitizeProviderId } from '../providers/catalog/providerFields';
import { getPreferenceObject, setPreferenceObject } from './PreferencesService';
import { keepKeysOf, openStoredKey, sealKey } from './providerKeys';

const STORAGE_KEY = 'provider_configs_v1';

// ── Reading the stored list ─────────────────────────────────────────────────

/** 0 is a real price, because some models are free. */
const nonNegativeNumber = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

const positiveNumber = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;

/** `undefined` means "find out by yourself", so no other stored value may become true or false. */
const yesNoOrUnset = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

/** The context window of each model. Damaged entries are left out. */
const parseModelContextWindows = (value: unknown): Record<string, number> | undefined => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const windows: Record<string, number> = {};
    for (const [modelId, raw] of Object.entries(value)) {
        const tokens = positiveNumber(raw);
        if (modelId && tokens) windows[modelId] = tokens;
    }
    return Object.keys(windows).length > 0 ? windows : undefined;
};

const parseModels = (value: unknown): string[] => {
    // Without a list a provider gets the placeholder "default". An empty list stays empty: a made-up model would fail on
    // every call.
    if (!Array.isArray(value)) return ['default'];
    return value.filter((model): model is string => typeof model === 'string' && model.trim().length > 0);
};

/** Every field of `ProviderConfig` must be read here, or it is lost at the next start. */
const parseProvider = async (stored: Partial<ProviderConfig>): Promise<ProviderConfig> => {
    const models = parseModels(stored.models);
    const { selectedModel } = stored;
    const id = typeof stored.id === 'string' ? stored.id : `legacy-${Date.now()}`;
    return {
        id,
        name: typeof stored.name === 'string' ? stored.name : 'Unnamed provider',
        ...await openStoredKey(id, typeof stored.apiKey === 'string' ? stored.apiKey : ''),
        baseUrl: typeof stored.baseUrl === 'string' ? stored.baseUrl : '',
        apiFormat: parseApiFormat(stored.apiFormat),
        isEnabled: stored.isEnabled === true,
        isBuiltIn: stored.isBuiltIn === true,
        models,
        selectedModel: typeof selectedModel === 'string' && models.includes(selectedModel) ? selectedModel : models[0],
        inputUsdPer1k: nonNegativeNumber(stored.inputUsdPer1k),
        outputUsdPer1k: nonNegativeNumber(stored.outputUsdPer1k),
        thinkingCapable: yesNoOrUnset(stored.thinkingCapable),
        jsonSchemaCapable: yesNoOrUnset(stored.jsonSchemaCapable),
        contextWindowTokens: positiveNumber(stored.contextWindowTokens),
        modelContextWindows: parseModelContextWindows(stored.modelContextWindows),
        modelOverrides: parseModelOverrides(stored.modelOverrides),
        retryPolicy: parseRetryPolicy(stored.retryPolicy),
        providerPreset: typeof stored.providerPreset === 'string' ? stored.providerPreset.trim() || undefined : undefined,
    };
};

// ── Load and save ───────────────────────────────────────────────────────────

/** The providers with readable keys. A key that can't be opened is empty. */
export async function loadProviderConfigs(): Promise<ProviderConfig[]> {
    const saved = await getPreferenceObject<ProviderConfig[]>(STORAGE_KEY);
    if (!Array.isArray(saved)) return [];

    const configs = await Promise.all(saved.map(parseProvider));
    // `ensembleModels` no longer exists. A stored row that has it is saved once without it.
    if (saved.some((raw) => raw && typeof raw === 'object' && 'ensembleModels' in raw)) {
        await saveProviderConfigs(configs).catch(() => undefined);
    }
    return configs;
}

export async function saveProviderConfigs(configs: ProviderConfig[]): Promise<void> {
    const sealed = await Promise.all(configs.map(sealKey));
    await setPreferenceObject(STORAGE_KEY, sealed);
    keepKeysOf(new Set(sealed.map(config => config.id)));
}

/**
 * The providers that can be used: enabled, with a model, and with a key or a local address (Ollama and LM Studio need no
 * key).
 */
export const getReadyProviders = (configs: ProviderConfig[]): ProviderConfig[] => configs.filter(isProviderReady);

// ── Changes ─────────────────────────────────────────────────────────────────

let lastChange: Promise<unknown> = Promise.resolve();

/** Changes run one after another. Each loads the list and saves it, so two at once would lose the first. */
const changeProviders = (change: (configs: ProviderConfig[]) => ProviderConfig[]): Promise<ProviderConfig[]> => {
    const run = async () => {
        const updated = change(await loadProviderConfigs());
        await saveProviderConfigs(updated);
        return updated;
    };
    const result = lastChange.then(run, run);
    lastChange = result.catch(() => {});
    return result;
};

const changeProvider = (id: string, change: (config: ProviderConfig) => ProviderConfig): Promise<ProviderConfig[]> =>
    changeProviders(configs => configs.map(config => (config.id === id ? change(config) : config)));

export const updateProviderConfig = (
    id: string,
    updates: Partial<Omit<ProviderConfig, 'id' | 'isBuiltIn'>>,
): Promise<ProviderConfig[]> => changeProvider(id, config => ({
    ...config,
    ...updates,
    ...(updates.baseUrl !== undefined ? { baseUrl: assertValidProviderUrl(updates.baseUrl) } : {}),
}));

export const addCustomProvider = (provider: {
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
}): Promise<ProviderConfig[]> => changeProviders(configs => {
    let id = provider.id?.trim() ? sanitizeProviderId(provider.id) : `custom-${Date.now()}`;
    if (configs.some(config => config.id === id)) id = `${id}-${Date.now().toString(36).slice(-4)}`;
    return [...configs, {
        id,
        name: provider.name,
        apiKey: provider.apiKey,
        baseUrl: assertValidProviderUrl(provider.baseUrl),
        apiFormat: provider.apiFormat,
        isEnabled: true,
        isBuiltIn: false,
        models: provider.models ?? [],
        // Without a model it stays empty, and the provider counts as not ready. A placeholder would look ready and then
        // fail on every call.
        selectedModel: provider.selectedModel || provider.models?.[0] || '',
        modelOverrides: parseModelOverrides(provider.modelOverrides),
        retryPolicy: parseRetryPolicy(provider.retryPolicy),
        providerPreset: provider.providerPreset?.trim() || undefined,
    }];
});

export const removeCustomProvider = (id: string): Promise<ProviderConfig[]> =>
    changeProviders(configs => configs.filter(config => config.id !== id));

export const addModelToProvider = async (providerId: string, modelId: string): Promise<ProviderConfig[]> => {
    const added = modelId.trim();
    if (!added) return loadProviderConfigs();
    return changeProvider(providerId, config => ({
        ...config,
        models: config.models.includes(added) ? config.models : [...config.models, added],
        selectedModel: config.selectedModel || added,
    }));
};

/** Also removes the model's own settings. If it was the chosen one, the first model left is chosen. */
export const removeModelFromProvider = (providerId: string, modelId: string): Promise<ProviderConfig[]> =>
    changeProvider(providerId, config => {
        const models = config.models.filter(model => model !== modelId);
        const { [modelId]: _removed, ...otherOverrides } = config.modelOverrides ?? {};
        return {
            ...config,
            models,
            selectedModel: config.selectedModel === modelId ? (models[0] || '') : config.selectedModel,
            modelOverrides: Object.keys(otherOverrides).length > 0 ? otherOverrides : undefined,
        };
    });
