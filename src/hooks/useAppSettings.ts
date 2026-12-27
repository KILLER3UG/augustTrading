/**
 * useAppSettings — manages AI analysis settings state.
 * Extracted from App.tsx to reduce component complexity.
 */

import { useEffect, useState } from 'react';
import { CustomInstructionsMap, GlobalMemory, AIProvider, UserSettings } from '../types';
import { ProviderConfig } from '../types/provider';
import { DEFAULT_FRAMEWORKS } from '../constants/models';

export function useAppSettings() {
    // Layer 3: Global Long-Term Memory
    const [globalMemory, setGlobalMemory] = useState<GlobalMemory | undefined>(undefined);

    // Memory Provider Selection
    const [memoryConfig, setMemoryConfig] = useState<ProviderConfig | null>(null);
    const [memoryModel, setMemoryModel] = useState<string>('');
    // The default until the profile has loaded, so that an early turn has its memory.
    const [isGlobalMemoryEnabled, setIsGlobalMemoryEnabled] = useState<boolean>(true);

    // Whether the trader's strategy books are used in prompts. On by default.
    const [isStrategiesEnabled, setIsStrategiesEnabled] = useState<boolean>(true);

    // Custom AI Behavior
    const [customInstructions, setCustomInstructions] = useState<CustomInstructionsMap>({
        general: [],
    });
    const [isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled] = useState<boolean>(false);

    // Confidence Calibration

    // Summarization settings
    const [activeFrameworks, setActiveFrameworks] = useState<string[]>(DEFAULT_FRAMEWORKS);
    const [summaryCharLimit, setSummaryCharLimit] = useState<number>(4000);
    // Defaults are empty — App resolves them to the first ready provider once configs load.
    const [summarizationProvider, setSummarizationProvider] = useState<AIProvider>('');
    const [summarizationModel, setSummarizationModel] = useState<string>('');
    // An older choice of the model for images. Empty: the conversation's, then the first ready provider.
    const [visionModel, setVisionModel] = useState<string>('');
    // How the journal's summary is made: false by a model, true by the app without one.
    const [useAlgorithmicSummary, setUseAlgorithmicSummary] = useState<boolean>(false);
    const [useAlgorithmicInsights, setUseAlgorithmicInsights] = useState<boolean>(false);

    // An agent can change these through `desk_settings_write`, so the screen follows.
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const onSync = (ev: Event): void => {
            const s = (ev as CustomEvent<{ settings?: Partial<UserSettings> }>).detail?.settings;
            if (!s) return;
            if (typeof s.isGlobalMemoryEnabled === 'boolean') setIsGlobalMemoryEnabled(s.isGlobalMemoryEnabled);
            if (typeof s.isStrategiesEnabled === 'boolean') setIsStrategiesEnabled(s.isStrategiesEnabled);
            if (s.customInstructions) setCustomInstructions(s.customInstructions);
            if (typeof s.isHybridIntelligenceEnabled === 'boolean') setIsHybridIntelligenceEnabled(s.isHybridIntelligenceEnabled);
            if (Array.isArray(s.activeFrameworks)) setActiveFrameworks(s.activeFrameworks);
            if (typeof s.summaryCharLimit === 'number') setSummaryCharLimit(s.summaryCharLimit);
            if (typeof s.useAlgorithmicSummary === 'boolean') setUseAlgorithmicSummary(s.useAlgorithmicSummary);
            if (typeof s.useAlgorithmicInsights === 'boolean') setUseAlgorithmicInsights(s.useAlgorithmicInsights);
        };
        window.addEventListener('august:settings-sync', onSync);
        return () => window.removeEventListener('august:settings-sync', onSync);
    }, []);

    return {
        globalMemory, setGlobalMemory,
        memoryConfig, setMemoryConfig,
        memoryModel, setMemoryModel,
        isGlobalMemoryEnabled, setIsGlobalMemoryEnabled,
        isStrategiesEnabled, setIsStrategiesEnabled,
        customInstructions, setCustomInstructions,
        isHybridIntelligenceEnabled, setIsHybridIntelligenceEnabled,
        activeFrameworks, setActiveFrameworks,
        summaryCharLimit, setSummaryCharLimit,
        summarizationProvider, setSummarizationProvider,
        summarizationModel, setSummarizationModel,
        visionModel, setVisionModel,
        useAlgorithmicSummary, setUseAlgorithmicSummary,
        useAlgorithmicInsights, setUseAlgorithmicInsights,
    };
}
