/** The settings per model: read from storage, shown as a list in the editor, and written back. */

import type {
    ModelCatalogEntry, ModelInputTypes, ModelOverride, ModelReadinessBenchmark, ModelReasoningLevel, PromptProfile, ProviderConfig,
} from '../../../types/provider';
import { isRecord } from '../../../utils/isRecord';
import { readInt } from './readCatalog';

const PROMPT_PROFILES: readonly unknown[] = ['auto', 'reasoning', 'standard', 'compact_local'];
const READINESS_GRADES: readonly unknown[] = ['desk_ready', 'caution', 'unreliable'];
const MAX_CHECKS = 12;

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const readBoolean = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

const readNumber = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const positive = (value: number | undefined): number | undefined => {
    const n = readNumber(value);
    return n !== undefined && n > 0 ? Math.floor(n) : undefined;
};

const readPromptProfile = (value: unknown): PromptProfile | undefined =>
    PROMPT_PROFILES.includes(value) ? value as PromptProfile : undefined;

/** Undefined when no level is usable. */
const readLevels = (value: unknown): ModelReasoningLevel[] | undefined => {
    const levels = (Array.isArray(value) ? value : [])
        .map(row => ({ level: trimmed(row?.level), apiValue: trimmed(row?.apiValue) }))
        .filter(row => row.level && row.apiValue);
    return levels.length > 0 ? levels : undefined;
};

/** The result of a model test. Undefined when a part of it is missing, because half a result would mislead. */
const readBenchmark = (value: unknown): ModelReadinessBenchmark | undefined => {
    if (!isRecord(value)) return undefined;
    const scorePct = readNumber(value.scorePct);
    const passed = readNumber(value.passed);
    const total = readNumber(value.total);
    const testedAt = trimmed(value.testedAt).slice(0, 64);
    if (scorePct === undefined || passed === undefined || !total || total < 0 || !testedAt || !READINESS_GRADES.includes(value.grade)) return undefined;
    const checks = (Array.isArray(value.checks) ? value.checks : [])
        .filter(isRecord)
        .map(({ id, ok, detail }) => ({
            id: String(id ?? '').trim().slice(0, 48),
            ok: ok === true,
            detail: String(detail ?? '').trim().slice(0, 200),
        }))
        .filter(check => check.id)
        .slice(0, MAX_CHECKS);
    return {
        scorePct: Math.max(0, Math.min(100, Math.round(scorePct))),
        passed: Math.max(0, Math.floor(passed)),
        total: Math.floor(total),
        avgLatencyMs: Math.max(0, Math.round(readNumber(value.avgLatencyMs) ?? 0)),
        grade: value.grade as ModelReadinessBenchmark['grade'],
        checks,
        testedAt,
    };
};

/** Adds the settings of one model, unless nothing is set. */
const addSettings = (all: Record<string, ModelOverride>, id: string, settings: ModelOverride): void => {
    const set = Object.entries(settings).filter(([, value]) => value !== undefined);
    if (set.length > 0) all[id] = Object.fromEntries(set);
};

const noneIfEmpty = (all: Record<string, ModelOverride>): Record<string, ModelOverride> | undefined =>
    Object.keys(all).length > 0 ? all : undefined;

/** A model that takes neither counts as one for text. */
const inputTypes = (text: boolean, image: boolean): ModelInputTypes => ({ text: text || !image, image });

/** From storage, where anything can be. */
export const parseModelOverrides = (raw: unknown): Record<string, ModelOverride> | undefined => {
    const all: Record<string, ModelOverride> = {};
    for (const [id, saved] of Object.entries(isRecord(raw) ? raw : {})) {
        if (!id || !isRecord(saved)) continue;
        const inputs = saved.inputTypes;
        addSettings(all, id, {
            displayName: trimmed(saved.displayName) || undefined,
            contextWindow: readInt(saved.contextWindow, 512, 100_000_000),
            maxOutputTokens: readInt(saved.maxOutputTokens, 64, 10_000_000),
            inputTypes: isRecord(inputs) ? inputTypes(inputs.text !== false, inputs.image === true) : undefined,
            reasoningEnabled: readBoolean(saved.reasoningEnabled),
            reasoningLevels: readLevels(saved.reasoningLevels),
            supportsTools: readBoolean(saved.supportsTools),
            isFree: readBoolean(saved.isFree),
            promptProfile: readPromptProfile(saved.promptProfile),
            readinessBenchmark: readBenchmark(saved.readinessBenchmark),
        });
    }
    return noneIfEmpty(all);
};

/** The list for the editor. A size that August found out itself fills in where the trader set none. */
export const entriesFromProviderConfig = (
    { models, modelOverrides, modelContextWindows }: Pick<ProviderConfig, 'models' | 'modelOverrides' | 'modelContextWindows'>,
): ModelCatalogEntry[] => {
    const ids = new Set(models.map(id => id.trim()).filter(Boolean));
    return [...ids].map(id => {
        const settings = modelOverrides?.[id];
        const contextWindow = settings?.contextWindow ?? modelContextWindows?.[id];
        return { id, ...settings, ...(contextWindow !== undefined ? { contextWindow } : {}) };
    });
};

/** Back from the editor's list. The first of two equal ids wins. */
export const catalogEntriesToConfigFields = (
    entries: readonly ModelCatalogEntry[],
): { models: string[]; modelOverrides: Record<string, ModelOverride> | undefined } => {
    const byId = new Map<string, ModelCatalogEntry>();
    for (const entry of entries) {
        const id = entry.id.trim();
        if (id && !byId.has(id)) byId.set(id, entry);
    }
    const all: Record<string, ModelOverride> = {};
    for (const [id, entry] of byId) {
        const profile = readPromptProfile(entry.promptProfile);
        addSettings(all, id, {
            displayName: entry.displayName?.trim() || undefined,
            contextWindow: positive(entry.contextWindow),
            maxOutputTokens: positive(entry.maxOutputTokens),
            inputTypes: entry.inputTypes ? inputTypes(Boolean(entry.inputTypes.text), Boolean(entry.inputTypes.image)) : undefined,
            reasoningEnabled: readBoolean(entry.reasoningEnabled),
            reasoningLevels: readLevels(entry.reasoningLevels),
            supportsTools: readBoolean(entry.supportsTools),
            isFree: readBoolean(entry.isFree),
            promptProfile: profile === 'auto' ? undefined : profile,
            readinessBenchmark: readBenchmark(entry.readinessBenchmark),
        });
    }
    return { models: [...byId.keys()], modelOverrides: noneIfEmpty(all) };
};

/** The settings of a model, or of the selected one. */
export const resolveModelOverride = (
    config: Pick<ProviderConfig, 'selectedModel' | 'modelOverrides'> | null | undefined, modelId?: string,
): ModelOverride | undefined => config?.modelOverrides?.[modelId ?? config.selectedModel];
