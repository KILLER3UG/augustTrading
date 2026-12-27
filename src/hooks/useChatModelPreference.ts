import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProviderConfig } from '../types/provider';
import { getPreference, setPreference, removePreference, PREF_KEYS } from '../services/infrastructure/PreferencesService';
import { isProviderReady } from '../utils/providerUtils';

/**
 * The model chosen in the composer, stored for the whole app. Empty until loaded or chosen; then the first ready
 * provider's model is used. The composer of the dock is what changes it.
 */
export function useChatModelPreference(providerConfigs: ProviderConfig[], readyProviders: ProviderConfig[]) {
    const [selectedChatModel, setSelectedChatModel] = useState(() => {
        try { return localStorage.getItem(PREF_KEYS.CASUAL_CHAT_MODEL) || ''; } catch { return ''; }
    });
    const chatModelReadyRef = useRef(false);
    useEffect(() => {
        let cancelled = false;
        getPreference(PREF_KEYS.CASUAL_CHAT_MODEL).then(v => {
            if (cancelled) return;
            if (v) {
                try { localStorage.setItem(PREF_KEYS.CASUAL_CHAT_MODEL, v); } catch { /* ignore */ }
                setSelectedChatModel(v);
            }
            chatModelReadyRef.current = true;
        });
        const onSync = (ev: Event): void => {
            const pair = (ev as CustomEvent<{ pair?: string }>).detail?.pair;
            if (typeof pair === 'string' && pair.trim()) setSelectedChatModel(pair.trim());
        };
        if (typeof window !== 'undefined') window.addEventListener('august:active-model-sync', onSync);
        return () => {
            cancelled = true;
            if (typeof window !== 'undefined') window.removeEventListener('august:active-model-sync', onSync);
        };
    }, []);
    useEffect(() => {
        if (!chatModelReadyRef.current && !selectedChatModel) return;
        if (selectedChatModel) {
            setPreference(PREF_KEYS.CASUAL_CHAT_MODEL, selectedChatModel);
            try { localStorage.setItem(PREF_KEYS.CASUAL_CHAT_MODEL, selectedChatModel); } catch { /* ignore */ }
        } else if (chatModelReadyRef.current) {
            removePreference(PREF_KEYS.CASUAL_CHAT_MODEL);
            try { localStorage.removeItem(PREF_KEYS.CASUAL_CHAT_MODEL); } catch { /* ignore */ }
        }
    }, [selectedChatModel]);

    // Skills are formatted with the same model. An older separate choice (skill_format_model_v1) is used only when
    // nothing else is set.
    const skillFormatPair = useMemo(() => {
        if (selectedChatModel) return selectedChatModel;
        try {
            const legacy = localStorage.getItem('skill_format_model_v1');
            if (legacy) return legacy;
        } catch { /* private mode */ }
        const first = readyProviders[0];
        if (!first) return '';
        const model = first.selectedModel || first.models[0];
        return model ? `${first.id}::${model}` : '';
    }, [selectedChatModel, readyProviders]);

    // Stored as `providerId::modelId`, because two providers can have a model of the same name. An older choice without
    // the provider is changed once the providers are known.
    const chatModelMigratedRef = useRef('');
    useEffect(() => {
        if (!selectedChatModel || selectedChatModel.includes('::')) return;
        if (chatModelMigratedRef.current === selectedChatModel) return;
        if (providerConfigs.length === 0) return;
        chatModelMigratedRef.current = selectedChatModel;
        const owner = providerConfigs.find(c => isProviderReady(c) && c.selectedModel === selectedChatModel)
            ?? providerConfigs.find(c => isProviderReady(c) && c.models.includes(selectedChatModel))
            ?? providerConfigs.find(c => c.selectedModel === selectedChatModel)
            ?? providerConfigs.find(c => c.models.includes(selectedChatModel));
        if (owner) setSelectedChatModel(`${owner.id}::${selectedChatModel}`);
    }, [providerConfigs, selectedChatModel]);

    return { selectedChatModel, setSelectedChatModel, skillFormatPair };
}
