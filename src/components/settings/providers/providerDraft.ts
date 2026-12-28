/** The provider being added or changed, before it is saved. Pure functions. */

import { mergeChosenModels, reorderCatalogEntries } from '../../../services/providers/catalog/editCatalog';
import { catalogEntriesToConfigFields, entriesFromProviderConfig } from '../../../services/providers/catalog/modelSettings';
import { findProviderPreset, PROVIDER_PRESETS, type ProviderPresetDef } from '../../../services/providers/catalog/presets';
import { sanitizeProviderId } from '../../../services/providers/catalog/providerFields';
import type { ApiFormat, ModelCatalogEntry, ProviderConfig, ProviderRetryPolicy } from '../../../types/provider';
import { resolveProviderDisplayName } from '../../../utils/providerUtils';

export type AddTab = 'preset' | 'custom';

/** Numbers are text, as typed. */
export interface ProviderDraft {
    mode: 'add' | 'edit';
    /** The provider being changed. Null for a new one. */
    sourceId: string | null;
    addTab: AddTab;
    presetId: string;
    providerId: string;
    name: string;
    baseUrl: string;
    apiFormat: ApiFormat;
    apiKey: string;
    retryPolicy: ProviderRetryPolicy;
    selectedModel: string;
    entries: ModelCatalogEntry[];
    modelContextWindows?: Record<string, number>;
    contextWindowTokens: string;
    inputUsdPer1k: string;
    outputUsdPer1k: string;
    thinkingCapable: 'auto' | 'on' | 'off';
}

const textOf = (n: number | undefined): string => (n === undefined ? '' : String(n));

export const draftFromConfig = (config: ProviderConfig): ProviderDraft => ({
    mode: 'edit',
    sourceId: config.id,
    addTab: config.providerPreset && config.providerPreset !== 'custom' ? 'preset' : 'custom',
    presetId: config.providerPreset ?? 'custom',
    providerId: config.id,
    name: config.name,
    baseUrl: config.baseUrl,
    apiFormat: config.apiFormat,
    apiKey: config.apiKey,
    retryPolicy: config.retryPolicy ?? 'default',
    selectedModel: config.selectedModel,
    entries: entriesFromProviderConfig(config),
    modelContextWindows: config.modelContextWindows,
    contextWindowTokens: textOf(config.contextWindowTokens),
    inputUsdPer1k: textOf(config.inputUsdPer1k),
    outputUsdPer1k: textOf(config.outputUsdPer1k),
    thinkingCapable: config.thinkingCapable === true ? 'on' : config.thinkingCapable === false ? 'off' : 'auto',
});

const withEntries = (draft: ProviderDraft, entries: ModelCatalogEntry[]): ProviderDraft =>
    ({ ...draft, entries, selectedModel: entries[0]?.id ?? '' });

const presetEntries = (preset: ProviderPresetDef): ModelCatalogEntry[] => preset.defaultModels.map(m => ({ ...m }));

export const applyPreset = (draft: ProviderDraft, preset: ProviderPresetDef): ProviderDraft => withEntries({
    ...draft,
    addTab: 'preset',
    presetId: preset.id,
    providerId: preset.id,
    name: preset.name,
    baseUrl: preset.baseUrl,
    apiFormat: preset.apiFormat,
}, presetEntries(preset));

/** A new provider starts from the first preset. */
export const newDraft = (): ProviderDraft => applyPreset({
    mode: 'add',
    sourceId: null,
    addTab: 'preset',
    presetId: '',
    providerId: '',
    name: '',
    baseUrl: '',
    apiFormat: 'chat_completions',
    apiKey: '',
    retryPolicy: 'default',
    selectedModel: '',
    entries: [],
    contextWindowTokens: '',
    inputUsdPer1k: '',
    outputUsdPer1k: '',
    thinkingCapable: 'auto',
}, PROVIDER_PRESETS[0]);

export const switchAddTab = (draft: ProviderDraft, tab: AddTab): ProviderDraft => {
    if (draft.mode !== 'add' || draft.addTab === tab) return draft;
    if (tab === 'preset') return applyPreset(draft, findProviderPreset(draft.presetId) ?? PROVIDER_PRESETS[0]);
    // Keeps what the trader typed, but not what came from a preset.
    const own = (text: string): string => (findProviderPreset(text) ? '' : text);
    return withEntries({
        ...draft,
        addTab: 'custom',
        presetId: 'custom',
        providerId: own(draft.providerId),
        name: own(draft.name),
        baseUrl: '',
        apiFormat: 'chat_completions',
    }, []);
};

/** The models that a preset comes with. Null for a provider without a preset. */
export const restorePresetModels = (draft: ProviderDraft): { draft: ProviderDraft; preset: ProviderPresetDef } | null => {
    const preset = findProviderPreset(draft.presetId);
    return preset && preset.defaultModels.length > 0
        ? { draft: withEntries(draft, presetEntries(preset)), preset }
        : null;
};

/** The default model stays the default when its id changes. */
export const updateEntry = (draft: ProviderDraft, idx: number, patch: Partial<ModelCatalogEntry>): ProviderDraft => ({
    ...draft,
    entries: draft.entries.map((entry, i) => (i === idx ? { ...entry, ...patch } : entry)),
    selectedModel: patch.id !== undefined && draft.entries[idx]?.id === draft.selectedModel ? patch.id : draft.selectedModel,
});

export const removeEntry = (draft: ProviderDraft, idx: number): ProviderDraft => {
    const entries = draft.entries.filter((_, i) => i !== idx);
    return draft.entries[idx]?.id === draft.selectedModel ? withEntries(draft, entries) : { ...draft, entries };
};

export const moveEntry = (draft: ProviderDraft, from: number, to: number): ProviderDraft =>
    ({ ...draft, entries: reorderCatalogEntries(draft.entries, from, to) });

/** Where the row `idx` is after a move. */
export const rowAfterMove = (idx: number, from: number, to: number): number => {
    if (idx === from) return to;
    if (from < idx && to >= idx) return idx - 1;
    if (from > idx && to <= idx) return idx + 1;
    return idx;
};

export const addEntry = (draft: ProviderDraft, id: string): ProviderDraft => (draft.entries.some(e => e.id === id)
    ? draft
    : {
        ...draft,
        entries: [...draft.entries, { id, inputTypes: { text: true, image: false } }],
        selectedModel: draft.selectedModel || id,
    });

export const chooseModels = (draft: ProviderDraft, catalog: ModelCatalogEntry[], checkedIds: string[]): ProviderDraft => {
    const entries = mergeChosenModels(draft.entries, catalog, checkedIds);
    return entries.some(m => m.id === draft.selectedModel) ? { ...draft, entries } : withEntries(draft, entries);
};

export const draftName = (draft: ProviderDraft): string => resolveProviderDisplayName(draft.name, draft.providerId);

/** What both a new and a changed provider save. */
const sharedFields = (draft: ProviderDraft) => {
    const { models, modelOverrides } = catalogEntriesToConfigFields(draft.entries);
    return {
        name: draftName(draft),
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.apiKey.trim(),
        apiFormat: draft.apiFormat,
        models,
        selectedModel: models.includes(draft.selectedModel) ? draft.selectedModel : (models[0] ?? ''),
        modelOverrides,
        retryPolicy: draft.retryPolicy,
    };
};

export const newProviderFields = (draft: ProviderDraft) => ({
    id: sanitizeProviderId(draft.providerId || draftName(draft)),
    ...sharedFields(draft),
    providerPreset: draft.addTab === 'preset' ? draft.presetId : 'custom',
});

/** A number from `min` up, or undefined for an empty or wrong field. */
const numberFrom = (text: string, min: number): number | undefined => {
    const n = Number(text);
    return text.trim() && Number.isFinite(n) && n >= min ? n : undefined;
};

export const changedProviderFields = (draft: ProviderDraft) => {
    const contextWindow = numberFrom(draft.contextWindowTokens, 512);
    return {
        ...sharedFields(draft),
        modelContextWindows: draft.modelContextWindows,
        contextWindowTokens: contextWindow === undefined ? undefined : Math.floor(contextWindow),
        inputUsdPer1k: numberFrom(draft.inputUsdPer1k, 0),
        outputUsdPer1k: numberFrom(draft.outputUsdPer1k, 0),
        thinkingCapable: draft.apiFormat === 'messages' && draft.thinkingCapable !== 'auto'
            ? draft.thinkingCapable === 'on'
            : undefined,
    };
};

/** The provider as it is on screen, for a test before it is saved. */
export const testConfigOf = (draft: ProviderDraft, baseUrl: string, selectedModel: string): ProviderConfig => ({
    ...sharedFields(draft),
    id: draft.sourceId ?? sanitizeProviderId(draft.providerId || draft.name),
    name: draftName(draft) || 'Provider',
    baseUrl,
    isEnabled: true,
    isBuiltIn: false,
    selectedModel,
});
