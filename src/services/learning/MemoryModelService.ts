import { ProviderConfig } from '../../types/provider';
import { getUserProfile } from '../infrastructure/dbService';
import { loadProviderConfigs, getReadyProviders } from '../infrastructure/ProviderConfigService';
import { pickActiveModelConfig } from '../infrastructure/ActiveModelConfig';
import { getFirstReadyProvider } from '../../utils/providerUtils';

/**
 * Picks the model for background work such as reviews and chat titles: the one chosen in the chat box, else the one an old
 * version saved for memory, else the first that is ready.
 */

export interface LegacyMemoryPicker {
    settings?: { memoryProvider?: string; memoryModel?: string };
}

/** For tests. */
export interface MemoryConfigResolutionDeps {
    ready?: readonly ProviderConfig[];
    /** Null means that nothing was saved. Leave it out to look it up. */
    profile?: LegacyMemoryPicker | null;
    pickActive?: () => Promise<ProviderConfig | null>;
}

export const resolveMemoryConfig = async (
    username?: string,
    deps?: MemoryConfigResolutionDeps,
): Promise<ProviderConfig | null> => {
    const ready = deps?.ready !== undefined
        ? [...deps.ready]
        : getReadyProviders(await loadProviderConfigs());

    const active = deps?.pickActive
        ? await deps.pickActive()
        : await pickActiveModelConfig();
    if (active) return active;

    let profile: LegacyMemoryPicker | null = null;
    if (deps && 'profile' in deps) {
        profile = deps.profile ?? null;
    } else {
        const activeUser = username
            || (typeof localStorage !== 'undefined' ? localStorage.getItem('last_active_user') || undefined : undefined)
            || 'default';
        try {
            profile = (await getUserProfile(activeUser)) as LegacyMemoryPicker | null;
        } catch {
            profile = null;
        }
    }
    const chosen = ready.find(c => c.id === profile?.settings?.memoryProvider);
    if (chosen) {
        const model = profile?.settings?.memoryModel;
        if (model && chosen.models.includes(model)) return { ...chosen, selectedModel: model };
        return chosen;
    }

    return getFirstReadyProvider([...ready]);
};
