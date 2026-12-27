import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProviderConfig } from '../types/provider';
import { getPreference, setPreference, removePreference, PREF_KEYS } from '../services/infrastructure/PreferencesService';
import { isProviderReady } from '../utils/providerUtils';

/**
 * The casual-chat model (used when ensemble is off): the app-wide composer
 * pick, persisted in Preferences and mirrored to localStorage. Empty until
 * loaded or chosen — the pipeline falls back to the first ready provider's
 * model. Lifted out of `App` (O-105) unchanged.
 *
 * The one model-change writer for every chat home is the dock composer's own
 * handler (app-wide default AND the active session row); the Agents surface's
 * separate chip died with the workspace merge.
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

    // SINGLE ACTIVE MODEL: skill reformatting runs on the composer's pick —
    // the one model decision in the app. A legacy stored format pick
    // (skill_format_model_v1) survives only as an invisible fallback for
    // installs that had one; there is no second picker in the UI.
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

    // The composer's model selection is provider-qualified
    // (`providerId::modelId`) so a model name offered by TWO providers
    // answers from the one the user actually picked, not whichever provider
    // happened to be scanned first. Migrate the legacy bare-model preference
    // to the qualified form once the provider list exists.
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
