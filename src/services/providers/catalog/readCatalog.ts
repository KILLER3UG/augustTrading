/**
 * Reads a provider's list of models. Every provider names things differently, and many leave out what a model can do.
 * Then its name decides.
 */

import type { ApiFormat, ModelCatalogEntry } from '../../../types/provider';
import { isRecord, type UnknownRecord } from '../../../utils/isRecord';
import { DEFAULT_REASONING_LEVELS } from './presets';

const LIST_KEYS = ['data', 'models', 'result', 'model_list', 'items', 'list'];

const CONTEXT_WINDOW_KEYS = [
    'context_length', 'context_window', 'context_size', 'max_context_length', 'model_context_window', 'max_model_len',
    'max_input_tokens', 'inputTokenLimit', 'input_token_limit',
];
const MAX_OUTPUT_KEYS = [
    'max_completion_tokens', 'max_output_tokens', 'outputTokenLimit', 'output_token_limit', 'max_tokens',
];
/** Where the limits can be, when they aren't on the model itself. */
const LIMIT_GROUPS = ['top_provider', 'limits', 'limit', 'details', 'metadata', 'model_limits'];

const VISION_NAMES = [
    'vision', '-vl', 'vl-', 'gpt-4o', 'gpt-4.1', 'gpt-5', 'claude-3', 'claude-4', 'claude-sonnet-4', 'claude-opus-4',
    'gemini', 'pixtral', 'llama-4',
];
const NOT_CHAT_NAMES = /embed|whisper|tts|dall-e|moderation|rerank/i;
const REASONING_NAMES = /(^|[/:\-_])(r1|o1|o3|o4|reasoner|thinking|qwq)($|[/:\-_])/i;
const FREE_NAMES = /(^|[/:\-_.])free($|[/:\-_.])/i;

/** A whole number in the range, also from text such as "128000". */
export const readInt = (value: unknown, min: number, max: number): number | undefined => {
    const n = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof n === 'number' && n >= min && n <= max ? Math.floor(n) : undefined;
};

const findInt = (model: UnknownRecord, keys: readonly string[], min: number, max: number): number | undefined => {
    for (const key of keys) {
        const found = readInt(model[key], min, max);
        if (found !== undefined) return found;
    }
    for (const group of LIMIT_GROUPS) {
        const nested = model[group];
        const found = isRecord(nested) ? findInt(nested, keys, min, max) : undefined;
        if (found !== undefined) return found;
    }
    return undefined;
};

const firstBoolean = (...values: unknown[]): boolean | undefined => values.find(v => typeof v === 'boolean') as boolean | undefined;

const isText = (value: unknown): value is string => typeof value === 'string';

const asRecord = (value: unknown): UnknownRecord => (isRecord(value) ? value : {});

/** From the list of what a model takes in. Undefined when the list doesn't say it. */
const visionFromInputs = (model: UnknownRecord): boolean | undefined => {
    const { input_modalities: inputs, modality } = asRecord(model.architecture);
    const list = inputs ?? model.input_modalities ?? model.modalities;
    if (Array.isArray(list)) {
        if (list.some(m => isText(m) && /image|vision|multimodal/i.test(m))) return true;
        if (list.length > 0 && list.every(m => isText(m) && m.toLowerCase() === 'text')) return false;
    }
    if (isText(modality)) {
        if (/image/i.test(modality)) return true;
        if (/^text->text$/i.test(modality.trim())) return false;
    }
    return undefined;
};

const canSee = (model: UnknownRecord, id: string): boolean =>
    visionFromInputs(model)
    ?? firstBoolean(asRecord(model.capabilities).vision, model.vision, model.supports_vision)
    ?? VISION_NAMES.some(name => id.toLowerCase().includes(name));

const canUseTools = (model: UnknownRecord, id: string, protocol: ApiFormat): boolean => {
    const { supported_parameters: parameters, capabilities } = model;
    if (Array.isArray(parameters)) return parameters.some(p => ['tools', 'tool_choice', 'functions'].includes(p));
    const { tools, function_calling: functionCalling } = asRecord(capabilities);
    return firstBoolean(tools, functionCalling, model.supports_tools, model.supports_function_calling)
        ?? (['messages', 'google', 'responses'].includes(protocol) || !NOT_CHAT_NAMES.test(id));
};

/** Undefined when nothing says so. */
const canReason = (model: UnknownRecord, id: string): boolean | undefined => {
    const { supported_parameters: parameters } = model;
    if (Array.isArray(parameters) && parameters.some(p => isText(p) && /reason|include_reasoning|thinking/i.test(p))) return true;
    return firstBoolean(asRecord(model.capabilities).reasoning, model.reasoning) ?? (REASONING_NAMES.test(id) || undefined);
};

/** By its price, or else by a "free" in the name. */
const isFree = (model: UnknownRecord, id: string): boolean => {
    const pricing = asRecord(model.pricing);
    const input = Number(pricing.prompt ?? pricing.input);
    const output = Number(pricing.completion ?? pricing.output);
    const isPriced = Number.isFinite(input) && Number.isFinite(output);
    return isPriced ? input === 0 && output === 0 : FREE_NAMES.test(id.trim());
};

const listIn = (payload: unknown): unknown[] => {
    if (Array.isArray(payload)) return payload;
    const lists = LIST_KEYS.map(key => asRecord(payload)[key]);
    return lists.find(Array.isArray) ?? [];
};

const idOf = (item: unknown): string => {
    const { id, name, model, model_name: modelName, value } = asRecord(item);
    const raw = isText(item) ? item : id ?? name ?? model ?? modelName ?? value;
    return isText(raw) ? raw.trim().replace(/^models\//, '') : '';
};

/** Undefined when the name says no more than the id. */
const displayNameOf = ({ display_name: snake, displayName: camel, name }: UnknownRecord, id: string): string | undefined => {
    const raw = snake ?? camel ?? (name !== id && name !== `models/${id}` ? name : undefined);
    return isText(raw) && raw.trim() ? raw.trim() : undefined;
};

const toEntry = (item: unknown, id: string, protocol: ApiFormat): ModelCatalogEntry => {
    const model = asRecord(item);
    const displayName = displayNameOf(model, id);
    const contextWindow = findInt(model, CONTEXT_WINDOW_KEYS, 512, 100_000_000);
    const maxOutputTokens = findInt(model, MAX_OUTPUT_KEYS, 64, 10_000_000);
    // Some providers send only names. A name alone switches nothing on.
    const reasoningEnabled = isRecord(item) ? canReason(model, id) : undefined;
    return {
        id,
        ...(displayName ? { displayName } : {}),
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        inputTypes: { text: true, image: canSee(model, id) },
        ...(reasoningEnabled !== undefined ? { reasoningEnabled } : {}),
        ...(reasoningEnabled ? { reasoningLevels: [...DEFAULT_REASONING_LEVELS] } : {}),
        supportsTools: canUseTools(model, id, protocol),
        isFree: isFree(model, id),
    };
};

/** Each model once, in the provider's order. */
export const normalizeFetchedCatalog = (protocol: ApiFormat, payload: unknown): ModelCatalogEntry[] => {
    const models = new Map<string, ModelCatalogEntry>();
    for (const item of listIn(payload)) {
        const id = idOf(item);
        if (id && !models.has(id)) models.set(id, toEntry(item, id, protocol));
    }
    return [...models.values()];
};
