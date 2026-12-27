/**
 * The one model chosen in the composer, used for everything the app asks a model (`casual_chat_model`, stored as
 * `providerId::modelId`). Older separate choices are used only when it can't be found.
 */
import type { ProviderConfig } from '../../types/provider';
import { loadProviderConfigs, getReadyProviders } from './ProviderConfigService';

/** The composer's pick, as `providerId::modelId` ('' when none). */
export const activeModelPair = (): string => {
    try { return localStorage.getItem('casual_chat_model') || ''; } catch { return ''; }
};

/** The provider with the chosen model, or null when none was chosen or it isn't ready. */
export const pickActiveModelConfig = async (): Promise<ProviderConfig | null> => {
    const pair = activeModelPair();
    if (!pair) return null;
    const [providerId, ...modelParts] = pair.split('::');
    const modelId = modelParts.join('::');
    if (!providerId) return null;
    try {
        const ready = getReadyProviders(await loadProviderConfigs());
        const found = ready.find(c => c.id === providerId);
        if (!found) return null;
        if (modelId && found.selectedModel !== modelId && found.models.includes(modelId)) {
            return { ...found, selectedModel: modelId };
        }
        return found;
    } catch {
        return null;
    }
};

/** The ready providers with the chosen one first, for callers that try one after another. */
export const orderReadyByActiveModel = async (ready: readonly ProviderConfig[]): Promise<ProviderConfig[]> => {
    const pair = activeModelPair();
    if (!pair) return [...ready];
    const [providerId, ...modelParts] = pair.split('::');
    const modelId = modelParts.join('::');
    const picked = ready.find(c => c.id === providerId);
    if (!picked) return [...ready];
    const rest = ready.filter(c => c.id !== providerId);
    const lead = modelId && picked.selectedModel !== modelId && picked.models.includes(modelId)
        ? { ...picked, selectedModel: modelId }
        : picked;
    return [lead, ...rest];
};
