import { ProviderConfig } from '../types/provider';
import { isLocalBaseUrl } from '../../shared/providerRequestPolicy.cjs';
import { ALLOWED_LOCAL_CLI_URLS } from './providerUrlValidation';

/**
 * Enabled, with a model, and with an API key unless it runs on this computer. `getReadyProviders` in
 * `ProviderConfigService` follows the same rule.
 */
export function isProviderReady(config: ProviderConfig): boolean {
    if (!config.isEnabled) return false;
    if (!(config.models.length > 0 || !!config.selectedModel)) return false;
    if (config.apiFormat === 'local_cli') {
        return ALLOWED_LOCAL_CLI_URLS.has((config.baseUrl || '').trim().replace(/\/+$/, '').toLowerCase());
    }
    return config.apiKey.trim().length > 0 || isLocalBaseUrl(config.baseUrl);
}

/** Null without one. */
/** The chosen model of a ready provider. */
export interface ReadyProviderModel {
    config: ProviderConfig;
    name: string;
    model: string;
}

export const readyProviderModels = (configs: readonly ProviderConfig[]): ReadyProviderModel[] =>
    configs
        .filter(isProviderReady)
        .map((c) => ({ config: c, name: c.name, model: c.selectedModel || c.models[0] || '' }))
        .filter((p) => p.model.length > 0)
        .slice(0, 3);

export function getFirstReadyProvider(configs: ProviderConfig[]): ProviderConfig | null {
    return configs.find(isProviderReady) ?? null;
}

/**
 * Finds the provider for a pick such as `providerId::modelId`. An older saved pick has only the model, which several
 * providers may offer: then a ready provider that has it selected wins, else the first one that lists it. Returns the
 * provider with that model selected, or null.
 */
export function resolveChatModelSelection(configs: ProviderConfig[], selection: string): ProviderConfig | null {
    const owner = findChatModelOwner(configs, selection);
    return owner?.ready ? owner.config : null;
}

export interface ChatModelOwner {
    config: ProviderConfig;
    /** Enabled and with a key. */
    ready: boolean;
}

/** A provider without a list is believed. */
const offers = (config: ProviderConfig, modelId: string): boolean =>
    config.models.length === 0 || config.models.includes(modelId);

/** The provider for a bot or a panel seat. Null when the provider or the model is gone. */
export function seatConfig(configs: ProviderConfig[], providerId: string, modelId: string): ProviderConfig | null {
    const base = configs.find(p => p.id === providerId && isProviderReady(p)) ?? configs.find(p => p.id === providerId && p.isEnabled);
    return base && offers(base, modelId) ? { ...base, selectedModel: modelId } : null;
}

/** The provider that a pick belongs to, ready or not. It lets the app say exactly why the pick can't answer. */
export function findChatModelOwner(configs: ProviderConfig[], selection: string): ChatModelOwner | null {
    const value = (selection || '').trim();
    if (!value) return null;
    if (value.includes('::')) {
        const sep = value.indexOf('::');
        const providerId = value.slice(0, sep);
        const modelId = value.slice(sep + 2);
        const base = configs.find(c => c.id === providerId);
        if (!base || (modelId && !offers(base, modelId))) return null;
        return { config: modelId ? { ...base, selectedModel: modelId } : base, ready: isProviderReady(base) };
    }
    const byExact = configs.find(c => c.selectedModel === value && offers(c, value));
    if (byExact) return { config: byExact, ready: isProviderReady(byExact) };
    const byList = configs.find(c => c.models.includes(value));
    return byList ? { config: { ...byList, selectedModel: value }, ready: isProviderReady(byList) } : null;
}

/** The part after `::`, or the whole pick when it has none. */
export function chatModelIdOf(selection: string): string {
    const value = (selection || '').trim();
    return value.includes('::') ? value.slice(value.indexOf('::') + 2) : value;
}

export interface ChatModelFallback {
    /** Null when the pick works. */
    issue: string | null;
    /** The provider that will answer: the pick, else its provider with another model, else the first ready one. */
    provider: ProviderConfig | null;
}

/**
 * Finds a provider for the pick and says so when it isn't the one the trader picked, for example because it was
 * disabled or lost its key.
 */
export function computeChatModelFallback(
    configs: ProviderConfig[],
    selection: string,
): ChatModelFallback {
    const resolved = resolveChatModelSelection(configs, selection);
    const named = selection.includes('::') ? findProviderById(configs, selection.slice(0, selection.indexOf('::'))) : undefined;
    const other = named && isProviderReady(named) ? named : getFirstReadyProvider(configs);
    const provider = resolved ?? (other && !offers(other, other.selectedModel) ? { ...other, selectedModel: other.models[0] } : other);
    if (!selection || resolved || !provider) return { issue: null, provider };
    const owner = findChatModelOwner(configs, selection);
    const modelId = chatModelIdOf(selection);
    return {
        provider,
        issue: owner
            ? `The provider for "${modelId}" (${owner.config.name}) is disabled or has no API key.`
            : `The selected model "${modelId}" is no longer configured on any provider.`,
    };
}

export function findProviderById(configs: ProviderConfig[], id: string): ProviderConfig | undefined {
    return configs.find(c => c.id === id);
}

const KNOWN_MODEL_TOKENS: Record<string, string> = {
    gpt: 'GPT',
    glm: 'GLM',
    llama: 'Llama',
    qwen: 'Qwen',
    claude: 'Claude',
    gemini: 'Gemini',
    deepseek: 'Deepseek',
    mistral: 'Mistral',
    grok: 'Grok',
    o1: 'O1',
    o3: 'O3',
    o4: 'O4',
};

/** `deepseek-v4-flash` becomes `Deepseek V4 Flash`. The part before a slash and `:free` are left out. */
export function formatModelDisplayName(modelId: string | undefined): string {
    if (!modelId) return '';
    const trimmed = modelId.trim();
    if (!trimmed) return '';
    const slug = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed;
    return slug
        .split(/[:]+/)
        .flatMap(part => part.split(/[-_]+/))
        .map(token => token.trim())
        .filter(Boolean)
        .map(formatModelToken)
        .join(' ');
}

/** For a label that may still hold a raw model id. */
export function formatSeatLabel(name: string | undefined): string {
    if (!name) return '';
    const sep = name.indexOf(' · ');
    if (sep >= 0) {
        const prefix = name.slice(0, sep).trim();
        const slug = name.slice(sep + 3).trim();
        return slug ? `${prefix} · ${formatModelDisplayName(slug)}` : prefix;
    }
    if (/[/:_]/.test(name) || /^[a-z0-9]+(?:-[a-z0-9.]+)+$/i.test(name)) {
        return formatModelDisplayName(name) || name;
    }
    return name;
}

const formatModelToken = (token: string): string => {
    const lower = token.toLowerCase();
    if (KNOWN_MODEL_TOKENS[lower]) return KNOWN_MODEL_TOKENS[lower];
    if (/^v\d/i.test(token)) return `V${token.slice(1)}`;
    if (/^\d/.test(token)) return token;
    return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
};

/** The trader's own name for the model, else `formatModelDisplayName`. */
export function resolveProviderModelLabel(
    provider: Pick<ProviderConfig, 'modelOverrides'> | null | undefined,
    modelId: string | undefined,
): string {
    if (!modelId) return '';
    const custom = provider?.modelOverrides?.[modelId]?.displayName?.trim();
    if (custom) return custom;
    return formatModelDisplayName(modelId) || modelId;
}

/** Labels such as "Provider · Pretty Model", by model id. */
export function buildModelIdToName(configs: ProviderConfig[]): Record<string, string> {
    const map: Record<string, string> = {};
    for (const config of configs) {
        for (const model of config.models) {
            if (!model) continue;
            // The first provider wins when two list the same model.
            if (!(model in map)) {
                map[model] = `${config.name} · ${resolveProviderModelLabel(config, model)}`;
            }
        }
    }
    return map;
}

/** Provider ids by display name. */
export function buildProviderNameToId(configs: ProviderConfig[]): Record<string, string> {
    const map: Record<string, string> = {};
    for (const config of configs) {
        // The first provider wins here too.
        if (!(config.name in map)) {
            map[config.name] = config.id;
        }
    }
    return map;
}

/** Falls back to the id. */
export function resolveModelLabel(modelId: string | undefined, modelIdToName: Record<string, string>): string {
    if (!modelId) return 'Unknown';
    return modelIdToName[modelId] ?? formatModelDisplayName(modelId);
}

/** `:free` or `-free` at the end. A name such as "freedom" doesn't count. */
export function isFreeModelId(modelId: string): boolean {
    const id = modelId.trim().toLowerCase();
    if (!id) return false;
    return /(^|[/:\-_.])free($|[/:\-_.])/.test(id);
}

/** Free models first, without doubles, otherwise in the same order. */
export function sortModelsFreeFirst(modelIds: string[]): string[] {
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const id of modelIds) {
        const trimmed = id.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        unique.push(trimmed);
    }
    return [
        ...unique.filter(isFreeModelId),
        ...unique.filter(id => !isFreeModelId(id)),
    ];
}

/**
 * Adds the windows that a `/models` list states. A model without one keeps the known value: some gateways stop sending
 * the field, and the default could be far too large.
 */
export function mergeModelContextWindows(
  existing: Record<string, number> | undefined,
  discovered: Record<string, number>,
): Record<string, number> {
  return { ...(existing || {}), ...discovered };
}

/** Whether the merge changes nothing, so that the regular refresh doesn't save and redraw for no reason. */
export function sameModelContextWindows(
  a: Record<string, number> | undefined,
  b: Record<string, number> | undefined,
): boolean {
  const ka = Object.keys(a || {});
  const kb = Object.keys(b || {});
  if (ka.length !== kb.length) return false;
  return kb.every(k => (a || {})[k] === (b || {})[k]);
}

/** Keeps the models the user added. */
export function mergeDiscoveredModels(existing: string[], discovered: string[]): string[] {
    return sortModelsFreeFirst([...discovered, ...existing]);
}

/** Adds new models at the end. The trader's own order stays, which `mergeDiscoveredModels` would change. */
export function appendDiscoveredModels(existing: string[], discovered: string[]): string[] {
    const seen = new Set(existing);
    const fresh = discovered.filter(id => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });
    return [...existing, ...fresh];
}

export const FREE_ONLY_STORAGE_KEY = 'august_model_picker_free_only_v1';

export const readFreeOnlyPref = (): boolean => {
    try {
        return localStorage.getItem(FREE_ONLY_STORAGE_KEY) === '1';
    } catch {
        return false;
    }
};

export const writeFreeOnlyPref = (value: boolean): void => {
    try {
        localStorage.setItem(FREE_ONLY_STORAGE_KEY, value ? '1' : '0');
    } catch {
        // The setting still works until the app closes.
    }
};

export const STARRED_MODELS_KEY = 'august_starred_models_v1';

export const readStarredModels = (): string[] => {
    try {
        const raw: unknown = JSON.parse(localStorage.getItem(STARRED_MODELS_KEY) ?? '[]');
        return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
    } catch {
        return [];
    }
};

export const writeStarredModels = (list: string[]): void => {
    try {
        localStorage.setItem(STARRED_MODELS_KEY, JSON.stringify(list));
    } catch {
        // The stars still work until the app closes.
    }
};

/** The provider's id when the name is blank. Empty only when both are. */
export function resolveProviderDisplayName(name: string, providerId: string): string {
    return (name || '').trim() || (providerId || '').trim();
}
