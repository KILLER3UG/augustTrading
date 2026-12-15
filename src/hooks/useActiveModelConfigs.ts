import { useMemo } from 'react';
import type { ProviderConfig } from '../types/provider';
import { activeModelPair } from '../services/infrastructure/ActiveModelConfig';
import { isProviderOnCooldown } from '../services/infrastructure/ProviderHealthService';

export interface ActiveModelConfigsInput {
    readyProviders: ProviderConfig[];
    /** The legacy stored memory provider (`useAppSettings`). */
    memoryConfig: ProviderConfig | null;
    /** The legacy stored memory model id (`useAppSettings`). */
    storedMemoryModel: string;
    /** The legacy stored global vision pick (`useAppSettings`). */
    visionModel: string;
    /** The per-conversation OCR model (legacy, saved conversations). */
    selectedOcrModel: string;
}

export interface ActiveModelConfigs {
    /** The composer's persisted `providerId::modelId` pick, read this render (empty when none). */
    activeModelPairValue: string;
    memoryModel: string;
    moderatorConfig: ProviderConfig;
    effectiveMemoryConfig: ProviderConfig | null;
    visionConfig: ProviderConfig;
}

/**
 * SINGLE ACTIVE MODEL: every background pass (memory, review, insights,
 * vision) resolves from the composer's one pick, with the stored per-feature
 * picks kept only as legacy fallbacks. Lifted out of `App` (O-105) unchanged.
 */
export function useActiveModelConfigs({
    readyProviders, memoryConfig, storedMemoryModel, visionModel, selectedOcrModel,
}: ActiveModelConfigsInput): ActiveModelConfigs {
    // SINGLE ACTIVE MODEL: the composer's persisted pick drives the memory and
    // learning passes too; the stored memoryModel preference is a legacy
    // fallback for installs that had one. Read from the persisted pair so the
    // value is correct regardless of declaration order in the caller.
    const activeModelPairValue = activeModelPair();
    const memoryModel = activeModelPairValue
        ? (activeModelPairValue.split('::').slice(1).join('::') || storedMemoryModel)
        : storedMemoryModel;

    // The fallback provider. The global moderator picker is gone, and so is
    // the scheduled run that used to name a model of its own; this is now only
    // the last-resort provider for the memory/vision/strategy fallbacks
    // below. Prefer a provider that is not benched (P4 cooldown:
    // ≥3 persisted errors in 15 min).
    const moderatorConfig: ProviderConfig = useMemo(() => {
        const healthy = readyProviders.find(p => !isProviderOnCooldown(p.id));
        if (healthy) return healthy;
        if (readyProviders.length > 0) console.warn('[Fallback model] all providers are on error cooldown — using the first ready one anyway.');
        return readyProviders[0] || {
            id: 'none', name: 'None', apiKey: '', baseUrl: '', apiFormat: 'chat_completions' as const,
            isEnabled: false, isBuiltIn: true, models: [], selectedModel: '',
        };
    }, [readyProviders]);

    // Single active brain for memory/review/insights: follow the active composer
    // model dynamically and fall back to legacy stored `memoryConfig` only when
    // no composer model resolves.
    const effectiveMemoryConfig: ProviderConfig | null = useMemo(() => {
        const pair = activeModelPairValue;
        if (pair) {
            const [pid, ...rest] = pair.split('::');
            const mid = rest.join('::');
            const byComposer = readyProviders.find(p => p.id === pid && (!mid || p.selectedModel === mid || p.models.includes(mid)))
                ?? (mid ? readyProviders.find(p => p.selectedModel === pair || p.models.includes(pair)) : undefined);
            if (byComposer) {
                const resolvedModel = mid || pair;
                return resolvedModel && byComposer.selectedModel !== resolvedModel
                    ? { ...byComposer, selectedModel: resolvedModel }
                    : byComposer;
            }
        }
        return memoryConfig;
    }, [activeModelPairValue, readyProviders, memoryConfig]);

    // ONE vision model for EVERY vision feature (chart OCR, post-trade
    // uploads, PDF book OCR). Resolution: the composer's SINGLE ACTIVE MODEL
    // → the stored global vision pick (legacy) → the per-conversation OCR
    // model (legacy, saved conversations) → first ready provider → moderator.
    const visionConfig: ProviderConfig = useMemo(() => {
        // The resolved pair is a useMemo dep below, so switching the composer
        // model re-runs this and the vision features follow the new pick.
        const pair = activeModelPairValue;
        if (pair) {
            const [pid, ...rest] = pair.split('::');
            const mid = rest.join('::');
            const byComposer = readyProviders.find(p => p.id === pid && (!mid || p.selectedModel === mid || p.models.includes(mid)));
            if (byComposer) return mid ? { ...byComposer, selectedModel: mid } : byComposer;
        }
        if (visionModel) {
            const byGlobal = readyProviders.find(p => p.selectedModel === visionModel || p.models.includes(visionModel));
            if (byGlobal) return byGlobal.selectedModel === visionModel ? byGlobal : { ...byGlobal, selectedModel: visionModel };
        }
        if (selectedOcrModel) {
            const byConversation = readyProviders.find(p => p.selectedModel === selectedOcrModel || p.models.includes(selectedOcrModel));
            if (byConversation) return byConversation.selectedModel === selectedOcrModel ? byConversation : { ...byConversation, selectedModel: selectedOcrModel };
        }
        return readyProviders[0] || moderatorConfig;
    }, [readyProviders, visionModel, selectedOcrModel, moderatorConfig, activeModelPairValue]);

    return { activeModelPairValue, memoryModel, moderatorConfig, effectiveMemoryConfig, visionConfig };
}
