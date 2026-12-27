/** Loads the AI providers, changes them, and says which are ready. */

import { useState, useEffect, useCallback, useMemo } from 'react';
import { ProviderConfig, ApiFormat, ModelOverride, ProviderRetryPolicy } from '../types/provider';
import {
    loadProviderConfigs,
    updateProviderConfig,
    addCustomProvider,
    removeCustomProvider,
    addModelToProvider,
    removeModelFromProvider,
    updateModelInProvider,
    getReadyProviders,
} from '../services/infrastructure/ProviderConfigService';
import { findProviderById, buildModelIdToName, buildProviderNameToId } from '../utils/providerUtils';

export function useProviderConfigs() {
    const [configs, setConfigs] = useState<ProviderConfig[]>([]);
    const [isLoaded, setIsLoaded] = useState(false);

    // Load configs on mount
    useEffect(() => {
        let mounted = true;
        loadProviderConfigs().then(loaded => {
            if (mounted) {
                setConfigs(loaded);
                setIsLoaded(true);
            }
        }, error => {
            // When reading fails, go on without providers. Otherwise isLoaded would stay false and other parts would
            // wait forever.
            console.error('[Providers] Could not read provider settings — starting with none configured:', error);
            if (mounted) {
                setConfigs([]);
                setIsLoaded(true);
            }
        });
        const onSync = (): void => {
            void loadProviderConfigs().then(loaded => { if (mounted) setConfigs(loaded); }).catch(() => {});
        };
        if (typeof window !== 'undefined') window.addEventListener('august:providers-sync', onSync);
        return () => {
            mounted = false;
            if (typeof window !== 'undefined') window.removeEventListener('august:providers-sync', onSync);
        };
    }, []);

    // Update a provider's config
    const handleUpdateProvider = useCallback(async (
        id: string,
        updates: Partial<Omit<ProviderConfig, 'id' | 'isBuiltIn'>>
    ) => {
        const updated = await updateProviderConfig(id, updates);
        setConfigs(updated);
    }, []);

    // Add a custom provider
    const handleAddCustomProvider = useCallback(async (provider: {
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
    }) => {
        const updated = await addCustomProvider(provider);
        setConfigs(updated);
    }, []);

    // Remove a custom provider
    const handleRemoveProvider = useCallback(async (id: string) => {
        const updated = await removeCustomProvider(id);
        setConfigs(updated);
    }, []);

    // Toggle a provider's enabled state
    const handleToggleProvider = useCallback(async (id: string) => {
        const config = configs.find(c => c.id === id);
        if (config) {
            const updated = await updateProviderConfig(id, { isEnabled: !config.isEnabled });
            setConfigs(updated);
        }
    }, [configs]);

    // Model management callbacks
    const handleAddModel = useCallback(async (providerId: string, modelId: string) => {
        const updated = await addModelToProvider(providerId, modelId);
        setConfigs(updated);
    }, []);

    const handleRemoveModel = useCallback(async (providerId: string, modelId: string) => {
        const updated = await removeModelFromProvider(providerId, modelId);
        setConfigs(updated);
    }, []);

    const handleUpdateModel = useCallback(async (providerId: string, oldModelId: string, newModelId: string) => {
        const updated = await updateModelInProvider(providerId, oldModelId, newModelId);
        setConfigs(updated);
    }, []);

    // Get providers that are enabled AND have an API key
    const readyProviders = useMemo(() => getReadyProviders(configs), [configs]);

    // Get a specific provider config by ID
    const getProviderById = useCallback((id: string) => findProviderById(configs, id), [configs]);

    // Names and ids of all models. They are built here, next to the list they come from, so that they never differ from
    // it.
    const modelIdToName = useMemo(() => buildModelIdToName(configs), [configs]);
    // Models that see images are in the same list. The second name reads better where images are read.
    const ocrModelIdToName = modelIdToName;
    // Debate speaker names -> provider ids (for lens roles and model tooltips)
    const providerNameToId = useMemo(() => buildProviderNameToId(configs), [configs]);

    return {
        configs,
        isLoaded,
        readyProviders,
        modelIdToName,
        ocrModelIdToName,
        providerNameToId,
        handleUpdateProvider,
        handleAddCustomProvider,
        handleRemoveProvider,
        handleToggleProvider,
        handleAddModel,
        handleRemoveModel,
        handleUpdateModel,
        getProviderById,
    };
}
