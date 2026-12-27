import { useMemo } from 'react';
import type { ProviderConfig } from '../types/provider';
import { activeModelPair } from '../services/infrastructure/ActiveModelConfig';
import { isProviderOnCooldown } from '../services/infrastructure/ProviderHealthService';

interface ActiveModelConfigsInput {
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

interface ActiveModelConfigs {
    /** The composer's persisted `providerId::modelId` pick, read this render (empty when none). */
    activeModelPairValue: string;
    memoryModel: string;
    moderatorConfig: ProviderConfig;
    effectiveMemoryConfig: ProviderConfig | null;
    visionConfig: ProviderConfig;
}

/**
 * Which model works in the background (memory, reviews, images): the one chosen in the composer. Older separate choices
 * are used only when it has none.
 */
export function useActiveModelConfigs({
    readyProviders, memoryConfig, storedMemoryModel, visionModel, selectedOcrModel,
}: ActiveModelConfigsInput): ActiveModelConfigs {
    // The stored choice of the composer.
    const activeModelPairValue = activeModelPair();
    const memoryModel = activeModelPairValue
        ? (activeModelPairValue.split('::').slice(1).join('::') || storedMemoryModel)
        : storedMemoryModel;

    // The last resort: a ready provider, if possible one without recent errors.
    const moderatorConfig: ProviderConfig = useMemo(() => {
        const healthy = readyProviders.find(p => !isProviderOnCooldown(p.id));
        if (healthy) return healthy;
        if (readyProviders.length > 0) console.warn('[Fallback model] all providers are on error cooldown — using the first ready one anyway.');
        return readyProviders[0] || {
            id: 'none', name: 'None', apiKey: '', baseUrl: '', apiFormat: 'chat_completions' as const,
            isEnabled: false, isBuiltIn: true, models: [], selectedModel: '',
        };
    }, [readyProviders]);

    // For memory and reviews: the composer's model, else the older choice.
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

    // For everything with images: the composer's model, else the older choices, else the first ready provider.
    const visionConfig: ProviderConfig = useMemo(() => {
        // Used below, so that a new choice takes effect.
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
